import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Database from 'better-sqlite3';

import { acquireFileLock } from '../core/fileLock.js';
import { monitorSettingsSchema } from '../monitor/config.js';
import { atomicWrite } from '../monitor/journal.js';
import { openJournal } from '../monitor/openJournal.js';

const execute = promisify(execFile);

/** Call only with all scheduled writers and the watchdog paused. Keep the
 * source database unchanged; activate only after a read-only PostgreSQL test. */
async function cutover(root: string) {
  const lock = acquireFileLock(join(root, 'monitor'));
  try {
    const settingsFile = join(root, 'settings.json');
    const original = readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/u, '');
    const settings = monitorSettingsSchema.parse(JSON.parse(original));
    if (settings.journal?.backend === 'postgres') throw new Error('Already using PostgreSQL');
    const native = settings.metricHistory;
    if (!native?.enabled) throw new Error('No existing native PostgreSQL connection configured');
    const suffix = Date.now().toString(36);
    const schema = `monitor_cutover_${suffix}`;
    const configuration = monitorSettingsSchema.parse({
      ...settings,
      journal: {
        backend: 'postgres',
        schema,
        host: native.host,
        port: native.port,
        database: native.database,
        username: native.username,
        psqlPath: native.psqlPath,
        connectTimeoutSeconds: native.connectTimeoutSeconds
      }
    });
    const backups = join(root, 'backups');
    mkdirSync(backups, { recursive: true, mode: 0o700 });
    const copy = join(backups, `journal-cutover-${suffix}.sqlite`);
    if (existsSync(copy)) throw new Error('Cutover backup path already exists');
    const sqlite = join(root, 'operations.sqlite');
    const source = new Database(sqlite, { readonly: true, fileMustExist: true });
    try {
      await source.backup(copy);
    } finally {
      source.close();
    }
    const snapshot = new Database(copy, { readonly: true, fileMustExist: true });
    try {
      if (snapshot.pragma('quick_check', { simple: true }) !== 'ok')
        throw new Error('Cutover backup did not pass SQLite integrity check');
    } finally {
      snapshot.close();
    }
    console.log('Cutover backup passed SQLite integrity check.');
    try {
      const { stdout } = await execute(
        process.execPath,
        [
          join(dirname(fileURLToPath(import.meta.url)), 'postgresJournalMigration.js'),
          copy,
          native.psqlPath,
          native.database,
          native.username,
          String(native.port),
          '--commit-schema',
          schema
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 660000,
          env: { ...process.env, PCC_JOURNAL_IMPORT_HOST: native.host }
        }
      );
      console.log(stdout.trim());
    } catch {
      throw new Error('Candidate journal import failed; live settings unchanged');
    }
    console.log('Checking candidate journal with read-only runtime queries.');
    try {
      await validateCandidate(
        sqlite,
        configuration.journal,
        settings.targets.map((target) => target.id)
      );
    } catch {
      throw new Error(
        'Candidate journal queries failed; live settings unchanged. Candidate schema retained for diagnosis.'
      );
    }
    atomicWrite(join(backups, `settings-before-cutover-${suffix}.json`), original);
    if (readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/u, '') !== original)
      throw new Error('Monitor settings were edited during cutover; not overwriting them');
    // Retain original local configuration keys and defaults; only add journal.
    const next = Object.assign(JSON.parse(original) as object, { journal: configuration.journal });
    atomicWrite(settingsFile, JSON.stringify(next, null, 2) + '\n');
    console.log('Live journal setting switched to PostgreSQL.');
  } finally {
    lock.release();
  }
}

async function validateCandidate(
  sqlite: string,
  configuration: Parameters<typeof openJournal>[1],
  targets: string[]
) {
  const candidate = openJournal(sqlite, configuration, true);
  const until = new Date().toISOString();
  const since = new Date(Date.parse(until) - 48 * 3600000).toISOString();
  try {
    await candidate.metrics(since, until);
    await candidate.reportChecks(since, until);
    await candidate.unprojectedEvents();
    await candidate.events('1970-01-01', until);
    await candidate.latestDailyDelivery();
    await candidate.backlog(2);
    for (const id of targets) await candidate.latestBaselines(id);
  } finally {
    await candidate.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!process.argv[2] || process.argv[3])
    throw new Error('Usage: postgresJournalCutover <local monitor root>');
  await cutover(resolve(process.argv[2]));
}
