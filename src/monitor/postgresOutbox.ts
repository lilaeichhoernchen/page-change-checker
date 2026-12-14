import type { MailRecord } from './journal.js';
import type { OutboxQueue } from './outboxQueue.js';
import type { JournalSql } from './postgresJournalSql.js';
import { journalJson, journalNamespace, journalText as text } from './postgresJournalSql.js';

type ProjectedMail = { id: string; payload: unknown; eventIds: string[] };

export class PostgresOutbox implements OutboxQueue {
  private readonly namespace: string;

  constructor(
    schema: string,
    private readonly execute: JournalSql
  ) {
    this.namespace = journalNamespace(schema);
  }

  async enqueue(id: string, payload: unknown, now = new Date().toISOString()): Promise<void> {
    await this.execute(`INSERT INTO ${this.namespace}.monitor_outbox
      (id,created,payload,daily_date,cutoff,recipient) VALUES
      ${mailValues({ id, payload, eventIds: [] }, now)} ON CONFLICT(id) DO NOTHING;`);
  }

  async hasMail(id: string): Promise<boolean> {
    const output = await this.execute(`SELECT count(*) FROM ${this.namespace}.monitor_outbox
      WHERE id=${text(id)};`);
    return output.trim() === '1';
  }

  /** Freeze the whole recipient batch and its event routing together. Never
   * route a new event into a message whose payload was already frozen. */
  async projectDestinations(
    messages: ProjectedMail[],
    channel = 'email',
    now = new Date().toISOString()
  ): Promise<void> {
    if (!messages.length) return;
    const outbox = `${this.namespace}.monitor_outbox`;
    const routes = messages.flatMap(({ id, eventIds }) =>
      eventIds.map((event) => `(${text(event)},${text(channel)},${text(id)})`)
    );
    const route = routes.length
      ? `INSERT INTO ${this.namespace}.monitor_routes(event,channel,message)
          SELECT candidate.* FROM (VALUES ${routes.join(',')}) AS candidate(event,channel,message)
          JOIN frozen ON frozen.id=candidate.message ON CONFLICT(event,channel) DO NOTHING`
      : 'SELECT count(*) FROM frozen';
    await this.execute(`BEGIN;
      SELECT pg_advisory_xact_lock(hashtext(${text(this.namespace)}), 77131);
      WITH batch(id,created,payload,daily_date,cutoff,recipient) AS (
        VALUES ${messages.map((mail) => mailValues(mail, now)).join(',')}
      ), frozen AS (
        INSERT INTO ${outbox}(id,created,payload,daily_date,cutoff,recipient)
        SELECT * FROM batch WHERE NOT EXISTS (SELECT 1 FROM ${outbox} JOIN batch USING(id))
        ON CONFLICT(id) DO NOTHING RETURNING id
      ) ${route};
      COMMIT;`);
  }

  async latestFullReportDelivery(
    recipient: string,
    since: string,
    until: string
  ): Promise<string | null> {
    const output = await this.execute(`SELECT delivered FROM ${this.namespace}.monitor_outbox
      WHERE recipient=${text(recipient)} AND delivered IS NOT NULL
      AND delivered::timestamptz BETWEEN ${text(since)}::timestamptz AND ${text(until)}::timestamptz
      AND (payload::jsonb->'fullCoverage' = 'true'::jsonb OR (
        NOT (payload::jsonb ? 'fullCoverage')
        AND strpos(payload::jsonb->>'html','<h2>Complete reporting-period coverage</h2>') > 0
        AND strpos(payload::jsonb->>'html','<h2>Retained diagnostics') > 0
      ))
      ORDER BY delivered::timestamptz DESC LIMIT 1;`);
    return output.trim() || null;
  }

