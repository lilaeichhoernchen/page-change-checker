import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';

import { postgresJournalClient } from '../../src/monitor/postgresJournalClient.js';
import { html, startServer } from '../helpers/scraperSecurityScenarios.js';

const execute = promisify(execFile);

it(
  'runs CLI seed, dry run and live observation on PostgreSQL without opening SQLite',
  { skip: !process.env.PCC_TEST_PSQL, timeout: 90000 },
  async () => {
    const schema = 'monitor_cli_e2e_' + randomUUID().replaceAll('-', '');
    const connection = {
      psqlPath: process.env.PCC_TEST_PSQL!,
      host: 'localhost',
      port: Number(process.env.PCC_TEST_PGPORT ?? '5432'),
      user: process.env.PCC_TEST_PGUSER ?? 'postgres',
      database: process.env.PCC_TEST_PGDATABASE ?? 'postgres'
    };
    const pg = postgresJournalClient(connection);
    const temporaryRoot = await realpath(tmpdir());
    const root = await realpath(await mkdtemp(join(temporaryRoot, 'pcc-postgres-cli-')));
    if (dirname(root) !== temporaryRoot || !basename(root).startsWith('pcc-postgres-cli-'))
      throw new Error('CLI test fixture was created outside its intended temporary directory');
    const sqlite = join(root, 'must-not-exist.sqlite');
    const configPath = join(root, 'config.json');
    const site = await startServer((_req, res) =>
      html(res, '<main class="watched">captured</main>')
    );
    try {
      await writeFile(
        configPath,
        JSON.stringify({
          databasePath: sqlite,
          databaseBackend: {
            ...connection,
            user: undefined,
            username: connection.user,
            type: 'postgres',
            schema
          },
          browser: { userDataDir: join(root, 'profiles'), headless: true },
          rateLimit: { minDelayMs: 0, maxDelayMs: 0 },
          network: { allowPrivateAddresses: true },
          urls: [
            { url: site.url, selectors: [{ cssPath: '.watched', initialLastContent: 'initial' }] }
          ]
        })
      );
      const run = (...args: string[]) =>
        execute(
          process.execPath,
          ['--import', 'tsx', 'src/cli/index.ts', '-c', configPath, ...args],
          { windowsHide: true, timeout: 30000 }
        );
      await run('seed');
      const readBaseline = () => pg(`SELECT last_content FROM ${schema}.watch_targets;`);
      expect((await readBaseline()).trim()).toBe('initial');
      await run('run', '--dry-run');
      expect((await readBaseline()).trim()).toBe('initial');
      await run('run');
      expect((await readBaseline()).trim()).toBe('captured');
      expect(existsSync(sqlite)).toBe(false);
    } finally {
      try {
        await pg(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`);
      } finally {
        await site.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  }
);
