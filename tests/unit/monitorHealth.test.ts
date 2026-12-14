import { expect, it } from 'vitest';

import {
  coverageDegradation,
  isStructuralFailure,
  sustainedDegradation
} from '../../src/monitor/health.js';

it('waits for the configured structural failure threshold and excludes transient errors', () => {
  const now = '2026-10-02T12:00:00Z';
  const snapshot = {
    now,
    lastCompletedAt: now,
    intervalMs: 1800000,
    taskRunning: true,
    targets: [
      {
        target: 'frequent',
        lastSuccessAt: now,
        coverageAgeMs: 0,
        staleAfterMs: 86400000,
        structuralFailureStreak: 9,
        structuralFailureThreshold: 10
      },
      {
        target: 'daily',
        lastSuccessAt: now,
        coverageAgeMs: 0,
        staleAfterMs: 86400000,
        structuralFailureStreak: 3,
        structuralFailureThreshold: 3
      }
    ],
    queue: {
      oldestPendingAgeMs: 0,
      pending: 0,
      quarantined: 0,
      oldestHistoryAgeMs: 0,
      historyBacklog: 0
    }
  };
  expect(coverageDegradation(snapshot)).toEqual([
    expect.stringMatching(/^daily:.*3 consecutive/iu)
  ]);
  expect(isStructuralFailure('Required element was not found or could not be captured.')).toBe(
    true
  );
  expect(isStructuralFailure('HTTP 503')).toBe(false);
  expect(isStructuralFailure('Browser startup timed out before the page could be checked.')).toBe(
    false
  );
});

it('detects stopped tasks, stale success and delivery/storage backlogs independently', () => {
  const now = '2026-10-02T12:00:00Z';
  expect(
    sustainedDegradation({
      now,
      lastCompletedAt: now,
      lastSuccessAt: now,
      intervalMs: 1800000,
      taskRunning: true,
      unsentEvents: 0,
      historyBacklog: 0
    })
  ).toEqual([]);
  expect(
    sustainedDegradation({
      now,
      lastCompletedAt: null,
      lastSuccessAt: null,
      intervalMs: 1800000,
      taskRunning: false,
      unsentEvents: 2,
      historyBacklog: 3
    })
  ).toEqual([
    'scheduled-task-stopped',
    'checks-stale',
    'validated-success-stale',
    'delivery-backlog',
    'history-backlog'
  ]);
  expect(
    sustainedDegradation({
      now,
      lastCompletedAt: '2026-10-01',
      lastSuccessAt: '2026-10-01',
      intervalMs: 86400000,
      taskRunning: true,
      unsentEvents: 0,
      historyBacklog: 0
    })
  ).toEqual([]);
});

it('does not report a stopped task while the latest check is still fresh', () => {
  const now = '2026-10-02T12:00:00Z';
  expect(
    sustainedDegradation({
      now,
      lastCompletedAt: now,
      lastSuccessAt: now,
      intervalMs: 1800000,
      taskRunning: false,
      unsentEvents: 0,
      historyBacklog: 0
    })
  ).toEqual([]);
  expect(
    coverageDegradation({
      now,
      lastCompletedAt: now,
      intervalMs: 1800000,
      taskRunning: false,
      targets: [],
      queue: {
        oldestPendingAgeMs: 0,
        pending: 0,
        quarantined: 0,
        oldestHistoryAgeMs: 0,
        historyBacklog: 0
      }
    })
  ).toEqual([]);
  expect(
    coverageDegradation({
      now,
      lastCompletedAt: '2026-10-02T09:00:00Z',
      intervalMs: 1800000,
      taskRunning: false,
      targets: [],
      queue: {
        oldestPendingAgeMs: 0,
        pending: 0,
        quarantined: 0,
        oldestHistoryAgeMs: 0,
        historyBacklog: 0
      }
    })
  ).toEqual(['scheduled-task-stopped', 'checks-stale']);
});
