import { expect, it } from 'vitest';

import { prometheusSnapshot } from '../../src/monitor/metricsEndpoint.js';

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
