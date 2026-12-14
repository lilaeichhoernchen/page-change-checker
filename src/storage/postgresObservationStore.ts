import type { UrlScrapeResult } from '../core/types.js';
import { PostgresCheckLedger } from '../monitor/postgresCheckLedger.js';
import type { JournalSql } from '../monitor/postgresJournalSql.js';
import { journalNamespace, journalText as text } from '../monitor/postgresJournalSql.js';

import type { ScrapeObservationCommit } from './db.js';
import type { DescribeObservation, ObservationStore } from './observationStore.js';

function rowId(id: number): number {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid observation row ID');
  return id;
}

function statusValue(status: number | null): number | 'NULL' {
  if (status === null) return 'NULL';
  if (!Number.isInteger(status) || status < 100 || status > 599)
    throw new Error('Invalid observation HTTP status');
  return status;
}

/** One connection and transaction per committed observation. Protect the
 * baseline when a selector disappeared, moved to a different URL, or the
 * notification ledger rejected a write. */
export class PostgresObservationStore implements ObservationStore {
  private readonly namespace: string;
  private readonly ledger: PostgresCheckLedger;

  constructor(
    schema: string,
    private readonly execute: JournalSql,
    private readonly describe?: DescribeObservation
  ) {
    this.namespace = journalNamespace(schema);
    this.ledger = new PostgresCheckLedger(schema, execute);
  }

  async commit(observation: ScrapeObservationCommit, result?: UrlScrapeResult): Promise<void> {
    const url = rowId(observation.urlId);
    const updates = [this.updateStatus(url, observation.httpStatus)];
    for (const check of observation.loginChecks) {
      updates.push(
        requireRow(`UPDATE ${this.namespace}.login_checks SET
        last_seen_content=${check.content === null ? 'NULL' : text(check.content)},
        last_matched=${Number(check.matched)} WHERE id=${rowId(check.id)} AND url_id=${url}`)
      );
    }
    for (const target of observation.targets) {
      updates.push(
        requireRow(`UPDATE ${this.namespace}.watch_targets SET
        last_content=${text(target.content)} WHERE id=${rowId(target.id)} AND url_id=${url}`)
      );
    }
    const notification = result && this.describe?.(result);
    const statement = notification
      ? this.ledger.recordStatement(notification.check, notification.events)
      : '';
    await this.execute(`BEGIN;
      DO $$ BEGIN ${updates.join('\n')} END; $$;
      ${statement}
      COMMIT;`);
  }

  async updateUrlStatus(urlId: number, status: number | null): Promise<void> {
    await this.execute(`DO $$ BEGIN ${this.updateStatus(rowId(urlId), status)} END; $$;`);
  }

  async recordDiagnostic(result: UrlScrapeResult): Promise<void> {
    const notification = this.describe?.(result);
    if (notification) await this.ledger.record(notification.check, notification.events);
  }

  private updateStatus(urlId: number, status: number | null): string {
    return requireRow(`UPDATE ${this.namespace}.urls SET
      last_http_status=${statusValue(status)},last_checked_at=${text(new Date().toISOString())}
      WHERE id=${urlId}`);
  }
}

function requireRow(update: string): string {
  return `${update}; IF NOT FOUND THEN RAISE EXCEPTION 'Observation row did not match'; END IF;`;
}
