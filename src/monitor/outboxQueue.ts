import type { MailRecord } from './journal.js';

type Awaitable<T> = T | Promise<T>;

export interface OutboxQueue {
  claim(owner: string, now: string, leaseMs?: number): Awaitable<MailRecord | null>;
  renewClaim(id: string, owner: string, until: string): Awaitable<boolean>;
  completeClaim(
    id: string,
    owner: string,
    success: boolean,
    message: string,
    failureClass?: string | null,
    retryAt?: string | null,
    now?: string
  ): Awaitable<void>;
}
