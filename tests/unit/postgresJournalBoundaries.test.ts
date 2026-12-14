import { expect, it, vi } from 'vitest';

import type { CheckRecord } from '../../src/monitor/journal.js';
import { PostgresCheckLedger } from '../../src/monitor/postgresCheckLedger.js';
import { PostgresHistoryQueue } from '../../src/monitor/postgresHistoryQueue.js';
import {
  journalJson,
  journalNamespace,
  journalText
} from '../../src/monitor/postgresJournalSql.js';
import { PostgresOutbox } from '../../src/monitor/postgresOutbox.js';

const schema = 'monitor_fixture';
const since = '2026-01-01T00:00:00.000Z';
const until = '2026-01-02T00:00:00.000Z';

it('rejects invalid HTTP statuses before writing a PostgreSQL check', async () => {
  const execute = vi.fn<(sql: string) => Promise<string>>().mockResolvedValue('');
  const ledger = new PostgresCheckLedger(schema, execute);
  const check: CheckRecord = {
    runId: 'fixture',
    target: 'fixture',
    startedAt: since,
    endedAt: until,
    validated: false,
    status: 'error',
    retries: 0,
    authentication: 'not-required',
    baselineVersion: '1',
    evidenceId: '',
    storageResult: 'not-required',
    rejectedCandidates: 0,
    payload: {}
  };
  for (const httpStatus of [99, 600, 200.5])
    await expect(ledger.record({ ...check, httpStatus })).rejects.toThrow(
      'Invalid check HTTP status'
    );
  expect(execute).not.toHaveBeenCalled();
  await ledger.record(check);
  expect(execute.mock.calls[0][0]).toContain('0,NULL,');
});

it('retains the replay cursor on an oversized record and does not query with an invalid cursor', async () => {
  const execute = vi
    .fn<(sql: string) => Promise<string>>()
    .mockResolvedValueOnce('{"cursor":9,"records":[],"oversized":false}')
    .mockResolvedValueOnce('{"cursor":9,"records":[],"oversized":true}');
  const ledger = new PostgresCheckLedger(schema, execute);
  for (const cursor of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    await expect(ledger.checkPage(since, until, cursor)).rejects.toThrow('Invalid replay cursor');
  expect(execute).not.toHaveBeenCalled();
  await expect(ledger.checkPage(since, until, 9)).resolves.toEqual({ cursor: 9, records: [] });
  expect(execute.mock.calls[0][0]).not.toContain(' AND target=');
  await expect(ledger.checkPage(since, until, 9, 'example')).rejects.toThrow('export limit');
  expect(execute.mock.calls[1][0]).toContain(` AND target=${journalText('example')}`);
});

it('accepts only a valid journal namespace and serializable data', () => {
  expect(journalNamespace(schema)).toBe('"monitor_fixture"');
  expect(() => journalNamespace('public')).toThrow('dedicated');
  expect(() => journalText('invalid\0text')).toThrow('NUL');
  expect(() => journalJson(undefined)).toThrow('serializable');
});

it('archives only rows still eligible and supports unlimited and bounded batches', async () => {
  const execute = vi
    .fn<(sql: string) => Promise<string>>()
    .mockResolvedValueOnce('[{"id":"a","payload":"{}"},{"id":"b","payload":"{}"}]')
    .mockResolvedValueOnce('1\n')
    .mockResolvedValueOnce('0\n')
    .mockResolvedValueOnce('[]');
  const outbox = new PostgresOutbox(schema, execute);
  const archive = vi.fn((id: string) => `archive-${id}`);
  for (const limit of [-2, 0.5])
    await expect(outbox.archiveDelivered(until, archive, limit)).rejects.toThrow(
      'Invalid archive limit'
    );
  expect(execute).not.toHaveBeenCalled();
  await expect(outbox.archiveDelivered(until, archive)).resolves.toBe(1);
  expect(archive.mock.calls).toEqual([
    ['a', '{}'],
    ['b', '{}']
  ]);
  expect(execute.mock.calls[0][0]).toContain('LIMIT ALL');
  expect(execute.mock.calls[1][0]).toContain('delivered IS NOT NULL AND payload NOT LIKE');
  await expect(outbox.archiveDelivered(until, archive, 5)).resolves.toBe(0);
  expect(execute.mock.calls[3][0]).toContain('LIMIT 5');
});

it('rejects invalid leases and separates permanent payload failures from retries', async () => {
  const execute = vi.fn<(sql: string) => Promise<string>>().mockResolvedValue('1');
  const outbox = new PostgresOutbox(schema, execute);
  for (const [owner, lease] of [
    ['', 1000],
    ['worker', 0],
    ['worker', 1.5]
  ] as const)
    await expect(outbox.claim(owner, since, lease)).rejects.toThrow('Invalid outbox lease');
  expect(execute).not.toHaveBeenCalled();
  await outbox.completeClaim('message', 'worker', false, 'Invalid content', 'payload');
  expect(execute.mock.calls[0][0]).toContain(`state=${journalText('quarantined')}`);
  await outbox.completeClaim('message', 'worker', false, 'Try again', 'transient', until, since);
  expect(execute.mock.calls[1][0]).toContain(`state=${journalText('pending')}`);
  expect(execute.mock.calls[1][0]).toContain(`next_attempt=${journalText(until)}`);
  await expect(outbox.renewClaim('message', 'worker', until)).resolves.toBe(true);
});

it('projects mail without inventing event routes and returns null for an absent delivery', async () => {
  const execute = vi
    .fn<(sql: string) => Promise<string>>()
    .mockResolvedValueOnce('')
    .mockResolvedValueOnce('\n')
    .mockResolvedValueOnce('null');
  const outbox = new PostgresOutbox(schema, execute);
  await outbox.projectDestinations([]);
  expect(execute).not.toHaveBeenCalled();
  await outbox.projectDestinations([{ id: 'empty-digest', payload: null, eventIds: [] }]);
  expect(execute.mock.calls[0][0]).toContain('SELECT count(*) FROM frozen');
  expect(execute.mock.calls[0][0]).not.toContain('monitor_routes');
  await expect(
    outbox.latestFullReportDelivery('fixture@example.test', since, until)
  ).resolves.toBeNull();
  await expect(outbox.latestDailyDelivery()).resolves.toBeNull();
  expect(execute.mock.calls[2][0]).not.toContain('per_recipient');
});

it('uses an unbounded history query only for the explicit default', async () => {
  const execute = vi.fn<(sql: string) => Promise<string>>().mockResolvedValue('[]');
  const history = new PostgresHistoryQueue(schema, execute);
  for (const limit of [-2, 1.5])
    await expect(history.backlog(limit)).rejects.toThrow('Invalid history queue limit');
  expect(execute).not.toHaveBeenCalled();
  await expect(history.backlog()).resolves.toEqual([]);
  expect(execute.mock.calls[0][0]).toContain('LIMIT ALL');
  await expect(history.backlog(0)).resolves.toEqual([]);
  expect(execute.mock.calls[1][0]).toContain('LIMIT 0');
});
