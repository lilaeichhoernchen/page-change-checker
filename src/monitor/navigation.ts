import type { Page, Response } from 'playwright';

import type { NavigationAttempt } from './journal.js';
import { positiveRetryJitter, retryAfterMs } from './retryTiming.js';
function retryable(
  status: number | null,
  attempt: number,
  maxAttempts: number,
  statuses: number[] = []
) {
  return (
    status !== null && (status >= 500 || statuses.includes(status)) && attempt + 1 < maxAttempts
  );
}

export async function navigateWithRetries(
  page: Page,
  url: string,
  options: {
    timeoutMs: number;
    maxAttempts: number;
    retryDelayMs: number;
    statuses?: number[];
    settleMs?: number;
    afterLoad?: () => Promise<void>;
    verifyRenderedNotFound?: () => Promise<boolean>;
    observeResponse?: (response: Response | null) => void;
  },
  attempts: NavigationAttempt[] = []
) {
  if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1 || options.maxAttempts > 5)
    throw new Error('Invalid navigation attempt limit');
  for (let i = 0; i < options.maxAttempts; i++) {
    let status: number | null;
    let response: Response | null;
    try {
      response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: options.timeoutMs
      });
      status = response?.status() ?? null;
      attempts.push({ at: new Date().toISOString(), status, kind: 'navigation' });
    } catch (error) {
      attempts.push({ at: new Date().toISOString(), status: null, kind: 'navigation-error' });
      if (i + 1 >= options.maxAttempts) throw error;
      await page.waitForTimeout(positiveRetryJitter(options.retryDelayMs));
      continue;
    }
    options.observeResponse?.(response);
    if (retryable(status, i, options.maxAttempts, options.statuses)) {
      const advertised = retryAfterMs(response?.headers()['retry-after']);
      const delay = positiveRetryJitter(Math.max(options.retryDelayMs, advertised));
      if (delay > 300_000)
        throw new Error('Server retry delay exceeds this run’s retry budget; baseline retained');
      await page.waitForTimeout(delay);
      continue;
    }
    if (status === 404 && (await options.verifyRenderedNotFound?.())) return null;
    if (status !== null && status >= 400)
      throw new Error(`HTTP ${status} after ${i + 1} attempt(s); content not compared`);
    await options.afterLoad?.();
    if (options.settleMs) await page.waitForTimeout(options.settleMs);
    return status;
  }
  throw new Error('Navigation exhausted');
}
