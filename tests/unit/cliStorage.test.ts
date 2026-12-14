import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { parseConfig } from '../../src/cli/config.js';
import type { UrlScrapeResult } from '../../src/core/types.js';
import { postgresJournalClient } from '../../src/monitor/postgresJournalClient.js';
import { cliStorageLockPath, openCliStorage } from '../../src/storage/cliStorage.js';

vi.mock('../../src/monitor/postgresJournalClient.js', () => ({ postgresJournalClient: vi.fn() }));

const url = 'https://example.test/fixture';
const fixtureUrl = { url, selectors: [{ cssPath: 'main' }] };
const postgres = {
  type: 'postgres',
  schema: 'monitor_cli_fixture',
  host: 'localhost',
  port: 5432,
  database: 'example',
  username: 'operator',
  psqlPath: 'psql'
};
const diagnostic: UrlScrapeResult = {
  url,
  httpStatus: 200,
  error: null,
  loginNeeded: true,
  loginChecks: [],
  targets: []
};

it('uses one PostgreSQL lock for equivalent loopback connections', () => {
  const config = (databaseBackend: object) => parseConfig({ urls: [fixtureUrl], databaseBackend });
  const lock = cliStorageLockPath(config(postgres));
  expect(cliStorageLockPath(config({ ...postgres, host: '::1', username: 'other' }))).toBe(lock);
  expect(cliStorageLockPath(config({ ...postgres, schema: 'monitor_cli_other' }))).not.toBe(lock);
  expect(cliStorageLockPath(config({ ...postgres, port: 5433 }))).not.toBe(lock);
});

it('seeds SQLite and does not record dry-run diagnostics in the delivery ledger', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cli-storage-fixture-'));
  const databasePath = join(directory, 'fixture.sqlite');
  const config = parseConfig({ databasePath, urls: [fixtureUrl], notifications: {} });
  try {
    expect(cliStorageLockPath(config)).toBe(databasePath);
    const dryRun = openCliStorage(config, true);
    try {
      expect(dryRun.delivery).toBeNull();
      expect(await dryRun.resolve(true)).toHaveLength(1);
      await dryRun.observations.recordDiagnostic(diagnostic);
    } finally {
      dryRun.close();
    }
    const live = openCliStorage(config);
    try {
      expect(await live.delivery?.unprojectedEvents('cli')).toEqual([]);
      await live.seed();
      await live.observations.recordDiagnostic(diagnostic);
      expect(await live.resolve(false)).toHaveLength(1);
    } finally {
      live.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('selects PostgreSQL exclusively and refuses to seed it in read-only mode', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'cli-postgres-fixture-'));
  const databasePath = join(directory, 'must-not-exist.sqlite');
  const config = parseConfig({
    databasePath,
    urls: [fixtureUrl],
    databaseBackend: postgres,
    notifications: {}
  });
  const query = vi.fn<(sql: string) => Promise<string>>().mockResolvedValue('[]');
  vi.mocked(postgresJournalClient).mockReturnValue(query);
  try {
    const dryRun = openCliStorage(config, true);
    expect(dryRun.delivery).toBeNull();
    await expect(dryRun.seed()).rejects.toThrow('read-only');
    expect(query).not.toHaveBeenCalled();
    expect(await dryRun.resolve(true)).toHaveLength(1);
    dryRun.close();
    expect(postgresJournalClient).toHaveBeenLastCalledWith(
      expect.objectContaining({ host: 'localhost', user: 'operator' }),
      true
    );

    const live = openCliStorage(config);
    expect(live.delivery).not.toBeNull();
    await live.seed();
    await live.observations.recordDiagnostic(diagnostic);
    expect(await live.delivery?.unprojectedEvents('cli')).toEqual([]);
    expect(await live.resolve(true)).toHaveLength(1);
    live.close();
    expect(postgresJournalClient).toHaveBeenLastCalledWith(expect.anything(), false);
    expect(existsSync(databasePath)).toBe(false);
    expect(
      query.mock.calls.some(([sql]) =>
        sql.includes('INSERT INTO "monitor_cli_fixture".monitor_checks')
      )
    ).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
