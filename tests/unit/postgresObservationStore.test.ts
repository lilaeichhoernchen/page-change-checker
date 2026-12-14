import { describe, expect, it } from 'vitest';

import type { UrlScrapeResult } from '../../src/core/types.js';
import type { ObservationNotification } from '../../src/storage/observationStore.js';
import { PostgresObservationStore } from '../../src/storage/postgresObservationStore.js';

const schema = 'monitor_cli_unit';
const at = '2026-01-01T10:00:00Z';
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
const notification: ObservationNotification = {
  check: {
    runId: 'run-1',
    target: 'fixture',
    startedAt: at,
    endedAt: at,
    validated: true,
    status: 'changed',
    httpStatus: 200,
    retries: 0,
    authentication: 'not-required',
    baselineVersion: '1',
    evidenceId: 'run-1',
    storageResult: 'ok',
    rejectedCandidates: 0,
    payload: observed
  },
  events: [{ id: 'run-1', target: 'fixture', at, kind: 'content', payload: { count: 1 } }]
};

function recorder() {
  const statements: string[] = [];
  const execute = (sql: string) => {
    statements.push(sql);
    return Promise.resolve('');
  };
  return { statements, execute };
}

describe('PostgresObservationStore SQL generation', () => {
  it('rejects schemas outside the dedicated monitor namespace', () => {
    expect(() => new PostgresObservationStore('public', recorder().execute)).toThrow('monitor_*');
  });

  it('commits status, login checks and targets in one transaction without a notification', async () => {
    const { statements, execute } = recorder();
    await new PostgresObservationStore(schema, execute).commit({
      urlId: 1,
      httpStatus: null,
      loginChecks: [
        { id: 7, content: null, matched: false },
        { id: 8, content: 'signed in', matched: true }
      ],
      targets: [{ id: 4, content: 'headline' }]
    });
    expect(statements).toHaveLength(1);
    const [sql] = statements;
    expect(sql).toMatch(/^BEGIN;/);
    expect(sql).toContain('last_http_status=NULL');
    expect(sql).toContain('last_seen_content=NULL');
    expect(sql).toContain('last_matched=0 WHERE id=7 AND url_id=1');
    expect(sql).toContain('last_matched=1 WHERE id=8 AND url_id=1');
    expect(sql).toContain('.watch_targets SET');
    expect(sql).not.toContain('monitor_checks');
    expect(sql.match(/IF NOT FOUND THEN RAISE EXCEPTION/g)).toHaveLength(4);
    expect(sql.trimEnd()).toMatch(/COMMIT;$/);
  });

  it('adds the notification ledger statement to the observation transaction', async () => {
    const { statements, execute } = recorder();
    const store = new PostgresObservationStore(schema, execute, () => notification);
    await store.commit({ urlId: 1, httpStatus: 200, loginChecks: [], targets: [] }, observed);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('last_http_status=200');
    expect(statements[0]).toContain(`"${schema}".monitor_checks`);
  });

  it('skips the ledger when a result is committed without a describer', async () => {
    const { statements, execute } = recorder();
    await new PostgresObservationStore(schema, execute).commit(
      { urlId: 2, httpStatus: 304, loginChecks: [], targets: [] },
      observed
    );
    expect(statements[0]).not.toContain('monitor_checks');
  });

  it('updates URL status alone and validates row IDs and HTTP statuses', async () => {
    const { statements, execute } = recorder();
    const store = new PostgresObservationStore(schema, execute);
    await store.updateUrlStatus(3, 404);
    expect(statements[0]).toMatch(/^DO \$\$ BEGIN UPDATE/);
    expect(statements[0]).toContain('last_http_status=404');
    expect(statements[0]).toContain('WHERE id=3');
    await expect(store.updateUrlStatus(0, 200)).rejects.toThrow('Invalid observation row ID');
    await expect(store.updateUrlStatus(1.5, 200)).rejects.toThrow('Invalid observation row ID');
    await expect(store.updateUrlStatus(1, 99)).rejects.toThrow('Invalid observation HTTP status');
    await expect(store.updateUrlStatus(1, 600)).rejects.toThrow('Invalid observation HTTP status');
    await expect(store.updateUrlStatus(1, 200.5)).rejects.toThrow(
      'Invalid observation HTTP status'
    );
    await expect(
      store.commit({
        urlId: 1,
        httpStatus: 200,
        loginChecks: [],
        targets: [{ id: -1, content: 'x' }]
      })
    ).rejects.toThrow('Invalid observation row ID');
    expect(statements).toHaveLength(1);
  });

  it('records diagnostics only when a describer is configured', async () => {
    const silent = recorder();
    await new PostgresObservationStore(schema, silent.execute).recordDiagnostic(observed);
    expect(silent.statements).toHaveLength(0);
    const described = recorder();
    await new PostgresObservationStore(
      schema,
      described.execute,
      () => notification
    ).recordDiagnostic(observed);
    expect(described.statements).toHaveLength(1);
    expect(described.statements[0]).toContain('monitor_checks');
  });
});
