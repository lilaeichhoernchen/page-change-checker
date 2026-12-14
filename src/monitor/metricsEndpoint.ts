import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

import { z } from 'zod';

const count = z.number().int().nonnegative();
const snapshot = z.object({
  now: z.string(),
  lastCompletedAt: z.string().nullable(),
  taskRunning: z.boolean(),
  issues: z.array(z.string()),
  metrics: z.object({
    targets: z.array(z.object({ neverSucceeded: z.boolean() })),
    queue: z.object({ pending: count, quarantined: count, historyBacklog: count })
  })
});

/** Machine-level metrics only: no URL, target label, credentials or evidence. */
export function prometheusSnapshot(value: unknown, now = Date.now()): string {
  const parsed = snapshot.safeParse(value);
  if (!parsed.success || !Number.isFinite(Date.parse(parsed.data.now)))
    return 'pcc_health_snapshot_available 0\n';
  const data = parsed.data;
  const age = (time: string) => Math.max(0, Math.floor((now - Date.parse(time)) / 1000));
  const rows = [
    'pcc_health_snapshot_available 1',
    `pcc_health_snapshot_age_seconds ${age(data.now)}`,
    `pcc_monitor_task_running ${Number(data.taskRunning)}`,
    `pcc_monitor_health_issues ${data.issues.length}`,
    `pcc_monitor_targets ${data.metrics.targets.length}`,
    `pcc_monitor_never_validated_targets ${data.metrics.targets.filter((t) => t.neverSucceeded).length}`,
    `pcc_monitor_pending_mail ${data.metrics.queue.pending}`,
    `pcc_monitor_quarantined_mail ${data.metrics.queue.quarantined}`,
    `pcc_monitor_history_backlog ${data.metrics.queue.historyBacklog}`
  ];
  if (data.lastCompletedAt && Number.isFinite(Date.parse(data.lastCompletedAt)))
    rows.push(`pcc_monitor_last_completed_age_seconds ${age(data.lastCompletedAt)}`);
  return rows.join('\n') + '\n';
}

export function metricsServer(snapshotPath: string) {
  return createServer((request, response) => {
    if (request.url !== '/metrics' || request.method !== 'GET') {
      response.writeHead(request.url === '/metrics' ? 405 : 404).end();
      return;
    }
    void readFile(snapshotPath, 'utf8')
      .then((raw) => prometheusSnapshot(JSON.parse(raw)))
      .catch(() => prometheusSnapshot(null))
      .then((body) => {
        response
          .writeHead(200, {
            'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
            'Cache-Control': 'no-store'
          })
          .end(body);
      });
  });
}

export async function serveLocalMetrics(path: string, port: number): Promise<void> {
  const server = metricsServer(path);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  console.log(`Read-only monitor metrics: http://127.0.0.1:${port}/metrics`);
}
