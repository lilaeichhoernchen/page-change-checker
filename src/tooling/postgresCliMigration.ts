import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import Database from 'better-sqlite3';

import { parseConfig } from '../cli/config.js';
import { acquireFileLock } from '../core/fileLock.js';
import { monitorSettingsSchema } from '../monitor/config.js';
import { atomicWrite } from '../monitor/journal.js';
import { postgresJournalClient } from '../monitor/postgresJournalClient.js';
import type { JournalSql } from '../monitor/postgresJournalSql.js';
import { journalText as text } from '../monitor/postgresJournalSql.js';
import { cliStorageLockPath } from '../storage/cliStorage.js';
import { resolveUrls } from '../storage/db.js';
import { cliNamespace, setupPostgresCliSchema } from '../storage/postgresCliSchema.js';
import { resolvePostgresUrls } from '../storage/postgresConfiguredUrls.js';

const tables = {
  urls: ['id', 'url', 'enabled', 'last_http_status', 'last_checked_at', 'tags'],
  watch_targets: [
    'id',
    'url_id',
    'name',
    'css_path',
    'element_index',
    'compare_mode',
    'last_content',
    'enabled'
  ],
  login_checks: [
    'id',
    'url_id',
    'css_path',
    'element_index',
    'compare_mode',
    'expected_content',
    'description',
    'last_seen_content',
    'last_matched'
  ]
} as const;

/** Import the legacy selector store into a fresh namespace in one transaction.
 * Fail closed for a newer SQLite store that has a notification ledger. */
export async function importLegacyCli(
  db: Database.Database,
  schema: string,
  execute: JournalSql
): Promise<Record<string, number>> {
  const ns = cliNamespace(schema);
  const hasLedger = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'monitor_*'")
    .get();
  if (hasLedger) throw new Error('Legacy CLI import cannot migrate a notification ledger');
  let setup = '';
  await setupPostgresCliSchema(schema, (statement) => {
    const prefix = 'BEGIN;\n',
      suffix = 'COMMIT;';
    setup =
      statement.startsWith(prefix) && statement.endsWith(suffix)
        ? statement.slice(prefix.length, -suffix.length).trimEnd()
        : '';
    if (!setup) throw new Error('Expected transactional CLI schema setup');
    return Promise.resolve('');
  });
  const counts: Record<string, number> = {};
  const imports = [
    `BEGIN;
      SELECT pg_advisory_xact_lock(hashtext(${text(ns)}), 77132);
      DO $$ BEGIN IF to_regnamespace(${text(schema)}) IS NOT NULL
      THEN RAISE EXCEPTION 'CLI destination already exists'; END IF; END; $$;`,
    setup
  ];
  const statements = db.transaction(() => {
    for (const [table, fields] of Object.entries(tables)) {
      const actual = db.pragma(`table_info(${table})`) as { name: string }[];
      if (
        actual.length !== fields.length ||
        fields.some((field) => !actual.some((col) => col.name === field))
      )
        throw new Error('Unexpected legacy CLI table structure');
      const rows = db
        .prepare(`SELECT ${fields.join(',')} FROM ${table} ORDER BY id`)
        .safeIntegers()
        .all() as Record<string, unknown>[];
      counts[table] = rows.length;
      const qualified = `${ns}.${table}`;
      for (const row of rows)
        imports.push(`INSERT INTO ${qualified}(${fields.join(',')}) VALUES
          (${fields.map((field) => legacyValue(row[field])).join(',')});`);
      imports.push(`DO $$ BEGIN IF (SELECT count(*) FROM ${qualified}) <> ${rows.length}
        THEN RAISE EXCEPTION 'CLI table count does not match'; END IF; END; $$;
        SELECT setval(pg_get_serial_sequence('${qualified}','id'),GREATEST(COALESCE(max(id),0),1),
          COALESCE(max(id)>=1,false)) FROM ${qualified};`);
    }
    return imports.join('\n') + '\nCOMMIT;';
  })();
  await execute(statements);
  return counts;
}

function legacyValue(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return text(value);
  if (typeof value === 'bigint') return value.toString();
  throw new Error('Unexpected legacy CLI column value');
}

async function switchCli(
  configFile: string,
  monitorSettingsFile: string,
  schema: string,
  disableInteractive: boolean
) {
  cliNamespace(schema);
  const original = readFileSync(configFile, 'utf8');
  const raw = JSON.parse(original) as { login?: { interactive?: boolean } };
  const input = disableInteractive ? { ...raw, login: { ...raw.login, interactive: false } } : raw;
  const config = parseConfig(input);
  if (config.databaseBackend?.type === 'postgres') throw new Error('CLI already uses PostgreSQL');
  const monitor = monitorSettingsSchema.parse(
    JSON.parse(readFileSync(monitorSettingsFile, 'utf8').replace(/^\uFEFF/u, ''))
  );
  if (monitor.journal?.backend !== 'postgres')
    throw new Error('Native monitor connection is unavailable');
  const { host, port, database, username, psqlPath, connectTimeoutSeconds } = monitor.journal;
  const connection = { host, port, database, username, psqlPath, connectTimeoutSeconds };
  const next = {
    ...input,
    databaseBackend: { ...connection, type: 'postgres', schema }
  };
  const selected = parseConfig({ ...config, databaseBackend: next.databaseBackend });
  const pgConnection = { host, port, database, user: username, psqlPath, connectTimeoutSeconds };
  const sqliteLock = acquireFileLock(cliStorageLockPath(config));
  try {
    const postgresLock = acquireFileLock(cliStorageLockPath(selected));
    try {
      const backupDir = join(dirname(configFile), 'data', 'cli-migration-backups');
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const backup = join(backupDir, `settings-before-postgres-${Date.now().toString(36)}.json`);
      if (existsSync(backup)) throw new Error('CLI settings backup already exists');
      const db = new Database(config.databasePath, { readonly: true, fileMustExist: true });
      try {
        const source = resolveUrls(db, config, { includeUnseeded: true });
        const execute = postgresJournalClient(pgConnection);
        const counts = await importLegacyCli(db, schema, execute);
        const destination = await resolvePostgresUrls(
          schema,
          postgresJournalClient(pgConnection, true),
          selected,
          { includeUnseeded: true }
        );
        if (!isDeepStrictEqual(source, destination))
          throw new Error('Imported CLI baselines did not match; settings unchanged');
        if (readFileSync(configFile, 'utf8') !== original)
          throw new Error('CLI configuration changed during migration; settings unchanged');
        atomicWrite(backup, original);
        atomicWrite(configFile, JSON.stringify(next, null, 2) + '\n');
        console.log(JSON.stringify({ result: 'CLI switched to PostgreSQL', counts }));
      } finally {
        db.close();
      }
    } finally {
      postgresLock.release();
    }
  } finally {
    sqliteLock.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [config, monitor, schema, option, ...extra] = process.argv.slice(2);
  if (
    !config ||
    !monitor ||
    !schema ||
    extra.length ||
    (option && option !== '--disable-interactive-login')
  )
    throw new Error(
      'Usage: postgresCliMigration <local cli config> <local monitor settings> <new CLI schema> [--disable-interactive-login]'
    );
  await switchCli(resolve(config), resolve(monitor), schema, Boolean(option));
}
