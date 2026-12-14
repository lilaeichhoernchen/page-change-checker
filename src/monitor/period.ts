import { dailyDiagnostics, dayKey } from './journal.js';
import type { CheckRecord, ContentEvent } from './journal.js';

export interface PeriodTarget {
  id: string;
  label: string;
  url: string;
  title?: string;
  intervalMs?: number;
  lastInterestingChangeAt?: string | null;
}
interface Result {
  title?: string;
  error?: string;
  warnings?: string[];
  notes?: string[];
  lastInterestingChangeAt?: string | null;
}
function issueMessages(check: CheckRecord): string[] {
  const payload = check.payload as Result;
  const messages = [payload?.error, ...(payload?.warnings ?? [])].filter((v): v is string =>
    Boolean(v)
  );
  if (messages.length) return [...new Set(messages)];
  if (check.validated) return [];
  return ['Validation failed'];
}
function periodOutcome(changed: boolean, latest: CheckRecord | undefined) {
  if (changed) return 'confirmed changed';
  if (!latest) return 'not due / not checked';
  if (latest.validated) return 'validated unchanged';
  if (latest.status === 'error') return 'failed';
  return 'inconclusive';
}
function latestStatus(last: CheckRecord | undefined, stale: boolean, messages: string[]) {
  if (!last) return 'not checked';
  if (stale) return 'stale';
  if (last.validated) return messages.length ? 'validated with warnings' : 'healthy';
  return last.status === 'error' ? 'failed' : 'incomplete';
}
function currentHealth(target: PeriodTarget, all: CheckRecord[], until: string) {
  const last = all.at(-1);
  const currentMessages = last ? issueMessages(last) : [];
  const stale = Boolean(
    last &&
    Date.parse(until) - Date.parse(last.endedAt) >
      Math.max(86400000, (target.intervalMs ?? 1800000) * 3)
  );
  const currentStatus = latestStatus(last, stale, currentMessages);
  const consecutiveFailures = [...all]
    .reverse()
    .findIndex((c) => c.validated && issueMessages(c).length === 0);
  const needsAction =
    currentStatus !== 'healthy' &&
    currentStatus !== 'not checked' &&
    (stale || (consecutiveFailures === -1 ? all.length : consecutiveFailures) >= 3);
  let action = 'Automatic retry will continue; no immediate manual action needed';
  if (currentStatus === 'healthy') action = 'No action needed';
  else if (needsAction) action = 'Investigate recurring failure; review latest error below';
  return { currentStatus, currentMessages, needsAction, action };
}
function groupDiagnostics(issues: CheckRecord[]) {
  const grouped = new Map<string, { check: CheckRecord; message: string; count: number }>();
  for (const check of issues)
    for (const message of issueMessages(check)) {
      const key = (check.outageDay ?? '') + ':' + message;
      grouped.set(key, { check, message, count: (grouped.get(key)?.count ?? 0) + 1 });
    }
  return grouped;
}
export function periodSummary(
  targets: PeriodTarget[],
  checks: CheckRecord[],
  since: string,
  until: string,
  events: ContentEvent[] = []
) {
  const inPeriod = checks.filter((c) => c.endedAt >= since && c.endedAt < until);
  const diagnostics = dailyDiagnostics(
    checks.filter((c) => c.endedAt < until),
    until
  );
  return targets.map((target) => {
    const all = checks
      .filter((c) => c.target === target.id && c.endedAt < until)
      .sort((a, b) => a.endedAt.localeCompare(b.endedAt));
    const rows = inPeriod
        .filter((c) => c.target === target.id)
        .sort((a, b) => a.endedAt.localeCompare(b.endedAt)),
      last = all.at(-1),
      latest = rows.at(-1);
    const valid = all.findLast((c) => c.validated),
      payload = last?.payload as Result | undefined;
    const changed =
      rows.some((c) => c.status === 'alert' && c.validated) ||
      events.some(
        (e) => e.target === target.id && e.kind === 'content' && e.at >= since && e.at < until
      );
    const state = periodOutcome(changed, latest);
    const issues = diagnostics.filter(
      (c) =>
        c.target === target.id && (c.outageDay ? c.outageDay >= dayKey(since) : c.endedAt >= since)
    );
    const grouped = groupDiagnostics(issues);
    const recovered5xx = rows
      .filter((c) => c.validated)
      .flatMap((c) => c.attempts ?? [])
      .filter((a) => a.status !== null && a.status >= 500).length;
    const interesting =
      [
        target.lastInterestingChangeAt,
        payload?.lastInterestingChangeAt,
        ...events
          .filter((e) => e.target === target.id && ['content', 'progress'].includes(e.kind))
          .map((e) => e.at)
      ]
        .filter((v): v is string => Boolean(v))
        .sort((a, b) => a.localeCompare(b))
        .at(-1) ?? null;
    const health = currentHealth(target, all, until);
    return {
      ...target,
      discussionCoverage:
        payload?.notes?.filter((note) => note.startsWith('Discussion coverage:')) ?? [],
      title:
        payload?.title ||
        all
          .slice()
          .reverse()
          .map((c) => (c.payload as Result)?.title)
          .find(Boolean) ||
        target.title ||
        '(title unavailable)',
      outcome: state,
      ...health,
      latestValidated: last?.validated ?? null,
      checks: rows.length,
      successful: rows.filter((c) => c.validated).length,
      lastAttempt: last?.endedAt ?? null,
      lastSuccess: valid?.endedAt ?? null,
      lastInterestingChangeAt: interesting,
      recoveredRetries: rows.filter((c) => c.validated).reduce((n, c) => n + c.retries, 0),
      recovered5xx,
      rejectedCandidates: rows.reduce((n, c) => n + c.rejectedCandidates, 0),
      durationMs: rows.reduce(
        (n, c) => n + Math.max(0, Date.parse(c.endedAt) - Date.parse(c.startedAt)),
        0
      ),
      diagnostics: [...grouped.values()].map(({ check: c, message, count }) => ({
        occurrences: count,
        at: c.endedAt,
        outageDay: c.outageDay ?? null,
        message,
        recovered: Boolean(
          valid && valid.endedAt > c.endedAt && !issueMessages(valid).includes(message)
        )
      }))
    };
  });
}
export type PeriodRow = ReturnType<typeof periodSummary>[number];
const escape = (value: string | number | null | undefined) =>
  String(value ?? '—').replaceAll(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
  );
