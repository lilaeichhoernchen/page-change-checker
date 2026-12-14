import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { metricsServer, prometheusSnapshot } from '../../src/monitor/metricsEndpoint.js';

it('exports only aggregate health numbers and makes missing snapshots explicit', () => {
  const now = '2026-12-11T12:00:00Z';
  const body = prometheusSnapshot(
    {
      now,
      lastCompletedAt: '2026-12-11T11:59:00Z',
      taskRunning: true,
      issues: ['private target'],
      metrics: {
        targets: [{ target: 'private label', neverSucceeded: true }],
        queue: { pending: 2, quarantined: 0, historyBacklog: 1 }
      }
    },
    Date.parse(now) + 10_000
  );
  expect(body).toContain('pcc_health_snapshot_age_seconds 10');
  expect(body).toContain('pcc_monitor_last_completed_age_seconds 70');
  expect(body).toContain('pcc_monitor_never_validated_targets 1');
  expect(body).toContain('pcc_monitor_pending_mail 2');
  expect(body).not.toContain('private');
  expect(prometheusSnapshot(null)).toBe('pcc_health_snapshot_available 0\n');
});

it('serves a missing snapshot as unhealthy and rejects writes', async () => {
  const server = metricsServer(join(tmpdir(), randomUUID(), 'coverage-health.json'));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const root = `http://127.0.0.1:${address.port}`;

    const response = await fetch(`${root}/metrics`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pcc_health_snapshot_available 0\n');
    expect((await fetch(`${root}/metrics`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${root}/`)).status).toBe(404);
  } finally {
    server.close();
  }
});
