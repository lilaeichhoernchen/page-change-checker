import type { UrlScrapeResult } from '../core/types.js';
import type { CheckRecord, ContentEvent } from '../monitor/journal.js';

import type { ScrapeObservationCommit, SqliteDatabase } from './db.js';
import { commitScrapeObservation, updateUrlStatus } from './db.js';

type Awaitable<T> = T | Promise<T>;

export type ObservationNotification = { check: CheckRecord; events: ContentEvent[] };
export type DescribeObservation = (result: UrlScrapeResult) => ObservationNotification;

/** Do not advance selector baselines unless the notification record, if any,
 * can be stored in the same transaction. */
export interface ObservationStore {
  commit(observation: ScrapeObservationCommit, result?: UrlScrapeResult): Awaitable<void>;
  updateUrlStatus(urlId: number, status: number | null): Awaitable<void>;
  recordDiagnostic(result: UrlScrapeResult): Awaitable<void>;
}

export function sqliteObservationStore(
  db: SqliteDatabase,
  record?: (result: UrlScrapeResult) => void
): ObservationStore {
  return {
    commit: (observation, result) =>
      commitScrapeObservation(db, observation, result && record ? () => record(result) : undefined),
    updateUrlStatus: (id, status) => updateUrlStatus(db, id, status),
    recordDiagnostic: (result) => record?.(result)
  };
}
