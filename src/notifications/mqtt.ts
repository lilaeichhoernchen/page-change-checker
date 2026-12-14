import { randomBytes } from 'node:crypto';
import { connect as connectTcp, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

import type { MqttConfig, UrlScrapeResult } from '../core/types.js';

import {
  prepareNotificationResults,
  resolveDeliveryOptions,
  type ChannelDeliveryOptions
} from './content.js';

/** Minimal MQTT 3.1.1 publisher: CONNECT, one PUBLISH (QoS 0 or 1), DISCONNECT.
 * Kept dependency-free so the broker connection follows the outbound network policy. */

const CONNACK_REASONS: Record<number, string> = {
  1: 'unacceptable protocol version',
  2: 'client identifier rejected',
  3: 'server unavailable',
  4: 'bad user name or password',
  5: 'not authorized'
};

export function encodeRemainingLength(length: number): Buffer {
  if (!Number.isInteger(length) || length < 0 || length > 268_435_455)
    throw new Error('MQTT packet too large');
  const bytes: number[] = [];
  let value = length;
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 0x80;
    bytes.push(byte);
  } while (value > 0);
  return Buffer.from(bytes);
}

function encodeString(value: string | Buffer): Buffer {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  if (data.length > 0xffff) throw new Error('MQTT string field too long');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(data.length);
  return Buffer.concat([length, data]);
}

function packet(header: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([header]), encodeRemainingLength(body.length), body]);
}

export function connectPacket(options: {
  clientId: string;
  username?: string;
  password?: string;
  keepAliveSeconds: number;
}): Buffer {
  let flags = 0x02; // clean session
  if (options.username !== undefined) flags |= 0x80;
  if (options.password !== undefined) flags |= 0x40;
  const keepAlive = Buffer.alloc(2);
  keepAlive.writeUInt16BE(options.keepAliveSeconds);
  return packet(
    0x10,
    Buffer.concat([
      encodeString('MQTT'),
      Buffer.from([0x04, flags]),
      keepAlive,
      encodeString(options.clientId),
      ...(options.username !== undefined ? [encodeString(options.username)] : []),
      ...(options.password !== undefined ? [encodeString(options.password)] : [])
    ])
  );
}

export function publishPacket(options: {
  topic: string;
  payload: Buffer;
  qos: 0 | 1;
  retain: boolean;
  packetId: number;
}): Buffer {
  const header = 0x30 | (options.qos << 1) | (options.retain ? 1 : 0);
  const id = Buffer.alloc(options.qos > 0 ? 2 : 0);
  if (options.qos > 0) id.writeUInt16BE(options.packetId);
  return packet(header, Buffer.concat([encodeString(options.topic), id, options.payload]));
}

/** Read complete MQTT packets from a byte stream. */
class PacketReader {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): { type: number; body: Buffer }[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const packets: { type: number; body: Buffer }[] = [];
    for (;;) {
      if (this.buffer.length < 2) return packets;
      let length = 0,
        multiplier = 1,
        offset = 1;
      for (;;) {
        if (offset >= this.buffer.length) return packets;
        if (offset > 4) throw new Error('Malformed MQTT remaining length');
        const byte = this.buffer[offset++];
        length += (byte & 0x7f) * multiplier;
        multiplier *= 128;
        if ((byte & 0x80) === 0) break;
      }
      if (this.buffer.length < offset + length) return packets;
      packets.push({
        type: this.buffer[0] >> 4,
        body: this.buffer.subarray(offset, offset + length)
      });
      this.buffer = this.buffer.subarray(offset + length);
    }
  }
}

export function mqttPayload(results: UrlScrapeResult[], at = new Date()): string {
  const changed = results.filter((r) => r.targets.some((t) => t.changed === true));
  return JSON.stringify({
    source: 'page-change-checker',
    at: at.toISOString(),
    changedPages: changed.length,
    changes: changed.map((result) => ({
      url: result.url,
      tags: result.tags ?? [],
      targets: result.targets
        .filter((t) => t.changed === true)
        .map((t) => ({
          name: t.name ?? null,
          cssPath: t.cssPath,
          oldContent: t.oldContent,
          newContent: t.newContent
        }))
    }))
  });
}

export function parseBrokerUrl(raw: string): { host: string; port: number; tls: boolean } {
  const url = new URL(raw);
  if (url.protocol !== 'mqtt:' && url.protocol !== 'mqtts:')
    throw new Error('MQTT URL must use mqtt:// or mqtts://');
  if (url.username || url.password)
    throw new Error('Put MQTT credentials in username/password, not in the URL');
  const tls = url.protocol === 'mqtts:';
  return {
    host: url.hostname.replace(/^\[|\]$/gu, ''),
    port: url.port ? Number(url.port) : tls ? 8883 : 1883,
    tls
  };
}

export async function sendMqtt(
  results: UrlScrapeResult[],
  config: MqttConfig,
  options: Partial<ChannelDeliveryOptions> = {}
): Promise<void> {
  if (!config.enabled) return;

  const delivery = resolveDeliveryOptions(options);
  const broker = parseBrokerUrl(config.url);
  await delivery.networkGuard.assertHostAllowed(broker.host);

  const payload = Buffer.from(mqttPayload(prepareNotificationResults(results, delivery)), 'utf8');
  if (payload.length > delivery.maxPayloadLength) {
    throw new Error(
      `MQTT payload is ${payload.length.toString()} bytes; limit is ${delivery.maxPayloadLength.toString()} bytes`
    );
  }
  const packetId = 1;
  const connect = connectPacket({
    clientId: config.clientId ?? `page-change-checker-${randomBytes(6).toString('hex')}`,
    username: config.username,
    password: config.password,
    keepAliveSeconds: Math.max(10, Math.ceil(delivery.timeoutMs / 1000) * 2)
  });
  const publish = publishPacket({
    topic: config.topic,
    payload,
    qos: config.qos,
    retain: config.retain,
    packetId
  });

  await new Promise<void>((resolvePublish, rejectPublish) => {
    const socket: Socket = broker.tls
      ? connectTls({ host: broker.host, port: broker.port, servername: broker.host })
      : connectTcp({ host: broker.host, port: broker.port });
    const reader = new PacketReader();
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.destroy();
        rejectPublish(error);
        return;
      }
      socket.end(Buffer.from([0xe0, 0x00]), () => {
        resolvePublish();
      });
    };
    const timer = setTimeout(() => {
      finish(new Error('MQTT broker did not respond before the delivery timeout'));
    }, delivery.timeoutMs);

    socket.once(broker.tls ? 'secureConnect' : 'connect', () => socket.write(connect));
    socket.on('data', (chunk: Buffer) => {
      let packets: { type: number; body: Buffer }[];
      try {
        packets = reader.push(chunk);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      for (const { type, body } of packets) {
        if (type === 2) {
          const code = body[1] ?? 255;
          if (code !== 0) {
            finish(
              new Error(
                `MQTT broker refused connection: ${CONNACK_REASONS[code] ?? 'unknown reason'}`
              )
            );
            return;
          }
          socket.write(publish, () => {
            if (config.qos === 0) finish();
          });
        } else if (type === 4 && body.length >= 2 && body.readUInt16BE(0) === packetId) {
          finish();
        }
      }
    });
    socket.once('error', (error: Error) => {
      finish(new Error(`MQTT connection failed: ${error.message}`));
    });
    socket.once('close', () => {
      finish(new Error('MQTT broker closed the connection before acknowledging'));
    });
  });
}
