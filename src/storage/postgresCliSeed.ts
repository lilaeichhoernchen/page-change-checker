import type { AppConfig } from '../core/types.js';
import type { JournalSql } from '../monitor/postgresJournalSql.js';
import { journalText as text } from '../monitor/postgresJournalSql.js';

import { initialSelectorContent } from './db.js';
import { cliNamespace } from './postgresCliSchema.js';

type ConfiguredUrl = AppConfig['urls'][number];

/** Reseeding changes configuration, never the observed content or HTTP state. */
export async function seedPostgresCli(
  schema: string,
  execute: JournalSql,
  config: AppConfig
): Promise<void> {
  const ns = cliNamespace(schema);
  await execute(`BEGIN;
    SELECT pg_advisory_xact_lock(hashtext(${text(ns)}), 77132);
    UPDATE ${ns}.urls SET enabled=0 WHERE enabled<>0;
    UPDATE ${ns}.watch_targets SET enabled=0 WHERE enabled<>0;
    ${config.urls.map((url) => seedUrl(ns, config, url)).join('\n')}
    COMMIT;`);
}

function seedUrl(ns: string, config: AppConfig, url: ConfiguredUrl): string {
  const address = text(url.url);
  const id = `(SELECT id FROM ${ns}.urls WHERE url=${address})`;
  const tags = url.tags.length ? text(JSON.stringify(url.tags)) : 'NULL';
  return `INSERT INTO ${ns}.urls(url,enabled,tags) VALUES(${address},${Number(url.enabled)},${tags})
    ON CONFLICT(url) DO UPDATE SET enabled=excluded.enabled,tags=excluded.tags;
    ${url.selectors
      .map(
        (s) => `INSERT INTO ${ns}.watch_targets
      (url_id,name,css_path,element_index,compare_mode,last_content,enabled) VALUES
      (${id},${nullable(s.name)},${text(s.cssPath)},${indexValue(s.elementIndex)},${text(s.compareMode)},
       ${nullable(initialSelectorContent(config, s))},${Number(s.enabled)})
      ON CONFLICT(url_id,css_path,element_index,compare_mode) DO UPDATE SET
      name=excluded.name,enabled=excluded.enabled;`
      )
      .join('\n')}
    ${seedLoginChecks(ns, id, url.loginChecks ?? [])}`;
}

function seedLoginChecks(
  ns: string,
  id: string,
  logins: NonNullable<ConfiguredUrl['loginChecks']>
) {
  const keys = logins.map(
    (l) => `(${text(l.cssPath)},${indexValue(l.elementIndex)},${text(l.compareMode)})`
  );
  const retained = keys.length
    ? ` AND (css_path,element_index,compare_mode) NOT IN (${keys.join(',')})`
    : '';
  return `DELETE FROM ${ns}.login_checks WHERE url_id=${id}${retained};
    ${logins
      .map(
        (l) => `INSERT INTO ${ns}.login_checks
      (url_id,css_path,element_index,compare_mode,expected_content,description) VALUES
      (${id},${text(l.cssPath)},${indexValue(l.elementIndex)},${text(l.compareMode)},
      ${nullable(l.expectedContent)},${nullable(l.description)})
      ON CONFLICT(url_id,css_path,element_index,compare_mode) DO UPDATE SET
      expected_content=excluded.expected_content,description=excluded.description;`
      )
      .join('\n')}`;
}

function indexValue(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 2147483647)
    throw new Error('Invalid selector index');
  return value;
}

function nullable(value?: string | null): string {
  return value == null ? 'NULL' : text(value);
}