export function renderReportOverview(rows: PeriodRow[]) {
  const passed = rows.filter((r) => r.currentStatus === 'healthy').length;
  const warnings = rows.filter((r) => r.currentStatus === 'validated with warnings').length;
  const failed = rows.filter(
    (r) =>
      r.currentStatus === 'failed' ||
      r.currentStatus === 'incomplete' ||
      r.currentStatus === 'stale'
  ).length;
  const pending = rows.filter((r) => r.currentStatus === 'not checked').length;
  const action = rows.filter((r) => r.needsAction).length;
  const attempts = rows.reduce((n, r) => n + r.checks, 0);
  const successes = rows.reduce((n, r) => n + r.successful, 0);
  const actionMessage = action
    ? `${action} recurring problem(s) need investigation.`
    : 'Automatic retries continue; no immediate manual action is required.';
  const message =
    failed || warnings || pending
      ? `${passed} latest checks healthy; ${failed} failed/incomplete; ${warnings} with warnings; ${pending} not yet checked. ${actionMessage}`
      : `All ${passed} targets passed their latest check. No action is needed for recovered diagnostics.`;
  const text = `Current monitor status: ${message}\nReporting period: ${successes}/${attempts} checks validated. Earlier failures below may already be recovered; they do not describe the latest check.`;
  return {
    text,
    html: `<h2>Current monitor status</h2><p>${escape(message)}</p><p>Reporting period: ${successes}/${attempts} checks validated. Earlier failures below may already be recovered; they do not describe the latest check.</p>`
  };
}
export function renderPeriodSummary(rows: PeriodRow[], now: string) {
  const age = (value: string) => {
    const minutes = Math.max(0, Math.floor((Date.parse(now) - Date.parse(value)) / 60000));
    if (minutes < 1) return '<1m';
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
    return `${Math.floor(minutes / 1440)}d`;
  };
  const time = (value: string | null) =>
    value
      ? `${new Date(value).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })} (${escape(age(value))} ago)`
      : 'never';
  const coverage = rows
    .map(
      (r) =>
        `<tr><td>${escape(r.title)}<br><a href="${escape(r.url)}">${escape(r.label)}</a></td><td>${r.outcome}</td><td>${escape(r.currentStatus)}<br>${escape(r.action)}${r.discussionCoverage.map((note) => `<br>${escape(note)}`).join('')}</td><td>${r.checks} / ${r.successful}</td><td>${time(r.lastAttempt)}</td><td>${time(r.lastSuccess)}</td><td>${time(r.lastInterestingChangeAt)}</td><td>${r.recoveredRetries} / ${r.recovered5xx}</td><td>${r.rejectedCandidates}</td></tr>`
    )
    .join('');
  const diagnosticRows = rows
    .flatMap((r) =>
      r.diagnostics.map(
        (d) =>
          `<tr><td>${escape(r.title)} — ${escape(r.label)}</td><td>${escape(d.outageDay ?? time(d.at))}</td><td>${escape(d.message)}</td><td>${d.recovered ? 'Recovered on a later validated check — no action needed' : 'Not yet validated as recovered; see latest check status above'}</td></tr>`
      )
    )
    .join('');
  return `<h2>Complete reporting-period coverage</h2><p>Times: Europe/Berlin. Period outcome and latest-check health are separate. Changes are detection times, not exact activity times.</p><table border="1" cellpadding="6"><tr><th>Title / URL</th><th>Period outcome</th><th>Latest check / action</th><th>Checks / successes</th><th>Last attempt</th><th>Last validated success</th><th>Latest content/progress change</th><th>Recovered retries / 5xx</th><th>Rejected candidates</th></tr>${coverage}</table><h2>Retained diagnostics (including recovered problems)</h2><table border="1"><tr><th>Target</th><th>Detected / outage day</th><th>Diagnostic</th><th>Recovery</th></tr>${diagnosticRows}</table>`;
}
