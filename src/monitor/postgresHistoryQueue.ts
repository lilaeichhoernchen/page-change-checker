import type { HistoryQueue } from './historyQueue.js';
import type { MailRecord } from './journal.js';
import type { JournalSql } from './postgresJournalSql.js';
import { journalJson, journalNamespace, journalText as text } from './postgresJournalSql.js';

/** PostgreSQL implementation of the history spool. Queue and ledger mutations
 * share one statement so they cannot partially succeed. No dual writes. */
export class PostgresHistoryQueue implements HistoryQueue {
  private readonly spoolTable: string;
  private readonly storageTable: string;

  constructor(
    schema: string,
    private readonly execute: JournalSql
  ) {
    const namespace = journalNamespace(schema);
    this.spoolTable = `${namespace}.monitor_spool`;
    this.storageTable = `${namespace}.monitor_storage`;
  }

  async spool(id: string, payload: unknown, now = new Date().toISOString()): Promise<void> {
    const at = text(now);
    await this.execute(`WITH added AS (
      INSERT INTO ${this.spoolTable}(id,created,payload)
      VALUES(${text(id)},${at},${journalJson(payload)})
      ON CONFLICT(id) DO NOTHING RETURNING id
    ) INSERT INTO ${this.storageTable}(sample,at,outcome,detail)
      SELECT id,${at},'queued','' FROM added;`);
  }

  async backlog(limit = -1): Promise<MailRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < -1) throw new Error('Invalid history queue limit');
    const output = await this.execute(`SELECT COALESCE(
      json_agg(json_build_object('id',id,'payload',payload) ORDER BY observed COLLATE "C", id COLLATE "C"),
      '[]'::json) FROM (
        SELECT id,payload,COALESCE(payload::jsonb->>'observedAt',created) COLLATE "C" AS observed
        FROM ${this.spoolTable} ORDER BY observed, id COLLATE "C"
        LIMIT ${limit === -1 ? 'ALL' : limit}
      ) AS batch;`);
    return JSON.parse(output) as MailRecord[];
  }

  async acknowledgeStorage(id: string, now = new Date().toISOString()): Promise<void> {
    await this.execute(`WITH removed AS (
      DELETE FROM ${this.spoolTable} WHERE id=${text(id)} RETURNING id
    ) INSERT INTO ${this.storageTable}(sample,at,outcome,detail)
      SELECT id,${text(now)},'committed','Database transaction acknowledged' FROM removed;`);
  }

  async storageAttempt(
    id: string,
    outcome: string,
    detail = '',
    now = new Date().toISOString()
  ): Promise<void> {
    await this.execute(`INSERT INTO ${this.storageTable}(sample,at,outcome,detail)
      VALUES(${text(id)},${text(now)},${text(outcome)},${text(detail)});`);
  }

  async storageRecords(
    since: string,
    until: string
  ): Promise<{ sample: string; at: string; outcome: string; detail: string }[]> {
    const output = await this.execute(`SELECT COALESCE(json_agg(json_build_object(
      'sample',sample,'at',at,'outcome',outcome,'detail',detail
    ) ORDER BY id),'[]'::json) FROM ${this.storageTable}
    WHERE at >= ${text(since)} AND at < ${text(until)};`);
    return JSON.parse(output) as { sample: string; at: string; outcome: string; detail: string }[];
  }
}
