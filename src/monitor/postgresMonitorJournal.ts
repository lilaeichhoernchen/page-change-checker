import type { JournalTarget, MetricCheck, MetricTarget } from './journalMetrics.js';
import { journalMetrics } from './journalMetrics.js';
import { PostgresCheckLedger } from './postgresCheckLedger.js';
import { PostgresHistoryQueue } from './postgresHistoryQueue.js';
import type { JournalSql } from './postgresJournalSql.js';
import { journalJson, journalNamespace, journalText as text } from './postgresJournalSql.js';
import { PostgresOutbox } from './postgresOutbox.js';

/** Components of a single PostgreSQL journal, backed by one namespace. */
export class PostgresMonitorJournal {
  readonly checks: PostgresCheckLedger;
  readonly history: PostgresHistoryQueue;
  readonly outbox: PostgresOutbox;
  private readonly namespace: string;

  constructor(
    schema: string,
    private readonly execute: JournalSql
  ) {
    this.namespace = journalNamespace(schema);
    this.checks = new PostgresCheckLedger(schema, execute);
    this.history = new PostgresHistoryQueue(schema, execute);
    this.outbox = new PostgresOutbox(schema, execute);
  }

  async registerTargets(targets: JournalTarget[], now = new Date().toISOString()): Promise<void> {
    const table = `${this.namespace}.monitor_targets`;
    const unique = [...new Map(targets.map((target) => [target.id, target])).values()];
    if (!unique.length) {
      await this.execute(`DELETE FROM ${table};`);
      return;
    }
    await this.execute(`WITH configuration(target,definition,registered) AS (
      VALUES ${unique.map((target) => `(${text(target.id)},${journalJson(target)},${text(now)})`).join(',')}
    ), removed AS (
      DELETE FROM ${table} AS existing WHERE NOT EXISTS (
        SELECT 1 FROM configuration WHERE configuration.target=existing.target
      )
    ) INSERT INTO ${table}(target,definition,registered) SELECT * FROM configuration
      ON CONFLICT(target) DO UPDATE SET definition=excluded.definition;`);
  }

  async metrics(since: string, until: string) {
    const [targets, period, queue] = await Promise.all([
      this.metricTargets(until),
      this.metricChecks(since, until),
      this.outbox.queueHealth(until)
    ]);
    return journalMetrics(targets, period, queue, since, until);
  }

  private async metricTargets(until: string): Promise<MetricTarget[]> {
    const targets = `${this.namespace}.monitor_targets`;
    const checks = `${this.namespace}.monitor_checks`;
    const end = text(until);
    const output = await this.execute(`WITH aliases AS (
      SELECT target FROM ${targets}
      UNION SELECT DISTINCT target FROM ${checks}
        WHERE ended < ${end} AND NOT EXISTS (SELECT 1 FROM ${targets})
    ) SELECT COALESCE(json_agg(json_build_object(
      'target',a.target,'intervalMs',COALESCE((t.definition::json->>'intervalMs')::bigint,0),
      'registered',t.registered,'earliest',(SELECT min(started) FROM ${checks} WHERE target=a.target),
      'lastAttempt',(SELECT ended FROM ${checks}
        WHERE target=a.target AND ended < ${end} ORDER BY ended DESC LIMIT 1),
      'lastSuccess',(SELECT ended FROM ${checks}
        WHERE target=a.target AND ended < ${end} AND validated=1 ORDER BY ended DESC LIMIT 1)
    ) ORDER BY a.target COLLATE "C"),'[]'::json)
    FROM aliases a LEFT JOIN ${targets} t USING(target);`);
    return JSON.parse(output) as MetricTarget[];
  }

  private async metricChecks(since: string, until: string): Promise<MetricCheck[]> {
    const output = await this.execute(`SELECT COALESCE(json_agg(json_build_object(
      'target',target,'startedAt',started,'endedAt',ended,'validated',validated=1,
      'retries',(record::json->>'retries')::integer,
      'rejectedCandidates',(record::json->>'rejectedCandidates')::integer
    ) ORDER BY id),'[]'::json) FROM ${this.namespace}.monitor_checks
    WHERE ended >= ${text(since)} AND ended < ${text(until)};`);
    return JSON.parse(output) as MetricCheck[];
  }
}
