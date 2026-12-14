import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseConfig } from '../../src/cli/config.js';
import { NetworkGuard } from '../../src/core/networkPolicy.js';
import type { MqttConfig, NtfyConfig, UrlScrapeResult } from '../../src/core/types.js';
import { notify } from '../../src/notifications/index.js';
import {
  connectPacket,
  encodeRemainingLength,
  mqttPayload,
  parseBrokerUrl,
  publishPacket,
  sendMqtt
} from '../../src/notifications/mqtt.js';
import { sendNtfy } from '../../src/notifications/ntfy.js';

const localGuard = new NetworkGuard({ allowPrivateAddresses: true, allowedHosts: [] });
const delivery = { networkGuard: localGuard, contentMode: 'truncated' as const, timeoutMs: 2000 };

function result(changed: boolean, url = 'https://example.com/team'): UrlScrapeResult {
  return {
    url,
    tags: ['serstech'],
    httpStatus: 200,
    error: null,
    loginNeeded: false,
    loginChecks: [],
    screenshotPath: '/home/user/secret.png',
    targets: [
      {
        name: 'Page content',
        cssPath: '#main',
        elementIndex: 0,
        compareMode: 'innerText',
        exists: true,
        matchCount: 1,
        changed,
        oldContent: 'Alice',
        newContent: changed ? 'Alice Bob' : 'Alice'
      }
    ]
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sendNtfy', () => {
  const config: NtfyConfig = {
    enabled: true,
    server: 'https://ntfy.example/',
    topic: 'pcc-alerts',
    priority: 4,
    tags: ['eyes']
  };

  it('publishes a JSON message with title, summary and click URL', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    await sendNtfy([result(true), result(false, 'https://example.com/other')], config, delivery);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://ntfy.example');
    const body = JSON.parse(init!.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({
      topic: 'pcc-alerts',
      title: 'page-change-checker: 1 page(s) changed',
      priority: 4,
      tags: ['eyes'],
      click: 'https://example.com/team'
    });
    expect(body.message).toContain('• Page content');
    expect(body.message).toContain('Alice Bob');
    expect(body.message).not.toContain('example.com/other');
    expect(JSON.stringify(body)).not.toContain('secret.png');
    expect((init!.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('sends a bearer token and custom title, and omits content in summary mode', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    await sendNtfy(
      [result(true)],
      { ...config, token: 'tk_secret', title: 'Serstech' },
      {
        ...delivery,
        contentMode: 'summary'
      }
    );
    const init = fetchMock.mock.calls[0][1]!;
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tk_secret');
    const body = JSON.parse(init.body as string) as { title: string; message: string };
    expect(body.title).toBe('Serstech');
    expect(body.message).not.toContain('Alice');
  });

  it('reports a no-change message without click URL', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    await sendNtfy([result(false)], config, delivery);
    const body = JSON.parse(fetchMock.mock.calls[0][1]!.body as string) as Record<string, unknown>;
    expect(body.message).toBe('page-change-checker: no changes detected');
    expect(body.title).toBe('page-change-checker');
    expect(body.click).toBeUndefined();
  });

  it('does nothing when disabled and fails on server errors or oversized payloads', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('topic forbidden', { status: 403 }));
    await sendNtfy([result(true)], { ...config, enabled: false }, delivery);
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(sendNtfy([result(true)], config, delivery)).rejects.toThrow(
      'ntfy server error 403'
    );
    await expect(
      sendNtfy([result(true)], config, { ...delivery, maxPayloadLength: 10 })
    ).rejects.toThrow('ntfy payload');
  });

  it('respects the outbound network policy', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    await expect(
      sendNtfy(
        [result(true)],
        { ...config, server: 'http://127.0.0.1:8080' },
        {
          ...delivery,
          networkGuard: new NetworkGuard({ allowPrivateAddresses: false, allowedHosts: [] })
        }
      )
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('MQTT encoding', () => {
  it('encodes remaining lengths as MQTT variable byte integers', () => {
    expect([...encodeRemainingLength(0)]).toEqual([0]);
    expect([...encodeRemainingLength(127)]).toEqual([0x7f]);
    expect([...encodeRemainingLength(128)]).toEqual([0x80, 0x01]);
    expect([...encodeRemainingLength(16_383)]).toEqual([0xff, 0x7f]);
    expect([...encodeRemainingLength(2_097_152)]).toEqual([0x80, 0x80, 0x80, 0x01]);
    expect(() => encodeRemainingLength(268_435_456)).toThrow('too large');
  });

  it('builds CONNECT and PUBLISH packets', () => {
    const connect = connectPacket({
      clientId: 'c',
      username: 'u',
      password: 'p',
      keepAliveSeconds: 30
    });
    expect(connect[0]).toBe(0x10);
    expect(connect.subarray(2, 8).toString()).toBe('\u0000\u0004MQTT');
    expect(connect[8]).toBe(4);
    expect(connect[9]).toBe(0x80 | 0x40 | 0x02);
    const anonymous = connectPacket({ clientId: 'c', keepAliveSeconds: 30 });
    expect(anonymous[9]).toBe(0x02);
    const qos1 = publishPacket({
      topic: 't',
      payload: Buffer.from('x'),
      qos: 1,
      retain: true,
      packetId: 7
    });
    expect(qos1[0]).toBe(0x30 | 0x02 | 0x01);
    expect(qos1.readUInt16BE(5)).toBe(7);
    const qos0 = publishPacket({
      topic: 't',
      payload: Buffer.from('x'),
      qos: 0,
      retain: false,
      packetId: 7
    });
    expect([...qos0]).toEqual([0x30, 4, 0, 1, 0x74, 0x78]);
  });

  it('parses broker URLs', () => {
    expect(parseBrokerUrl('mqtt://broker.example')).toEqual({
      host: 'broker.example',
      port: 1883,
      tls: false
    });
    expect(parseBrokerUrl('mqtts://broker.example')).toEqual({
      host: 'broker.example',
      port: 8883,
      tls: true
    });
    expect(parseBrokerUrl('mqtt://[::1]:1999')).toEqual({ host: '::1', port: 1999, tls: false });
    expect(() => parseBrokerUrl('http://broker.example')).toThrow('mqtt://');
    expect(() => parseBrokerUrl('mqtt://u:p@broker.example')).toThrow('credentials');
  });

  it('serializes only changed pages into the JSON payload', () => {
    const payload = JSON.parse(
      mqttPayload([result(true), result(false, 'https://example.com/x')], new Date(0))
    ) as { at: string; changedPages: number; changes: { url: string; targets: unknown[] }[] };
    expect(payload.at).toBe('1970-01-01T00:00:00.000Z');
    expect(payload.changedPages).toBe(1);
    expect(payload.changes[0].url).toBe('https://example.com/team');
    expect(payload.changes[0].targets).toEqual([
      { name: 'Page content', cssPath: '#main', oldContent: 'Alice', newContent: 'Alice Bob' }
    ]);
  });
});

interface Received {
  connectFlags: number;
  clientId: string;
  username?: string;
  password?: string;
  topic?: string;
  qos?: number;
  retain?: boolean;
  payload?: string;
  disconnected: boolean;
}

/** In-process MQTT 3.1.1 broker stub that decodes what the client sends. */
async function fakeBroker(
  mode: { connackCode?: number; ackPublish?: boolean; silent?: boolean } = {}
) {
  const received: Received[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const state: Received = { connectFlags: 0, clientId: '', disconnected: false };
    received.push(state);
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let length = 0,
          multiplier = 1,
          offset = 1,
          byte: number;
        do {
          byte = buffer[offset++];
          length += (byte & 0x7f) * multiplier;
          multiplier *= 128;
        } while (byte & 0x80);
        if (buffer.length < offset + length) return;
        const header = buffer[0];
        const body = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        const str = (at: number): [string, number] => {
          const len = body.readUInt16BE(at);
          return [body.subarray(at + 2, at + 2 + len).toString('utf8'), at + 2 + len];
        };
        const type = header >> 4;
        if (type === 1) {
          state.connectFlags = body[7];
          let at = 10;
          [state.clientId, at] = str(at);
          if (state.connectFlags & 0x80) [state.username, at] = str(at);
          if (state.connectFlags & 0x40) [state.password] = str(at);
          if (!mode.silent) socket.write(Buffer.from([0x20, 0x02, 0x00, mode.connackCode ?? 0]));
        } else if (type === 3) {
          state.qos = (header >> 1) & 0x03;
          state.retain = (header & 0x01) === 1;
          let at: number;
          [state.topic, at] = str(0);
          let id = 0;
          if (state.qos > 0) {
            id = body.readUInt16BE(at);
            at += 2;
          }
          state.payload = body.subarray(at).toString('utf8');
          if (state.qos > 0 && mode.ackPublish !== false)
            socket.write(Buffer.from([0x40, 0x02, id >> 8, id & 0xff]));
        } else if (type === 14) {
          state.disconnected = true;
        }
      }
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `mqtt://127.0.0.1:${port.toString()}`,
    received,
    close: () =>
      new Promise<void>((resolveClose) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolveClose());
      })
  };
}

describe('sendMqtt', () => {
  const base = (url: string): MqttConfig => ({
    enabled: true,
    url,
    topic: 'monitor/serstech',
    qos: 1,
    retain: false
  });

  it('publishes with QoS 1, waits for PUBACK and disconnects', async () => {
    const broker = await fakeBroker();
    try {
      await sendMqtt(
        [result(true)],
        {
          ...base(broker.url),
          username: 'user',
          password: 'pw',
          clientId: 'pcc-test',
          retain: true
        },
        delivery
      );
      await vi.waitFor(() => expect(broker.received[0]?.disconnected).toBe(true));
      const got = broker.received[0];
      expect(got).toMatchObject({
        clientId: 'pcc-test',
        username: 'user',
        password: 'pw',
        topic: 'monitor/serstech',
        qos: 1,
        retain: true
      });
      const payload = JSON.parse(got.payload!) as { changes: { url: string }[] };
      expect(payload.changes[0].url).toBe('https://example.com/team');
      expect(got.payload).not.toContain('secret.png');
    } finally {
      await broker.close();
    }
  });

  it('publishes with QoS 0 without waiting for an acknowledgement', async () => {
    const broker = await fakeBroker({ ackPublish: false });
    try {
      await sendMqtt([result(true)], { ...base(broker.url), qos: 0 }, delivery);
      await vi.waitFor(() => expect(broker.received[0]?.payload).toBeDefined());
      expect(broker.received[0].qos).toBe(0);
      expect(broker.received[0].clientId).toMatch(/^page-change-checker-[0-9a-f]{12}$/u);
    } finally {
      await broker.close();
    }
  });

  it('surfaces a refused connection', async () => {
    const broker = await fakeBroker({ connackCode: 5 });
    try {
      await expect(sendMqtt([result(true)], base(broker.url), delivery)).rejects.toThrow(
        'not authorized'
      );
    } finally {
      await broker.close();
    }
  });

  it('times out when the broker never acknowledges', async () => {
    const broker = await fakeBroker({ silent: true });
    try {
      await expect(
        sendMqtt([result(true)], base(broker.url), { ...delivery, timeoutMs: 200 })
      ).rejects.toThrow('did not respond');
    } finally {
      await broker.close();
    }
  });

  it('reports connection failures, policy blocks, disabled config and oversized payloads', async () => {
    const broker = await fakeBroker();
    const closedUrl = broker.url;
    await broker.close();
    await expect(sendMqtt([result(true)], base(closedUrl), delivery)).rejects.toThrow(
      /MQTT (connection failed|broker closed)/u
    );
    await expect(
      sendMqtt([result(true)], base('mqtt://127.0.0.1:1'), {
        ...delivery,
        networkGuard: new NetworkGuard({ allowPrivateAddresses: false, allowedHosts: [] })
      })
    ).rejects.toThrow();
    await expect(
      sendMqtt([result(true)], { ...base('mqtt://127.0.0.1:1'), enabled: false }, delivery)
    ).resolves.toBeUndefined();
    await expect(
      sendMqtt([result(true)], base('mqtt://127.0.0.1:1'), { ...delivery, maxPayloadLength: 10 })
    ).rejects.toThrow('MQTT payload');
  });
});

describe('notify dispatches ntfy and MQTT', () => {
  it('delivers through both channels when changes are present', async () => {
    const broker = await fakeBroker();
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    try {
      await notify(
        [result(true)],
        {
          onlyChanges: true,
          contentMode: 'summary',
          maxContentLength: 500,
          maxPayloadLength: 1_000_000,
          timeoutMs: 2000,
          failOnError: true,
          webhooks: [],
          ntfy: {
            enabled: true,
            server: 'https://ntfy.example',
            topic: 't',
            priority: 3,
            tags: []
          },
          mqtt: { enabled: true, url: broker.url, topic: 'pcc', qos: 1, retain: false }
        },
        { network: { allowPrivateAddresses: true, allowedHosts: [] } }
      );
      expect(fetchMock).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(broker.received[0]?.topic).toBe('pcc'));
    } finally {
      await broker.close();
    }
  });
});

