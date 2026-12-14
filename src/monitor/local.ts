import { join, resolve } from 'node:path';

import { serveLocalMetrics } from './metricsEndpoint.js';
import { runLocalMonitor } from './runtime.js';

const args = process.argv.slice(2);
const rootIndex = args.indexOf('--monitor-root');
let root = process.env.PAGE_MONITOR_ROOT ?? resolve('data/local-monitor');
if (rootIndex >= 0) {
  const value = args[rootIndex + 1];
  if (!value) throw new Error('--monitor-root needs a directory');
  root = resolve(value);
  args.splice(rootIndex, 2);
}
if (args[0] === '--serve-metrics') {
  const port = Number(args[1]);
  if (
    args.length !== 2 ||
    !/^\d{1,5}$/u.test(args[1] ?? '') ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error('--serve-metrics needs a port between 1 and 65535');
  await serveLocalMetrics(join(root, 'coverage-health.json'), port);
} else {
  await runLocalMonitor(root, args);
}
