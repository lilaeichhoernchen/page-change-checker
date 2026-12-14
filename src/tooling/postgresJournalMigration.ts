import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';

const tables = [
  'monitor_checks',
  'monitor_outbox',
  'monitor_delivery',
  'monitor_spool',
  'monitor_events',
  'monitor_routes',
  'monitor_baselines',
  'monitor_storage',
  'monitor_targets'
] as const;

const journalIndexes = [
  ['checks_target_time', 'monitor_checks', '"target", "ended" DESC', ''],
  ['baselines_latest', 'monitor_baselines', '"target", "rule_id", "id" DESC', ''],
  [
    'outbox_due',
    'monitor_outbox',
    '"state", "next_attempt", "created"',
    ' WHERE "delivered" IS NULL'
  ],
  ['outbox_recipient_delivery', 'monitor_outbox', '"recipient", "delivered" DESC', ''],
  ['delivery_event_time', 'monitor_delivery', '"event", "attempted" DESC', ''],
  ['events_target_time', 'monitor_events', '"target", "at" DESC', ''],
  ['storage_outcome_time', 'monitor_storage', '"outcome", "at" DESC', '']
] as const;

type Column = { name: string; type: string; notnull: number; pk: number };
const identifier = (value: string) => '"' + value.replaceAll('"', '""') + '"';
const appendOnlyTables = [
  'monitor_checks',
  'monitor_delivery',
  'monitor_events',
  'monitor_baselines',
  'monitor_storage'
] as const;
const generatedIdTables = new Set<string>([
  'monitor_checks',
  'monitor_delivery',
  'monitor_baselines',
  'monitor_storage'
]);

const criticalRows = [
  {
    table: 'monitor_outbox',
    fields: [
      'id',
      'created',
      'payload',
      'state',
      'owner',
      'lease_until',
      'next_attempt',
      'attempts',
      'failure_class',
      'daily_date',
      'recipient',
      'cutoff'
    ],
    where: 'delivered IS NULL'
  },
  {
    table: 'monitor_baselines',
    fields: ['id', 'target', 'rule_id', 'version', 'definition', 'observation', 'at', 'evidence'],
    where: 'id IN (SELECT max(id) FROM monitor_baselines GROUP BY target,rule_id)'
  }
] as const;

/** Verify operationally critical rows without putting their contents in SQL
 * diagnostics or loading the complete journal into memory. */
function* verifyCriticalRows(db: Database.Database, namespace: string) {
  for (const { table, fields, where } of criticalRows) {
    const qualified = `${namespace}.${identifier(table)}`;
    const rows = db
      .prepare(`SELECT ${fields.join(',')} FROM ${table} WHERE ${where}`)
      .safeIntegers()
      .iterate() as Iterable<Record<string, string | bigint | null>>;
    let count = 0;
    for (const row of rows) {
      count++;
      const predicate = fields.map((field) => {
        const value = row[field];
        const name = identifier(field);
        if (value === null) return `${name} IS NULL`;
        if (typeof value === 'bigint') return `${name}=${value}`;
        if (typeof value !== 'string') throw new Error('Unsupported verification value');
        const digest = createHash('sha256').update(value, 'utf8').digest('hex');
        return `sha256(convert_to(${name},'UTF8'))=decode('${digest}','hex')`;
      });
      // Use the primary key for lookup, even for text IDs, rather than
      // scanning and hashing the entire destination table per source row.
      if (typeof row.id === 'string')
        predicate.unshift(
          `"id"=convert_from(decode('${Buffer.from(row.id).toString('hex')}','hex'),'UTF8')`
        );
      yield `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM ${qualified} WHERE ${predicate.join(' AND ')})
        THEN RAISE EXCEPTION 'Critical row verification failed'; END IF; END $$;\n`;
    }
    const destinationWhere = where.replace('FROM monitor_baselines', `FROM ${qualified}`);
    yield `DO $$ BEGIN IF (SELECT count(*) FROM ${qualified} WHERE ${destinationWhere}) <> ${count}
      THEN RAISE EXCEPTION 'Critical row count verification failed'; END IF; END $$;\n`;
  }
}

function copyField(value: unknown): string {
  if (value === null) return '\\N';
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'string' || value.includes('\0'))
    throw new Error('Unsupported source value');
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\t', '\\t')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n');
}

