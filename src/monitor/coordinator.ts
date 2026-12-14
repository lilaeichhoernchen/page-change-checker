/** Deployed batch orchestration: shared origin sessions, immediate durable
 * persistence at each check boundary, bounded runs, guaranteed context close. */
export async function runTargetBatch<
  T extends { id: string; url: string },
  R,
  C extends { close: () => Promise<void> }
>(targets: T[], runtime: BatchRuntime<T, R, C>) {
  const grouped = new Map<string, T[]>();
  for (const target of targets) {
    const origin = new URL(target.url).origin;
    const items = grouped.get(origin) ?? [];
    items.push(target);
    grouped.set(origin, items);
  }
  const results: R[] = [];
  for (const [origin, items] of grouped) {
    if (runtime.yieldAtDeadline && remaining(runtime) <= 0) break;
    const context = await openBatchContext(origin, items, runtime, results);
    if (!context) continue;
    try {
      for (const target of items) {
        if (remaining(runtime) <= 0) {
          if (runtime.yieldAtDeadline) break;
          throw new Error('Run deadline reached; completed checks/events remain durable');
        }
        let result: R;
        let timedOut = false;
        try {
          const inspection = runtime.inspect(context, target);
          result = runtime.targetBudgetMs
            ? await bounded(
                inspection,
                Math.min(runtime.targetBudgetMs, remaining(runtime)),
                'Target check'
              )
            : await inspection;
        } catch (error) {
          timedOut = error instanceof BudgetExceeded;
          result = runtime.failure(target, error, 'inspection');
        }
        await runtime.persist(target, result);
        results.push(result);
        if (timedOut) break;
      }
    } finally {
      const closing = context.close();
      if (runtime.closeBudgetMs)
        await bounded(closing, runtime.closeBudgetMs, 'Browser cleanup').catch((error: unknown) => {
          runtime.cleanupFailure?.(error);
        });
      else await closing;
    }
  }
  return results;
}

type BatchRuntime<T, R, C> = {
  open: (origin: string, targets: T[], timeoutMs?: number) => Promise<C>;
  inspect: (context: C, target: T) => Promise<R>;
  failure: (target: T, error: unknown, stage: 'launch' | 'inspection') => R;
  persist: (target: T, result: R) => Promise<void> | void;
  deadline?: number;
  now?: () => number;
  targetBudgetMs?: number;
  closeBudgetMs?: number;
  yieldAtDeadline?: boolean;
  cleanupFailure?: (error: unknown) => void;
  launch?: {
    timeoutMs: number;
    retryable: (error: unknown) => boolean;
    recovered?: () => void;
    minimumRetryMs?: number;
  };
};
function remaining(runtime: { deadline?: number; now?: () => number }) {
  return runtime.deadline === undefined ? Infinity : runtime.deadline - (runtime.now ?? Date.now)();
}

class BudgetExceeded extends Error {}

async function bounded<T>(work: Promise<T>, delay: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new BudgetExceeded(phase + ' exceeded its time budget')),
          Math.max(1, delay)
        );
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function openBatchContext<T, R, C>(
  origin: string,
  items: T[],
  runtime: BatchRuntime<T, R, C>,
  results: R[]
) {
  try {
    return await launchContext(origin, items, runtime);
  } catch (error) {
    for (const target of items) {
      const result = runtime.failure(target, error, 'launch');
      await runtime.persist(target, result);
      results.push(result);
    }
    return null;
  }
}

async function launchContext<T, R, C>(
  origin: string,
  items: T[],
  runtime: BatchRuntime<T, R, C>
): Promise<C> {
  const { launch } = runtime;
  if (!launch) return runtime.open(origin, items);
  const allowance = () => Math.min(launch.timeoutMs, remaining(runtime));
  try {
    return await runtime.open(origin, items, Math.max(1, allowance()));
  } catch (error) {
    if (!launch.retryable(error) || allowance() < (launch.minimumRetryMs ?? 15000)) throw error;
    // The launcher owns the timeout and must finish cleaning up before it
    // rejects. Never race a pending launch against a second use of its profile.
    const context = await runtime.open(origin, items, allowance());
    launch.recovered?.();
    return context;
  }
}
