import type { MailRecord } from './journal.js';

type Awaitable<T> = T | Promise<T>;

/** Storage contract for the history spool. Implementations acknowledge only
 * after the destination transaction commits; retries must be idempotent. */
export interface HistoryQueue {
  backlog(limit?: number): Awaitable<MailRecord[]>;
  storageAttempt(id: string, outcome: string, detail?: string): Awaitable<void>;
  acknowledgeStorage(id: string): Awaitable<void>;
}
