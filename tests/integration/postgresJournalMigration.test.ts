import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import type { CheckRecord } from '../../src/monitor/journal.js';
import { MonitorJournal } from '../../src/monitor/journal.js';
import { PostgresCheckLedger } from '../../src/monitor/postgresCheckLedger.js';
import { PostgresHistoryQueue } from '../../src/monitor/postgresHistoryQueue.js';
import { postgresJournalClient } from '../../src/monitor/postgresJournalClient.js';
import { PostgresMonitorJournal } from '../../src/monitor/postgresMonitorJournal.js';
import { PostgresOutbox } from '../../src/monitor/postgresOutbox.js';
import { planJournalImport } from '../../src/tooling/postgresJournalMigration.js';

it(
  'bulk imports an isolated journal, verifies writes, and leaves no schema',
  { skip: !process.env.PCC_TEST_PSQL, timeout: 30000 },
  async () => {
    const schema = `monitor_rehearsal_test_${process.pid}`;
    const db = new Database(':memory:');
    let sql: string;
    try {
      new MonitorJournal(db);
      db.prepare('INSERT INTO monitor_storage VALUES(?,?,?,?,?)').run(
        41,
        'synthetic',
        '2026-01-01',
        'stored',
        'α\n\\.\r\n\\N\t'
      );
      const statements = [...planJournalImport(db, schema).statements()];
      expect(statements.pop()).toBe('ROLLBACK;\n');
      sql = statements.join('');
    } finally {
      db.close();
    }

    sql += `
      SELECT 'payload:' || encode(convert_to(detail, 'UTF8'), 'hex') FROM ${schema}.monitor_storage WHERE id=41;
      INSERT INTO ${schema}.monitor_storage(sample, at, outcome, detail)
        VALUES ('synthetic', '2026-01-01', 'stored', '') RETURNING 'next-id:' || id;
      INSERT INTO ${schema}.monitor_outbox(id, created, payload)
        VALUES ('synthetic', '2026-01-01', '{}') RETURNING 'outbox:' || state || ':' || attempts;
      DO $$ BEGIN
        UPDATE ${schema}.monitor_storage SET detail = 'unexpected' WHERE id = 41;
        RAISE EXCEPTION 'mutation unexpectedly succeeded';
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM <> 'ledger is append-only' THEN RAISE; END IF;
      END $$;
    `;
    const append = (statement: string) => {
      sql += statement + '\n';
      return Promise.resolve('[]');
    };
    const queue = new PostgresHistoryQueue(schema, append);
    const sample = "odd ' id";
    await queue.spool(sample, { observedAt: '2026-01-02', data: 'α' }, '2026-01-01');
    await queue.spool(sample, { observedAt: '2026-01-01' }, '2026-01-01');
    await queue.spool('older', { observedAt: '2026-01-01' }, '2026-01-02');
    await queue.backlog(1);
    await queue.storageAttempt(sample, 'attempted', '', '2026-01-03');
    await queue.acknowledgeStorage(sample, '2026-01-03');
    await queue.acknowledgeStorage(sample, '2026-01-03');
    sql += `
      SELECT 'queue:' || count(*) FROM ${schema}.monitor_spool;
      SELECT 'attempts:' || string_agg(outcome, ',' ORDER BY id) FROM ${schema}.monitor_storage WHERE sample='odd '' id';
      ALTER TABLE ${schema}.monitor_baselines ADD CONSTRAINT accepted_version CHECK(version <> 'blocked');
    `;
    const ledger = new PostgresCheckLedger(schema, append);
    const check: CheckRecord = {
      runId: 'run',
      target: 'synthetic',
      startedAt: '2026-01-01',
      endedAt: '2026-01-02',
      validated: true,
      httpStatus: 200,
      status: 'changed',
      retries: 0,
      authentication: 'verified',
      baselineVersion: '1',
      evidenceId: 'evidence',
      storageResult: 'ok',
      rejectedCandidates: 0,
      payload: { text: 'α' }
    };
    const event = {
      id: 'event',
      target: check.target,
      at: check.endedAt,
      kind: 'content' as const,
      payload: 'α'
    };
    const baseline = {
      target: check.target,
      ruleId: 'rule',
      version: '1',
      definition: { text: 'α' },
      observation: { value: 'first' },
      at: check.endedAt,
      evidenceId: check.evidenceId
    };
    await ledger.record(check, [event], [baseline]);
    await ledger.record(
      check,
      [event],
      [{ ...baseline, version: '2', observation: { value: 'latest' } }]
    );
    const failed = { ...check, endedAt: '2026-01-03', validated: false, status: 'failed' };
    await ledger.record(failed);
    await ledger.latestBaselines(check.target);
    await ledger.reportChecks('2026-01-03', '2026-01-04');
    const failing = new PostgresCheckLedger(schema, (statement) => {
      sql += `DO $$ BEGIN EXECUTE $statement$${statement}$statement$;
        RAISE EXCEPTION 'expected baseline constraint failure';
        EXCEPTION WHEN check_violation THEN NULL;
      END $$;\n`;
      return Promise.resolve('');
    });
    await failing.record(
      check,
      [{ ...event, id: 'aborted' }],
      [{ ...baseline, version: 'blocked' }]
    );
    sql += `UPDATE ${schema}.monitor_outbox SET delivered='2026-01-01' WHERE id='synthetic';\n`;
    const staged = (result: string) => (statement: string) => {
      sql += statement + '\n';
      return Promise.resolve(result);
    };
    const worker = new PostgresOutbox(schema, staged('null'));
    await worker.enqueue('message', { subject: 'synthetic α' }, '2026-01-02T00:00:00.000Z');
    await worker.enqueue('message', { subject: 'duplicate' }, '2026-01-02T00:00:00.000Z');
    const at = (seconds: string) => `2026-01-02T00:00:${seconds}.000Z`;
    await worker.claim('first', at('00'), 5_000);
    await worker.claim('second', at('01'));
    await worker.claim('second', at('06'));
    const stale = new PostgresOutbox(schema, staged('0'));
    await expect(stale.renewClaim('message', 'first', at('30'))).resolves.toBe(false);
    await expect(
      stale.completeClaim('message', 'first', true, 'stale', null, null, at('07'))
    ).rejects.toThrow('ownership was lost');
    const current = new PostgresOutbox(schema, staged('1'));
    await current.completeClaim(
      'message',
      'second',
      false,
      'retry',
      'transient',
      at('20'),
      at('08')
    );
    await worker.claim('third', at('19'));
    await worker.claim('third', at('20'));
    await current.completeClaim('message', 'third', true, 'accepted', null, null, at('21'));
    // Keep the entire fixture rollback-only, including operations that own a
    // transaction when invoked against a real journal.
    const projection = new PostgresOutbox(schema, (statement) => {
      const body = /^BEGIN;\n([\s\S]*)\n\s*COMMIT;$/u.exec(statement)?.[1];
      if (!body) throw new Error('Expected exactly one projection transaction');
      sql += body + '\n';
      return Promise.resolve('');
    });
    const recipient = 'synthetic@example.test';
    const otherRecipient = 'other@example.test';
    const mail = { recipient, fullCoverage: true, dailyDate: '2026-01-02', cutoff: at('10') };
    await ledger.unprojectedEvents();
    await projection.projectDestinations([
      { id: 'report-a', payload: mail, eventIds: ['event'] },
      {
        id: 'report-b',
        payload: { ...mail, recipient: otherRecipient, cutoff: at('12') },
        eventIds: ['event']
      }
    ]);
    await projection.projectDestinations([
      { id: 'report-a', payload: mail, eventIds: ['not-routed'] },
      { id: 'report-c', payload: mail, eventIds: ['not-routed'] }
    ]);
    await ledger.unprojectedEvents();
    sql += `UPDATE ${schema}.monitor_outbox SET delivered='${at('22')}' WHERE id='report-a';\n`;
    const lookup = new PostgresOutbox(schema, staged('{}'));
    await lookup.latestFullReportDelivery(recipient, at('00'), at('30'));
    await lookup.queueHealth(at('30'));
    await queue.storageRecords('2026-01-03', '2026-01-04');
    sql += "SELECT 'daily-observations';\n";
    await lookup.latestDailyDelivery([recipient, otherRecipient]);
    sql += `UPDATE ${schema}.monitor_outbox SET delivered='${at('23')}' WHERE id='report-b';\n`;
    await lookup.latestDailyDelivery([recipient, otherRecipient]);
    sql += "SELECT 'metrics-observations';\n";
    const journal = new PostgresMonitorJournal(schema, (statement) => {
      sql += statement + '\n';
      return Promise.resolve(statement.includes("'oldestHistoryAt'") ? '{}' : '[]');
    });
    await journal.registerTargets(
      [
        { id: 'synthetic', intervalMs: 1800000 },
        { id: 'removed', intervalMs: 1800000 }
      ],
      '2025-12-30'
    );
    await journal.registerTargets(
      [
        { id: 'synthetic', intervalMs: 3600000 },
        { id: 'new', intervalMs: 86400000 }
      ],
      '2026-01-03'
    );
    await journal.metrics('2026-01-03', '2026-01-04');
    sql += `
      SELECT 'projected:' || string_agg(id, ',' ORDER BY id) FROM ${schema}.monitor_outbox WHERE id LIKE 'report-%';
      SELECT 'routed:' || string_agg(event, ',' ORDER BY event) FROM ${schema}.monitor_routes;
      SELECT 'outbox-final:' || state || ':' || attempts FROM ${schema}.monitor_outbox WHERE id='message';
      SELECT 'delivery-log:' || string_agg(message, ',' ORDER BY id) FROM ${schema}.monitor_delivery WHERE event='message';
      SELECT 'checks:' || count(*) FROM ${schema}.monitor_checks;
      SELECT 'events:' || string_agg(id, ',' ORDER BY id) FROM ${schema}.monitor_events;
      SELECT 'baselines:' || count(*) FROM ${schema}.monitor_baselines;
      ROLLBACK;
      SELECT 'schemas:' || count(*) FROM pg_namespace WHERE nspname = '${schema}';
    `;
    const run = postgresJournalClient({
      psqlPath: process.env.PCC_TEST_PSQL!,
      host: 'localhost',
      port: Number(process.env.PCC_TEST_PGPORT ?? '5432'),
      user: process.env.PCC_TEST_PGUSER ?? 'postgres',
      database: process.env.PCC_TEST_PGDATABASE ?? 'postgres'
    });
    const output = await run(sql);
    expect(output).toContain('payload:' + Buffer.from('α\n\\.\r\n\\N\t').toString('hex'));
    expect(output).toContain('next-id:42');
    expect(output).toContain('outbox:pending:0');
    const [backlog, latestBaseline, reportChecks, beforeRouting, afterRouting, storage] = output
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('['));
    expect(JSON.parse(backlog ?? 'null')).toEqual([
      { id: 'older', payload: '{"observedAt":"2026-01-01"}' }
    ]);
    expect(output).toContain('queue:1');
    expect(output).toContain('attempts:queued,attempted,committed');
    expect(JSON.parse(latestBaseline ?? 'null')).toEqual([
      { ...baseline, version: '2', observation: { value: 'latest' } }
    ]);
    expect(JSON.parse(reportChecks ?? 'null')).toEqual([{ ...check, payload: {} }, failed]);
    expect(JSON.parse(beforeRouting ?? 'null')).toEqual([event]);
    expect(JSON.parse(afterRouting ?? 'null')).toEqual([]);
    expect(JSON.parse(storage ?? 'null')).toEqual([
      { sample, at: '2026-01-03', outcome: 'attempted', detail: '' },
      {
        sample,
        at: '2026-01-03',
        outcome: 'committed',
        detail: 'Database transaction acknowledged'
      }
    ]);
    expect(output).toContain('checks:3');
    expect(output).toContain('events:event');
    expect(output).toContain('baselines:2');
    const claims = output
      .split('daily-observations')[0]
      .split(/\r?\n/u)
      .filter((line) => line === 'null' || (line.startsWith('{') && line.includes('"owner"')))
      .map((line) => JSON.parse(line) as { owner: string; payload: string } | null);
    expect(claims.map((claim) => claim?.owner ?? null)).toEqual([
      'first',
      null,
      'second',
      null,
      'third'
    ]);
    expect(claims[0]?.payload).toBe('{"subject":"synthetic α"}');
    expect(output).toContain('outbox-final:delivered:3');
    expect(output).toContain('delivery-log:retry,accepted');
    expect(output).toContain('projected:report-a,report-b');
    expect(output).toContain('routed:event');
    expect(output.split(/\r?\n/u)).toContain(at('22'));
    const daily = output.split('daily-observations')[1].trim().split(/\r?\n/u);
    expect(daily.slice(0, 2).map((line) => JSON.parse(line) as unknown)).toEqual([
      null,
      { dailyDate: '2026-01-02', cutoff: at('10') }
    ]);
    const metrics = output.split('metrics-observations')[1].trim().split(/\r?\n/u);
    expect(JSON.parse(metrics[0])).toEqual([
      {
        target: 'new',
        intervalMs: 86400000,
        registered: '2026-01-03',
        earliest: null,
        lastAttempt: null,
        lastSuccess: null
      },
      {
        target: 'synthetic',
        intervalMs: 3600000,
        registered: '2025-12-30',
        earliest: '2026-01-01',
        lastAttempt: '2026-01-03',
        lastSuccess: '2026-01-02'
      }
    ]);
    expect(JSON.parse(metrics[1])).toEqual([
      {
        target: 'synthetic',
        startedAt: '2026-01-01',
        endedAt: '2026-01-03',
        validated: false,
        retries: 0,
        rejectedCandidates: 0
      }
    ]);
    const health = output.split(/\r?\n/u).find((line) => line.startsWith('{"pending"'));
    expect(JSON.parse(health ?? 'null')).toMatchObject({
      pending: 1,
      quarantined: 0,
      historyBacklog: 1
    });
    expect(output).toContain('schemas:0');
  }
);
