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
