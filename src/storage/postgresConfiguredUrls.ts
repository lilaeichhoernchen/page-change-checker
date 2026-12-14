import type { AppConfig, LoadedUrl } from '../core/types.js';
import type { JournalSql } from '../monitor/postgresJournalSql.js';
import { journalNamespace, journalText as text } from '../monitor/postgresJournalSql.js';

import type { StoredUrl } from './db.js';
import { resolveStoredUrls } from './db.js';

/** Load matching URL/selector/login baselines from one PostgreSQL snapshot,
 * then apply the same configuration overlay as SQLite. */
export async function resolvePostgresUrls(
  schema: string,
  execute: JournalSql,
  config: AppConfig,
  options: { includeUnseeded?: boolean } = {}
): Promise<LoadedUrl[]> {
  const namespace = journalNamespace(schema);
  const enabled = config.urls.filter((url) => url.enabled).map((url) => text(url.url));
  if (!enabled.length) return [];
  const output = await execute(`SELECT COALESCE(json_agg(json_build_object(
    'url', json_build_object('id',u.id,'url',u.url,'enabled',u.enabled,'tags',u.tags),
    'targets', COALESCE((SELECT json_agg(json_build_object(
      'id',t.id,'urlId',t.url_id,'name',t.name,'cssPath',t.css_path,'elementIndex',t.element_index,
      'compareMode',t.compare_mode,'lastContent',t.last_content,'enabled',t.enabled
    ) ORDER BY t.id) FROM ${namespace}.watch_targets t WHERE t.url_id=u.id),'[]'::json),
    'loginChecks', COALESCE((SELECT json_agg(json_build_object(
      'id',l.id,'urlId',l.url_id,'cssPath',l.css_path,'elementIndex',l.element_index,
      'compareMode',l.compare_mode,'expectedContent',l.expected_content,'description',l.description,
      'lastSeenContent',l.last_seen_content,'lastMatched',l.last_matched
    ) ORDER BY l.id) FROM ${namespace}.login_checks l WHERE l.url_id=u.id),'[]'::json)
  ) ORDER BY u.id),'[]'::json) FROM ${namespace}.urls u WHERE u.url IN (${enabled.join(',')});`);
  return resolveStoredUrls(JSON.parse(output) as StoredUrl[], config, options);
}
