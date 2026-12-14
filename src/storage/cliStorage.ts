import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AppConfig, LoadedUrl } from '../core/types.js';
import { MonitorJournal } from '../monitor/journal.js';
import { PostgresCheckLedger } from '../monitor/postgresCheckLedger.js';
import { postgresJournalClient } from '../monitor/postgresJournalClient.js';
import { PostgresOutbox } from '../monitor/postgresOutbox.js';
import type { CliDeliveryJournal } from '../notifications/durable.js';
import { describeCliObservation, recordCliObservation } from '../notifications/durable.js';

import { openDatabase, resolveUrls, seedFromConfig } from './db.js';
import type { ObservationStore } from './observationStore.js';
import { sqliteObservationStore } from './observationStore.js';
import { setupPostgresCliSchema } from './postgresCliSchema.js';
import { seedPostgresCli } from './postgresCliSeed.js';
import { resolvePostgresUrls } from './postgresConfiguredUrls.js';
import { PostgresObservationStore } from './postgresObservationStore.js';

export function cliStorageLockPath(config: AppConfig): string {
  const backend = config.databaseBackend;
  if (backend?.type !== 'postgres') return config.databasePath;
  // The host is loopback-only. Use one lock for all loopback spellings and
  // users connecting to the same database/schema on this workstation.
  const key = createHash('sha256')
    .update(JSON.stringify([backend.port, backend.database, backend.schema]))
    .digest('hex');
  return join(tmpdir(), 'page-change-checker', 'postgres-' + key);
}

export interface CliStorage {
  observations: ObservationStore;
  delivery: CliDeliveryJournal | null;
  seed(): void | Promise<void>;
  resolve(includeUnseeded: boolean): LoadedUrl[] | Promise<LoadedUrl[]>;
  close(): void;
}

export function openCliStorage(config: AppConfig, readOnly = false): CliStorage {
  const backend = config.databaseBackend;
  if (backend?.type !== 'postgres') {
    const db = openDatabase(config.databasePath);
    try {
      const notifications = readOnly ? undefined : config.notifications;
      const journal = notifications ? new MonitorJournal(db) : null;
      return {
        observations: sqliteObservationStore(
          db,
          journal && notifications
            ? (result) => recordCliObservation(journal, result, notifications)
            : undefined
        ),
        delivery: journal,
        seed: () => seedFromConfig(db, config),
        resolve: (includeUnseeded) => resolveUrls(db, config, { includeUnseeded }),
        close: () => db.close()
      };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  const { schema, username, ...connection } = backend;
  const execute = postgresJournalClient({ ...connection, user: username }, readOnly);
  const ledger = new PostgresCheckLedger(schema, execute);
  const outbox = new PostgresOutbox(schema, execute);
  const notifications = readOnly ? undefined : config.notifications;
  return {
    observations: new PostgresObservationStore(
      schema,
      execute,
      notifications ? (result) => describeCliObservation(result, notifications) : undefined
    ),
    delivery: notifications
      ? {
          unprojectedEvents: (channel) => ledger.unprojectedEvents(channel),
          projectDestinations: (...args) => outbox.projectDestinations(...args),
          claim: (...args) => outbox.claim(...args),
          renewClaim: (...args) => outbox.renewClaim(...args),
          completeClaim: (...args) => outbox.completeClaim(...args)
        }
      : null,
    seed: async () => {
      if (readOnly) throw new Error('Cannot seed a read-only PostgreSQL connection');
      await setupPostgresCliSchema(schema, execute);
      await seedPostgresCli(schema, execute, config);
    },
    resolve: (includeUnseeded) => resolvePostgresUrls(schema, execute, config, { includeUnseeded }),
    close: () => undefined
  };
}
