import type { CheckRecord, MonitorJournal } from './journal.js';

export type JournalTarget = { id: string; label?: string; url?: string; intervalMs: number };
export type QueueHealth = ReturnType<MonitorJournal['queueHealth']>;
export type MetricCheck = Pick<
  CheckRecord,
  'target' | 'startedAt' | 'endedAt' | 'validated' | 'retries' | 'rejectedCandidates'
>;
export type MetricTarget = {
  target: string;
  intervalMs: number;
  registered: string | null;
  earliest: string | null;
  lastAttempt: string | null;
  lastSuccess: string | null;
};

/** Shared interpretation of coverage and degradation across the two stores. */
export function journalMetrics(
  configured: MetricTarget[],
  checks: MetricCheck[],
  queue: QueueHealth,
  since: string,
  until: string
) {
  const grouped = new Map<string, MetricCheck[]>();
  for (const check of checks) {
    const group = grouped.get(check.target);
    if (group) group.push(check);
    else grouped.set(check.target, [check]);
  }
  const end = Date.parse(until);
  const targets = configured.map(
    ({ target, intervalMs, registered, earliest, lastAttempt, lastSuccess }) => {
      const rows = grouped.get(target) ?? [];
      const successes = rows.filter((c) => c.validated);
      const coverageStart =
        [registered, earliest]
          .filter((v): v is string => Boolean(v))
          .sort((a, b) => (a < b ? -1 : Number(a > b)))[0] ?? since;
      return {
        target,
        attempts: rows.length,
        validatedSuccessRate: rows.length ? successes.length / rows.length : null,
        lastAttempt,
        lastSuccess,
        sinceLastSuccessMs: lastSuccess ? end - Date.parse(lastSuccess) : null,
        coverageAgeMs: end - Date.parse(lastSuccess ?? coverageStart),
        staleAfterMs: Math.max(86400000, intervalMs * 3),
        neverSucceeded: !lastSuccess,
        durationMs: rows.reduce(
          (sum, c) => sum + Date.parse(c.endedAt) - Date.parse(c.startedAt),
          0
        ),
        rejectedCandidates: rows.reduce((sum, c) => sum + c.rejectedCandidates, 0),
        recoveredRetries: successes.reduce((sum, c) => sum + c.retries, 0)
      };
    }
  );
  return {
    targets,
    unsentEvents: queue.pending,
    historyBacklog: queue.historyBacklog,
    queue,
    sustainedDegradation: targets
      .filter(
        (t) =>
          (t.attempts >= 3 && t.validatedSuccessRate !== null && t.validatedSuccessRate < 0.5) ||
          t.coverageAgeMs > t.staleAfterMs
      )
      .map((t) => t.target)
  };
}
