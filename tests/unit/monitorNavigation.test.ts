import type { Page } from 'playwright';
import { expect, it, vi } from 'vitest';

import { navigateWithRetries } from '../../src/monitor/navigation.js';

it('records provider throttling before aborting without another request', async () => {
  const goto = vi.fn(() => Promise.resolve({ status: () => 429 }));
  const page = { goto } as unknown as Page;
  const attempts: { at: string; status: number | null; kind?: string }[] = [];
  await expect(
    navigateWithRetries(
      page,
      'https://example.com',
      {
        timeoutMs: 100,
        maxAttempts: 3,
        retryDelayMs: 1,
        statuses: [429],
        observeResponse: () => {
          throw new Error('Cooldown recorded');
        }
      },
      attempts
    )
  ).rejects.toThrow('Cooldown recorded');
  expect(goto).toHaveBeenCalledOnce();
  expect(attempts.map((attempt) => attempt.status)).toEqual([429]);
});

it.each([true, false])('requires positive rendering evidence for a 404: %s', async (ready) => {
  const page = { goto: () => Promise.resolve({ status: () => 404 }) } as unknown as Page;
  const attempts: { at: string; status: number | null; kind?: string }[] = [];
  const verify = vi.fn(() => Promise.resolve(ready));
  const check = navigateWithRetries(
    page,
    'https://example.com',
    { timeoutMs: 100, maxAttempts: 1, retryDelayMs: 1, verifyRenderedNotFound: verify },
    attempts
  );
  if (ready) await expect(check).resolves.toBeNull();
  else await expect(check).rejects.toThrow('HTTP 404');
  expect(verify).toHaveBeenCalledOnce();
  expect(attempts[0].status).toBe(404);
});

const retry = { timeoutMs: 200, maxAttempts: 2, retryDelayMs: 0 };
const url = 'https://example.test/fixture';

it.each([0, 1.5, 6])('rejects invalid attempt limit %s before navigating', async (maxAttempts) => {
  const goto = vi.fn();
  await expect(
    navigateWithRetries({ goto } as unknown as Page, url, { ...retry, maxAttempts })
  ).rejects.toThrow('Invalid navigation attempt limit');
  expect(goto).not.toHaveBeenCalled();
});

it('retries a transport failure and validates the loaded page before settling', async () => {
  const goto = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null);
  const waitForTimeout = vi.fn().mockResolvedValue(undefined);
  const afterLoad = vi.fn().mockResolvedValue(undefined);
  const observeResponse = vi.fn();
  const attempts: Parameters<typeof navigateWithRetries>[3] = [];
  await expect(
    navigateWithRetries(
      { goto, waitForTimeout } as unknown as Page,
      url,
      { ...retry, afterLoad, settleMs: 25, observeResponse },
      attempts
    )
  ).resolves.toBeNull();
  expect(attempts.map(({ kind }) => kind)).toEqual(['navigation-error', 'navigation']);
  expect(observeResponse).toHaveBeenCalledExactlyOnceWith(null);
  expect(afterLoad.mock.invocationCallOrder[0]).toBeLessThan(
    waitForTimeout.mock.invocationCallOrder[1]
  );
  expect(waitForTimeout.mock.calls).toEqual([[0], [25]]);
});

it('returns the last transport error without a further wait', async () => {
  const failure = new Error('offline');
  const goto = vi.fn().mockRejectedValue(failure);
  const waitForTimeout = vi.fn().mockResolvedValue(undefined);
  await expect(
    navigateWithRetries({ goto, waitForTimeout } as unknown as Page, url, retry)
  ).rejects.toBe(failure);
  expect(goto).toHaveBeenCalledTimes(2);
  expect(waitForTimeout).toHaveBeenCalledOnce();
});

it.each([
  ['2', true],
  ['301', false]
] as const)('honors Retry-After %s only within the run budget', async (header, recovers) => {
  const goto = vi
    .fn()
    .mockResolvedValueOnce({ status: () => 503, headers: () => ({ 'retry-after': header }) })
    .mockResolvedValueOnce({ status: () => 200 });
  const waitForTimeout = vi.fn().mockResolvedValue(undefined);
  const pending = navigateWithRetries({ goto, waitForTimeout } as unknown as Page, url, retry);
  if (recovers) {
    await expect(pending).resolves.toBe(200);
    expect(waitForTimeout.mock.calls[0][0]).toBeGreaterThanOrEqual(2000);
  } else {
    await expect(pending).rejects.toThrow('retry budget');
    expect(waitForTimeout).not.toHaveBeenCalled();
    expect(goto).toHaveBeenCalledOnce();
  }
});