describe('ntfy and MQTT configuration', () => {
  const minimal = { urls: [{ url: 'https://example.com', selectors: [{ cssPath: 'main' }] }] };

  it('applies defaults and accepts valid channels', () => {
    const config = parseConfig({
      ...minimal,
      notifications: {
        ntfy: { enabled: true, topic: 'pcc-alerts' },
        mqtt: { enabled: true, url: 'mqtts://broker.example', topic: 'home/pcc' }
      }
    });
    expect(config.notifications?.ntfy).toMatchObject({
      server: 'https://ntfy.sh',
      priority: 3,
      tags: []
    });
    expect(config.notifications?.mqtt).toMatchObject({ qos: 1, retain: false });
  });

  it('rejects unsafe or invalid channel settings', () => {
    const bad = [
      { ntfy: { enabled: true, topic: 'has space' } },
      { ntfy: { enabled: true, topic: 't', priority: 9 } },
      { ntfy: { enabled: true, topic: 't', server: 'ftp://ntfy.example' } },
      { mqtt: { enabled: true, url: 'http://broker.example', topic: 't' } },
      { mqtt: { enabled: true, url: 'mqtt://u:p@broker.example', topic: 't' } },
      { mqtt: { enabled: true, url: 'mqtt://broker.example', topic: 'a/#' } },
      { mqtt: { enabled: true, url: 'mqtt://broker.example', topic: 't', qos: 2 } }
    ];
    for (const notifications of bad)
      expect(() => parseConfig({ ...minimal, notifications })).toThrow();
  });
});
