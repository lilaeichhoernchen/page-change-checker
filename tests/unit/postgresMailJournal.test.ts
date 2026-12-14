import { expect, it, vi } from 'vitest';

import { projectMonitorMail } from '../../src/monitor/mail.js';
import { postgresMailJournal } from '../../src/monitor/mailJournal.js';

it('assembles a daily report through the PostgreSQL journal and awaits persistence', async () => {
  const writes: string[] = [];
  let release: () => void = () => undefined;
  const persisted = new Promise<string>((resolve) => {
    release = () => resolve('1');
  });
  let started: () => void = () => undefined;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const execute = vi.fn((sql: string) => {
    expect(sql).toContain('"monitor_fixture"');
    if (sql.startsWith('BEGIN;')) {
      writes.push(sql);
      started();
      return persisted;
    }
    if (sql.includes("'oldestHistoryAt'")) {
      return Promise.resolve(
        JSON.stringify({
          pending: 0,
          quarantined: 0,
          historyBacklog: 0,
          oldestPendingAt: null,
          oldestHistoryAt: null
        })
      );
    }
    if (sql.startsWith('SELECT count(*)')) return Promise.resolve('0');
    return Promise.resolve('[]');
  });
  const journal = postgresMailJournal('monitor_fixture', execute);
  const projected = projectMonitorMail(journal, {
    targets: [],
    checks: [],
    recipients: ['synthetic@example.test'],
    subjectPrefix: 'Test',
    since: '2026-01-01T00:00:00Z',
    now: '2026-01-01T12:00:00Z',
    dailyDate: '2026-01-01',
    sendEvents: true
  });
  const complete = vi.fn();
  void projected.then(complete);
  await writing;
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain(Buffer.from('Test — 2026-01-01').toString('hex'));
  expect(writes[0]).toContain(Buffer.from('"fullCoverage":true').toString('hex'));
  expect(complete).not.toHaveBeenCalled();
  release();
  await expect(projected).resolves.toBe(1);
});
