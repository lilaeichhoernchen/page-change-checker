import type { MonitorSettings } from './config.js';
import { MonitorJournal } from './journal.js';
import type { AsyncCompatible } from './mailJournal.js';
import { mailFromPostgres } from './mailJournal.js';
import { postgresJournalClient } from './postgresJournalClient.js';
import { PostgresMonitorJournal } from './postgresMonitorJournal.js';

type JournalMethods =
  | 'close'
  | 'metrics'
  | 'latestDailyDelivery'
  | 'registerTargets'
  | 'latestBaselines'
  | 'unprojectedEvents'
  | 'archiveDelivered'
  | 'record'
  | 'spool'
  | 'storageAttempt'
  | 'addEvent'
  | 'reportChecks'
  | 'events'
  | 'queueHealth'
  | 'enqueue'
  | 'checks'
  | 'checkPage'
  | 'hasMail'
  | 'storageRecords'
  | 'latestFullReportDelivery'
  | 'projectDestinations'
  | 'claim'
  | 'renewClaim'
  | 'completeClaim'
  | 'backlog'
  | 'acknowledgeStorage';

export type RuntimeJournal = AsyncCompatible<Pick<MonitorJournal, JournalMethods>>;

export function openJournal(
  path: string,
  configuration: MonitorSettings['journal'],
  readOnly = false
): RuntimeJournal {
  if (configuration?.backend !== 'postgres') return new MonitorJournal(path, { readOnly });
  const { schema, username, ...connection } = configuration;
  const pg = new PostgresMonitorJournal(
    schema,
    postgresJournalClient({ ...connection, user: username }, readOnly)
  );
  const { checks, history, outbox } = pg;
  return {
    ...mailFromPostgres(pg),
    close: () => undefined,
    metrics: (since, until) => pg.metrics(since, until),
    registerTargets: (targets, now) => pg.registerTargets(targets, now),
    latestBaselines: (target) => checks.latestBaselines(target),
    record: (check, events, baselines) => checks.record(check, events, baselines),
    addEvent: (event) => checks.addEvent(event),
    checks: (since, until) => checks.checks(since, until),
    checkPage: (since, until, after, target) => checks.checkPage(since, until, after, target),
    reportChecks: (since, until) => checks.reportChecks(since, until),
    spool: (id, payload, now) => history.spool(id, payload, now),
    storageAttempt: (id, outcome, detail, now) => history.storageAttempt(id, outcome, detail, now),
    backlog: (limit) => history.backlog(limit),
    acknowledgeStorage: (id) => history.acknowledgeStorage(id),
    latestDailyDelivery: (recipients) => outbox.latestDailyDelivery(recipients),
    archiveDelivered: (before, archive, limit) => outbox.archiveDelivered(before, archive, limit),
    enqueue: (id, payload, now) => outbox.enqueue(id, payload, now),
    claim: (owner, now, lease) => outbox.claim(owner, now, lease),
    renewClaim: (id, owner, until) => outbox.renewClaim(id, owner, until),
    completeClaim: (...args) => outbox.completeClaim(...args)
  };
}
