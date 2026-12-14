import { expect, it } from 'vitest';

import { parseConfig } from '../../src/cli/config.js';
import type { UrlScrapeResult } from '../../src/core/types.js';
import { postgresJournalClient } from '../../src/monitor/postgresJournalClient.js';
import type { ObservationNotification } from '../../src/storage/observationStore.js';
import { resolvePostgresUrls } from '../../src/storage/postgresConfiguredUrls.js';
import { PostgresObservationStore } from '../../src/storage/postgresObservationStore.js';

it(
  'rolls back CLI selector writes when the PostgreSQL notification insert fails',
  { skip: !process.env.PCC_TEST_PSQL, timeout: 30000 },
  async () => {
    const schema = `monitor_cli_fixture_${process.pid}`;
    const observed: UrlScrapeResult = {
      url: 'https://example.test',
      tags: [],
      httpStatus: 200,
      error: null,
      loginNeeded: false,
      loginChecks: [],
      targets: [],
      dryRun: false
    };
    const at = '2026-01-01T10:00:00Z';
    const notify = (id: string): ObservationNotification => ({
      check: {
        runId: id,
        target: 'fixture',
        startedAt: at,
        endedAt: at,
        validated: true,
        status: 'changed',
        httpStatus: 200,
        retries: 0,
        authentication: 'not-required',
        baselineVersion: '1',
        evidenceId: id,
        storageResult: 'ok',
        rejectedCandidates: 0,
        payload: observed
      },
      events: [{ id, target: 'fixture', at, kind: 'content', payload: { count: 1 } }]
    });
    const script = [
      `BEGIN;
      CREATE SCHEMA ${schema};
      CREATE TABLE ${schema}.urls(id int PRIMARY KEY,last_http_status int,last_checked_at text,url text,enabled int,tags text);
      CREATE TABLE ${schema}.watch_targets(id int PRIMARY KEY,url_id int,last_content text,name text,css_path text,element_index int,compare_mode text,enabled int);
      CREATE TABLE ${schema}.login_checks(id int PRIMARY KEY,url_id int,last_seen_content text,last_matched int,css_path text,element_index int,compare_mode text,expected_content text,description text);
      CREATE TABLE ${schema}.monitor_checks(target text,started text,ended text,validated int,http_status int,record text);
      CREATE TABLE ${schema}.monitor_events(id text PRIMARY KEY CHECK(id <> 'rejected'),target text,at text,kind text,payload text);
      INSERT INTO ${schema}.urls VALUES (1,NULL,NULL,'https://example.test/',1,NULL),(2,NULL,NULL,'https://disabled.test/',0,NULL);
      INSERT INTO ${schema}.watch_targets VALUES (4,1,'original','original label','.headline',0,'innerText',1),(5,2,'other URL',NULL,'.headline',0,'innerText',0);
      INSERT INTO ${schema}.login_checks VALUES (7,1,NULL,NULL,'.signed-in',0,'innerText','signed in',NULL);`
    ];
    const scripts = (mode: 'good' | 'reject-event' | 'wrong-url', id: string) =>
      new PostgresObservationStore(
        schema,
        (sql) => {
          const inner = /^BEGIN;\n([\s\S]*)\n\s*COMMIT;$/u.exec(sql)?.[1];
          if (!inner) throw new Error('Expected observation transaction');
          if (mode === 'good') script.push(inner);
          else
            script.push(`DO $trap$ BEGIN EXECUTE $operation$${inner}$operation$;
          RAISE EXCEPTION 'expected failure' USING ERRCODE='22000';
          EXCEPTION WHEN ${mode === 'reject-event' ? 'check_violation' : 'raise_exception'} THEN NULL;
          END; $trap$;`);
          return Promise.resolve('');
        },
        () => notify(id)
      );
    const sample = {
      urlId: 1,
      httpStatus: 200,
      loginChecks: [{ id: 7, content: 'signed in', matched: true }],
      targets: [{ id: 4, content: 'committed text' }]
    };
    await scripts('good', 'accepted').commit(sample, observed);
    await scripts('reject-event', 'rejected').commit(
      { ...sample, httpStatus: 201, targets: [{ id: 4, content: 'must roll back' }] },
      observed
    );
    await scripts('wrong-url', 'not-recorded').commit(
      { ...sample, targets: [{ id: 5, content: 'not this URL' }] },
      observed
    );
    const config = parseConfig({
      urls: [
        {
          url: 'https://example.test/',
          tags: ['configured'],
          selectors: [{ cssPath: '.headline', name: 'configured label' }],
          loginChecks: [{ cssPath: '.signed-in', expectedContent: 'signed in' }]
        },
        { url: 'https://disabled.test/', enabled: false, selectors: [{ cssPath: '.headline' }] }
      ]
    });
    await resolvePostgresUrls(
      schema,
      (statement) => {
        script.push(statement);
        return Promise.resolve('[]');
      },
      config,
      { includeUnseeded: true }
    );
    script.push(`SELECT 'status:'||last_http_status FROM ${schema}.urls WHERE id=1;
      SELECT 'targets:'||string_agg(last_content,',' ORDER BY id) FROM ${schema}.watch_targets;
      SELECT 'login:'||last_seen_content||':'||last_matched FROM ${schema}.login_checks;
      SELECT 'checks:'||count(*) FROM ${schema}.monitor_checks;
      SELECT 'events:'||string_agg(id,',') FROM ${schema}.monitor_events;
      ROLLBACK;
      SELECT 'schemas:'||count(*) FROM pg_namespace WHERE nspname='${schema}';`);
    const output = await postgresJournalClient({
      psqlPath: process.env.PCC_TEST_PSQL!,
      host: 'localhost',
      port: Number(process.env.PCC_TEST_PGPORT ?? '5432'),
      user: process.env.PCC_TEST_PGUSER ?? 'postgres',
      database: process.env.PCC_TEST_PGDATABASE ?? 'postgres'
    })(script.join('\n'));
    expect(output).toContain('status:200');
    expect(output).toContain('targets:committed text,other URL');
    expect(output).toContain('login:signed in:1');
    expect(output).toContain('checks:1');
    expect(output).toContain('events:accepted');
    const stored = output.split(/\r?\n/u).find((line) => line.startsWith('['));
    const resolved = await resolvePostgresUrls(
      schema,
      () => Promise.resolve(stored ?? '[]'),
      config
    );
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({
      tags: ['configured'],
      targets: [{ id: 4, name: 'configured label', lastContent: 'committed text' }],
      loginChecks: [{ id: 7, lastSeenContent: 'signed in', lastMatched: 1 }]
    });
    expect(output).toContain('schemas:0');
  }
);
