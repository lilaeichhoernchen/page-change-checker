import { existsSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { openJournal } from '../../src/monitor/openJournal.js';

it('defaults to SQLite while a PostgreSQL failure never creates a SQLite fallback', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'journal-selection-'));
  const sqlite = join(directory, 'default.sqlite');
  try {
    const journal = openJournal(sqlite, undefined);
    try {
      expect(existsSync(sqlite)).toBe(true);
      expect(await journal.hasMail('example')).toBe(false);
    } finally {
      await journal.close();
    }

    const fallback = join(directory, 'must-not-exist.sqlite');
    const postgres = openJournal(fallback, {
      backend: 'postgres',
      schema: 'monitor_rehearsal_example',
      host: '127.0.0.1',
      port: 5432,
      database: 'example',
      username: 'example',
      psqlPath: join(directory, 'missing-psql'),
      connectTimeoutSeconds: 1
    });
    await expect(postgres.hasMail('example')).rejects.toThrow('PostgreSQL journal statement');
    expect(existsSync(fallback)).toBe(false);
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(sqlite + suffix, { force: true });
    rmdirSync(directory);
  }
});
