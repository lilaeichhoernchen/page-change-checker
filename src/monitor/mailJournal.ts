import type { MonitorJournal } from './journal.js';
import type { JournalSql } from './postgresJournalSql.js';
import { PostgresMonitorJournal } from './postgresMonitorJournal.js';

export type AsyncCompatible<T> = {
  [K in keyof T]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => R | Promise<R>
    : never;
};

export type MailJournal = AsyncCompatible<
  Pick<
    MonitorJournal,
    | 'unprojectedEvents'
    | 'events'
    | 'hasMail'
    | 'queueHealth'
    | 'storageRecords'
    | 'latestFullReportDelivery'
    | 'projectDestinations'
  >
>;

/** All portions of the PostgreSQL report read and write the same namespace. */
export function postgresMailJournal(schema: string, execute: JournalSql): MailJournal {
  return mailFromPostgres(new PostgresMonitorJournal(schema, execute));
}

export function mailFromPostgres({ checks, history, outbox }: PostgresMonitorJournal): MailJournal {
  return {
    unprojectedEvents: (channel) => checks.unprojectedEvents(channel),
    events: (since, until) => checks.events(since, until),
    hasMail: (id) => outbox.hasMail(id),
    queueHealth: (now) => outbox.queueHealth(now),
    storageRecords: (since, until) => history.storageRecords(since, until),
    latestFullReportDelivery: (recipient, since, until) =>
      outbox.latestFullReportDelivery(recipient, since, until),
    projectDestinations: (messages, channel, now) =>
      outbox.projectDestinations(messages, channel, now)
  };
}