  async archiveDelivered(
    before: string,
    archive: (id: string, payload: string) => string,
    limit = -1
  ): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < -1) throw new Error('Invalid archive limit');
    const table = `${this.namespace}.monitor_outbox`;
    const output = await this.execute(`SELECT COALESCE(json_agg(json_build_object(
      'id',id,'payload',payload
    ) ORDER BY delivered,id),'[]'::json) FROM (
      SELECT id,payload,delivered FROM ${table} WHERE delivered < ${text(before)}
      AND payload NOT LIKE '{"archive":%' ORDER BY delivered,id
      LIMIT ${limit === -1 ? 'ALL' : limit}
    ) AS eligible;`);
    const rows = JSON.parse(output) as MailRecord[];
    let replaced = 0;
    for (const { id, payload } of rows) {
      const pointer = journalJson({ archive: archive(id, payload) });
      const updated = await this.execute(`WITH archived AS (
        UPDATE ${table} SET payload=${pointer}
        WHERE id=${text(id)} AND delivered IS NOT NULL AND payload NOT LIKE '{"archive":%'
        RETURNING id
      ) SELECT count(*) FROM archived;`);
      if (updated.trim() === '1') replaced++;
    }
    return replaced;
  }

  async latestDailyDelivery(
    recipients?: string[]
  ): Promise<{ dailyDate: string; cutoff: string | null } | null> {
    const table = `${this.namespace}.monitor_outbox`;
    const delivered = 'delivered IS NOT NULL AND daily_date IS NOT NULL';
    const rows = recipients?.length
      ? `SELECT daily_date,
          CASE WHEN count(recipient) >= ${recipients.length}
            THEN min(cutoff) FILTER (WHERE recipient IS NOT NULL)
            ELSE max(cutoff) END AS cutoff
        FROM (
          SELECT daily_date,recipient,max(cutoff) AS cutoff FROM ${table}
          WHERE ${delivered} AND (recipient IN (${recipients.map(text).join(',')}) OR recipient IS NULL)
          GROUP BY daily_date,recipient
        ) AS per_recipient
        GROUP BY daily_date HAVING count(recipient) >= ${recipients.length}
          OR (count(recipient)=0 AND ${recipients.length}=1)`
      : `SELECT daily_date,cutoff FROM ${table} WHERE ${delivered}`;
    const output = await this.execute(`SELECT COALESCE((
      SELECT json_build_object('dailyDate',daily_date,'cutoff',cutoff)
      FROM (${rows}) AS daily ORDER BY daily_date DESC,cutoff DESC NULLS LAST LIMIT 1
    ), 'null'::json);`);
    return JSON.parse(output) as { dailyDate: string; cutoff: string | null } | null;
  }

  async queueHealth(now = new Date().toISOString()) {
    const output = await this.execute(`SELECT json_build_object(
      'pending',mail.pending,'quarantined',mail.quarantined,'oldestPendingAt',mail.oldest,
      'historyBacklog',history.backlog,'oldestHistoryAt',history.oldest
    ) FROM (
      SELECT count(*) FILTER(WHERE state <> 'quarantined') AS pending,
        count(*) FILTER(WHERE state = 'quarantined') AS quarantined,
        min(created) FILTER(WHERE state <> 'quarantined') AS oldest
      FROM ${this.namespace}.monitor_outbox WHERE delivered IS NULL
    ) AS mail CROSS JOIN (
      SELECT count(*) AS backlog,min(created) AS oldest FROM ${this.namespace}.monitor_spool
    ) AS history;`);
    const counts = JSON.parse(output) as {
      pending: number;
      quarantined: number;
      oldestPendingAt: string | null;
      historyBacklog: number;
      oldestHistoryAt: string | null;
    };
    const age = (value: string | null) => (value ? Date.parse(now) - Date.parse(value) : 0);
    return {
      ...counts,
      oldestPendingAgeMs: age(counts.oldestPendingAt),
      oldestHistoryAgeMs: age(counts.oldestHistoryAt)
    };
  }

  async claim(owner: string, now: string, leaseMs = 120_000): Promise<MailRecord | null> {
    if (!owner || !Number.isSafeInteger(leaseMs) || leaseMs <= 0)
      throw new Error('Invalid outbox lease');
    const table = `${this.namespace}.monitor_outbox`;
    const at = text(now);
    const lease = text(new Date(Date.parse(now) + leaseMs).toISOString());
    const output = await this.execute(`WITH due AS (
      SELECT id FROM ${table} WHERE delivered IS NULL AND state <> 'quarantined'
      AND (next_attempt IS NULL OR next_attempt <= ${at})
      AND (owner IS NULL OR lease_until <= ${at})
      ORDER BY created,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE ${table} AS mail SET owner=${text(owner)},lease_until=${lease},attempts=attempts+1
      FROM due WHERE mail.id=due.id RETURNING mail.id,mail.payload,mail.owner,mail.attempts
    ) SELECT COALESCE((SELECT row_to_json(claimed) FROM claimed),'null'::json);`);
    return JSON.parse(output) as MailRecord | null;
  }

  async renewClaim(id: string, owner: string, until: string): Promise<boolean> {
    const output = await this.execute(`WITH renewed AS (
      UPDATE ${this.namespace}.monitor_outbox SET lease_until=${text(until)}
      WHERE id=${text(id)} AND owner=${text(owner)} AND delivered IS NULL
        AND lease_until < ${text(until)} RETURNING id
    ) SELECT count(*) FROM renewed;`);
    return output.trim() === '1';
  }

  async completeClaim(
    id: string,
    owner: string,
    success: boolean,
    message: string,
    failureClass: string | null = null,
    retryAt: string | null = null,
    now = new Date().toISOString()
  ): Promise<void> {
    const at = text(now);
    const state = success ? 'delivered' : failureClass === 'payload' ? 'quarantined' : 'pending';
    const output = await this.execute(`WITH completed AS (
      UPDATE ${this.namespace}.monitor_outbox
      SET owner=NULL,lease_until=NULL,state=${text(state)},failure_class=${nullable(failureClass)},
        next_attempt=${nullable(retryAt)},delivered=${success ? at : 'NULL'}
      WHERE id=${text(id)} AND owner=${text(owner)} AND delivered IS NULL
        AND lease_until > ${at} RETURNING id
    ), logged AS (
      INSERT INTO ${this.namespace}.monitor_delivery(event,attempted,success,message)
      SELECT id,${at},${Number(success)},${text(message)} FROM completed RETURNING id
    ) SELECT count(*) FROM logged;`);
    if (output.trim() !== '1') throw new Error('Delivery claim ownership was lost');
  }
}

function nullable(value?: string | null): string {
  return value == null ? 'NULL' : text(value);
}

function mailValues({ id, payload }: ProjectedMail, now: string): string {
  const meta = payload as { dailyDate?: string; cutoff?: string; recipient?: string } | null;
  return `(${text(id)},${text(now)},${journalJson(payload)},${nullable(meta?.dailyDate)},
    ${nullable(meta?.cutoff)},${nullable(meta?.recipient)})`;
}
