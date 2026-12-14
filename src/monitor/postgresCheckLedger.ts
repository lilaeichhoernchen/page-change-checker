import type { BaselineRevision, CheckRecord, ContentEvent } from './journal.js';
import type { JournalSql } from './postgresJournalSql.js';
import {
  journalJson as json,
  journalNamespace,
  journalText as text
} from './postgresJournalSql.js';
import type { CheckPage } from './replayExport.js';
import { replayPageRows } from './replayExport.js';

/** PostgreSQL check and baseline ledger. The check, events, and revisions are
 * one statement so a failed insert cannot advance a baseline or emit an event. */
export class PostgresCheckLedger {
  private readonly namespace: string;

  constructor(
    schema: string,
    private readonly execute: JournalSql
  ) {
    this.namespace = journalNamespace(schema);
  }

  async record(
    check: CheckRecord,
    events: ContentEvent[] = [],
    baselines: BaselineRevision[] = []
  ): Promise<void> {
    await this.execute(this.recordStatement(check, events, baselines));
  }

  /** One statement, usable inside a larger observation transaction. */
  recordStatement(
    check: CheckRecord,
    events: ContentEvent[] = [],
    baselines: BaselineRevision[] = []
  ): string {
    const status = check.httpStatus ?? null;
    if (status !== null && (!Number.isInteger(status) || status < 100 || status > 599))
      throw new Error('Invalid check HTTP status');
    const writes = [
      `checked AS (INSERT INTO ${this.namespace}.monitor_checks
        (target,started,ended,validated,http_status,record) VALUES
        (${text(check.target)},${text(check.startedAt)},${text(check.endedAt)},
         ${Number(check.validated)},${status ?? 'NULL'},${json(check)}))`
    ];
    if (events.length) writes.push(`events AS (${this.eventInsert(events)})`);
    if (baselines.length) {
      writes.push(`revisions AS (INSERT INTO ${this.namespace}.monitor_baselines
        (target,rule_id,version,definition,observation,at,evidence)
        VALUES ${baselines.map((revision) => this.baselineValues(revision)).join(',')})`);
    }
    return `WITH ${writes.join(',\n')} SELECT 1;`;
  }

  async addEvent(event: ContentEvent): Promise<void> {
    await this.execute(this.eventInsert([event]) + ';');
  }

  async events(since: string, until: string): Promise<ContentEvent[]> {
    return this.readEvents(`e.at >= ${text(since)} AND e.at < ${text(until)}`);
  }

  async unprojectedEvents(channel = 'email'): Promise<ContentEvent[]> {
    return this.readEvents(`NOT EXISTS (
      SELECT 1 FROM ${this.namespace}.monitor_routes AS r
      WHERE r.event=e.id AND r.channel=${text(channel)}
    )`);
  }

  async latestBaselines(target: string): Promise<BaselineRevision[]> {
    const output = await this.execute(`SELECT COALESCE(json_agg(json_build_object(
      'target',target,'ruleId',rule_id,'version',version,'definition',definition::json,
      'observation',observation::json,'at',at,'evidenceId',evidence
    ) ORDER BY id),'[]'::json) FROM (
      SELECT DISTINCT ON (rule_id) * FROM ${this.namespace}.monitor_baselines
      WHERE target=${text(target)} ORDER BY rule_id,id DESC
    ) AS latest;`);
    return JSON.parse(output) as BaselineRevision[];
  }

