import { expect, it } from 'vitest';

import { parseConfig } from '../../src/cli/config.js';
import { postgresJournalClient } from '../../src/monitor/postgresJournalClient.js';
import { openDatabase, resolveUrls, seedFromConfig } from '../../src/storage/db.js';
import { setupPostgresCliSchema } from '../../src/storage/postgresCliSchema.js';
import { seedPostgresCli } from '../../src/storage/postgresCliSeed.js';
import { resolvePostgresUrls } from '../../src/storage/postgresConfiguredUrls.js';

it(
  'initializes and reseeds a PostgreSQL CLI schema without overwriting observed baselines',
  { skip: !process.env.PCC_TEST_PSQL, timeout: 30000 },
  async () => {
    const schema = `monitor_cli_seed_${process.pid}`;
    const url = 'https://example.test/';
    const obsolete = 'https://removed.test/';
    const first = parseConfig({
      urls: [
        {
          url,
          tags: ['old'],
          selectors: [{ cssPath: '.headline', initialLastContent: 'initial' }],
          loginChecks: [{ cssPath: '.keep' }, { cssPath: '.remove' }]
        },
        { url: obsolete, selectors: [{ cssPath: '.headline' }] }
      ]
    });
    const second = parseConfig({
      urls: [
        {
          url,
          tags: ['current'],
          selectors: [
            { cssPath: '.headline', name: 'Updated label', initialLastContent: 'must not replace' },
            { cssPath: '.new', initialLastContent: 'new baseline' }
          ],
          loginChecks: [{ cssPath: '.keep', description: 'Updated login' }]
        }
      ]
    });
    const sqlite = openDatabase(':memory:');
    let expected;
    try {
      seedFromConfig(sqlite, first);
      sqlite.prepare("UPDATE watch_targets SET last_content='observed text' WHERE url_id=1").run();
      sqlite
        .prepare(
          "UPDATE login_checks SET last_seen_content='signed in',last_matched=1 WHERE css_path='.keep'"
        )
        .run();
      seedFromConfig(sqlite, second);
      expected = resolveUrls(sqlite, second);
    } finally {
      sqlite.close();
    }

    const script = ['BEGIN;'];
    const appendTransaction = (sql: string) => {
      const body = /^BEGIN;\n([\s\S]*)\n\s*COMMIT;$/u.exec(sql)?.[1];
      if (!body) throw new Error('Expected transaction');
      script.push(body);
      return Promise.resolve('');
    };
    await setupPostgresCliSchema(schema, appendTransaction);
    await setupPostgresCliSchema(schema, appendTransaction);
    await expect(
      setupPostgresCliSchema('monitor_cutover_existing', appendTransaction)
    ).rejects.toThrow('monitor_cli');
    await seedPostgresCli(schema, appendTransaction, first);
    script.push(`UPDATE ${schema}.watch_targets SET last_content='observed text' WHERE url_id=1;
      UPDATE ${schema}.login_checks SET last_seen_content='signed in',last_matched=1 WHERE css_path='.keep';`);
    await seedPostgresCli(schema, appendTransaction, second);
    await resolvePostgresUrls(
      schema,
      (sql) => {
        script.push(sql);
        return Promise.resolve('[]');
      },
      second,
      { includeUnseeded: true }
    );
    script.push(`SELECT 'disabled:' || count(*) FROM ${schema}.urls WHERE enabled=0;
      SELECT 'logins:' || count(*) FROM ${schema}.login_checks;
      ROLLBACK;
      SELECT 'schemas:'||count(*) FROM pg_namespace WHERE nspname='${schema}';`);
    const pg = postgresJournalClient({
      psqlPath: process.env.PCC_TEST_PSQL!,
      host: 'localhost',
      port: Number(process.env.PCC_TEST_PGPORT ?? '5432'),
      user: process.env.PCC_TEST_PGUSER ?? 'postgres',
      database: process.env.PCC_TEST_PGDATABASE ?? 'postgres'
    });
    const output = await pg(script.join('\n'));
    const stored = output.split(/\r?\n/u).find((line) => line.startsWith('['));
    const resolved = await resolvePostgresUrls(
      schema,
      () => Promise.resolve(stored ?? '[]'),
      second
    );
    // Both stores preserve prior IDs. Sequence allocation for new rows may
    // differ after conflict handling, so compare those separately.
    expect(resolved[0].targets[0]).toEqual(expected[0].targets[0]);
    expect(resolved[0].targets[1]).toMatchObject({ cssPath: '.new', lastContent: 'new baseline' });
    expect(resolved[0].loginChecks).toEqual(expected[0].loginChecks);
    expect(resolved[0].tags).toEqual(['current']);
    expect(output).toContain('disabled:1');
    expect(output).toContain('logins:1');
    expect(output).toContain('schemas:0');
  }
);