/** Import one consistent snapshot into a new namespace; rollback by default. */
export function planJournalImport(db: Database.Database, schema: string, commit = false) {
  const allowed = commit
    ? /^monitor_cutover_[a-z0-9_]{1,35}$/u
    : /^monitor_rehearsal_[a-z0-9_]{1,35}$/u;
  if (!allowed.test(schema)) throw new Error('Expected a fresh journal import namespace');
  const namespace = identifier(schema);
  const counts: Record<string, number> = {};
  function* statements() {
    db.exec('BEGIN');
    try {
      yield 'BEGIN;\n';
      yield `CREATE SCHEMA ${namespace};\n`;
      for (const table of tables) {
        const columns = db.pragma(`table_info(${table})`) as Column[];
        if (!columns.length) throw new Error(`Missing source table: ${table}`);
        const qualified = `${namespace}.${identifier(table)}`;
        const keys = columns.filter((column) => column.pk).sort((a, b) => a.pk - b.pk);
        const definitions = columns.map((column) => {
          const type = column.type.toUpperCase();
          if (type !== 'INTEGER' && type !== 'TEXT')
            throw new Error('Unexpected source column type');
          const identity =
            column.name === 'id' && generatedIdTables.has(table)
              ? ' GENERATED BY DEFAULT AS IDENTITY'
              : '';
          const defaultValue =
            table === 'monitor_outbox'
              ? ((
                  { state: " DEFAULT 'pending'", attempts: ' DEFAULT 0' } as Record<string, string>
                )[column.name] ?? '')
              : '';
          return `${identifier(column.name)} ${type === 'INTEGER' ? 'BIGINT' : 'TEXT'}${identity}${column.notnull ? ' NOT NULL' : ''}${defaultValue}`;
        });
        if (!keys.length) throw new Error(`Missing source primary key: ${table}`);
        definitions.push(
          `PRIMARY KEY (${keys.map((column) => identifier(column.name)).join(', ')})`
        );
        yield `CREATE TABLE ${qualified} (${definitions.join(', ')});\n`;
        const rows = db
          .prepare(`SELECT * FROM ${identifier(table)}`)
          .safeIntegers()
          .iterate() as Iterable<Record<string, unknown>>;
        yield `COPY ${qualified} (${columns.map((column) => identifier(column.name)).join(', ')}) FROM STDIN;\n`;
        let count = 0;
        for (const row of rows) {
          count++;
          yield columns.map((column) => copyField(row[column.name])).join('\t') + '\n';
        }
        yield '\\.\n';
        counts[table] = count;
        yield `DO $$ BEGIN IF (SELECT count(*) FROM ${qualified}) <> ${count} THEN RAISE EXCEPTION 'Row count mismatch'; END IF; END $$;\n`;
        if (generatedIdTables.has(table))
          yield `SELECT setval(pg_get_serial_sequence('${qualified}', 'id'), GREATEST(COALESCE(max(id), 0), 1), COALESCE(max(id) >= 1, false)) FROM ${qualified};\n`;
      }
      for (const [name, table, columns, predicate] of journalIndexes)
        yield `CREATE INDEX ${identifier(name)} ON ${namespace}.${identifier(table)} (${columns})${predicate};\n`;
      yield* verifyCriticalRows(db, namespace);
      yield `CREATE FUNCTION ${namespace}.reject_ledger_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'ledger is append-only'; END; $$;\n`;
      for (const table of appendOnlyTables)
        yield `CREATE TRIGGER reject_ledger_mutation BEFORE UPDATE OR DELETE OR TRUNCATE ON ${namespace}.${identifier(table)} FOR EACH STATEMENT EXECUTE FUNCTION ${namespace}.reject_ledger_mutation();\n`;
      yield commit ? 'COMMIT;\n' : 'ROLLBACK;\n';
    } finally {
      db.exec('ROLLBACK');
    }
  }
  return { counts, statements };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [source, executable, database, user, port = '5432', option, destination, ...extra] =
    process.argv.slice(2);
  const host = process.env.PCC_JOURNAL_IMPORT_HOST ?? 'localhost';
  if (
    !source ||
    !executable ||
    !database ||
    !user ||
    !/^\d{1,5}$/u.test(port) ||
    Number(port) < 1 ||
    Number(port) > 65535 ||
    !['localhost', '127.0.0.1', '::1'].includes(host) ||
    extra.length ||
    (option && (option !== '--commit-schema' || !destination))
  )
    throw new Error(
      'Usage: postgresJournalMigration <source.sqlite> <psql> <database> <user> [port] [--commit-schema monitor_cutover_<name>]'
    );
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    const plan = planJournalImport(
      db,
      destination ?? `monitor_rehearsal_${process.pid}`,
      Boolean(destination)
    );
    try {
      const child = spawn(
        executable,
        [
          '-X',
          '-w',
          '-h',
          host,
          '-p',
          port,
          '-d',
          database,
          '-U',
          user,
          '-v',
          'ON_ERROR_STOP=1',
          '-q',
          '-f',
          '-'
        ],
        {
          stdio: ['pipe', 'ignore', 'ignore'],
          env: { ...process.env, PGCLIENTENCODING: 'UTF8' },
          timeout: 600000,
          windowsHide: true
        }
      );
      const exited = new Promise<number | null>((resolveExit, rejectExit) => {
        child.once('close', resolveExit);
        child.once('error', rejectExit);
      });
      try {
        const [, code] = await Promise.all([pipeline(plan.statements(), child.stdin), exited]);
        if (code !== 0) throw new Error('PostgreSQL process did not complete');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited.catch(() => undefined);
      }
    } catch {
      throw new Error(
        'PostgreSQL journal import failed; database output withheld to protect private data'
      );
    }
    console.log(
      JSON.stringify({ result: destination ? 'committed' : 'rolled back', counts: plan.counts })
    );
  } finally {
    db.close();
  }
}