  /** Include the latest attempt and validated success even when they predate
   * the reporting window. Select IDs before reading large check payloads. */
  async reportChecks(since: string, until: string): Promise<CheckRecord[]> {
    const table = `${this.namespace}.monitor_checks`;
    const output = await this.execute(`WITH eligible AS (
      SELECT id,target,ended,validated FROM ${table} WHERE ended < ${text(until)}
    ), last_attempt AS (
      SELECT DISTINCT ON (target) id FROM eligible ORDER BY target,ended DESC,id DESC
    ), last_success AS (
      SELECT DISTINCT ON (target) id FROM eligible WHERE validated=1
      ORDER BY target,ended DESC,id DESC
    ), selected AS (
      SELECT id FROM eligible WHERE ended >= ${text(since)}
      UNION SELECT id FROM last_attempt
      UNION SELECT id FROM last_success
    ), report AS (
      SELECT id,ended,validated,record::json AS entry FROM ${table} JOIN selected USING(id)
    )
    SELECT COALESCE(json_agg(compact.value ORDER BY ended,id),'[]'::json)
    FROM report CROSS JOIN LATERAL (
      SELECT json_object_agg(key,value) AS value FROM (
        SELECT key,value FROM json_each(entry) WHERE key <> 'payload'
        UNION ALL SELECT 'payload', json_strip_nulls(json_build_object(
        'id', entry->'payload'->'id', 'label', entry->'payload'->'label',
        'url', entry->'payload'->'url', 'title', entry->'payload'->'title',
        'checkedAt', entry->'payload'->'checkedAt', 'status', entry->'payload'->'status',
        'error', entry->'payload'->'error', 'warnings', entry->'payload'->'warnings',
        'notes', entry->'payload'->'notes',
        'lastInterestingChangeAt', entry->'payload'->'lastInterestingChangeAt',
        'evidenceId', entry->'payload'->'evidenceId',
        'screenshotPath', entry->'payload'->'screenshotPath',
        'diffScreenshotPath', entry->'payload'->'diffScreenshotPath',
        'text', CASE WHEN validated <> 1 THEN
           left(entry->'payload'->>'text',12000) ||
           CASE WHEN length(entry->'payload'->>'text') > 12000 THEN ' [truncated in digest]' ELSE '' END
        END
        ))
      ) AS fields
    ) AS compact;`);
    return JSON.parse(output) as CheckRecord[];
  }

  async checks(since: string, until: string): Promise<CheckRecord[]> {
    const output = await this
      .execute(`SELECT COALESCE(json_agg(record::json ORDER BY id),'[]'::json)
      FROM ${this.namespace}.monitor_checks WHERE ended >= ${text(since)} AND ended < ${text(until)};`);
    return JSON.parse(output) as CheckRecord[];
  }

  async checkPage(
    since: string,
    until: string,
    after: number,
    target?: string
  ): Promise<CheckPage> {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid replay cursor');
    const budget = 8 * 1024 * 1024;
    const scope = target === undefined ? '' : ` AND target=${text(target)}`;
    const output = await this.execute(`WITH candidates AS (
      SELECT id,record FROM ${this.namespace}.monitor_checks
      WHERE id > ${after} AND ended >= ${text(since)} AND ended < ${text(until)}${scope}
      ORDER BY id LIMIT ${replayPageRows}
    ), sized AS (
      SELECT id,record,sum(octet_length(record)+8) OVER(ORDER BY id) AS bytes
      FROM candidates
    ) SELECT json_build_object(
      'cursor',COALESCE(max(id) FILTER(WHERE bytes <= ${budget}),${after}),
      'records',COALESCE(json_agg(record::json ORDER BY id) FILTER(WHERE bytes <= ${budget}),'[]'::json),
      'oversized',COALESCE(min(bytes) > ${budget},false)
    ) FROM sized;`);
    const { oversized, ...page } = JSON.parse(output) as CheckPage & { oversized: boolean };
    if (oversized) throw new Error('Replay record exceeds the per-page export limit');
    return page;
  }

  private eventInsert(events: ContentEvent[]): string {
    const rows = events.map(
      (e) => `(${text(e.id)},${text(e.target)},${text(e.at)},${text(e.kind)},${json(e.payload)})`
    );
    return `INSERT INTO ${this.namespace}.monitor_events(id,target,at,kind,payload)
      VALUES ${rows.join(',')} ON CONFLICT(id) DO NOTHING`;
  }

  private async readEvents(predicate: string): Promise<ContentEvent[]> {
    const output = await this.execute(`SELECT COALESCE(json_agg(json_build_object(
      'id',e.id,'target',e.target,'at',e.at,'kind',e.kind,'payload',e.payload::json
    ) ORDER BY e.at,e.id COLLATE "C"),'[]'::json)
    FROM ${this.namespace}.monitor_events AS e WHERE ${predicate};`);
    return JSON.parse(output) as ContentEvent[];
  }

  private baselineValues(revision: BaselineRevision): string {
    return `(${text(revision.target)},${text(revision.ruleId)},${text(revision.version)},
      ${json(revision.definition)},${json(revision.observation)},${text(revision.at)},${text(revision.evidenceId)})`;
  }
}
