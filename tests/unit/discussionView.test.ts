import type { Locator, Page } from 'playwright';
import { expect, it, vi } from 'vitest';

import { readDiscussionView } from '../../src/monitor/discussionView.js';

it.each([true, false])('selects the correct view and closes only its popup: %s', async (opens) => {
  const close = vi.fn(() => Promise.resolve());
  const popup = { close, isClosed: () => false } as unknown as Page;
  const opener = {
    waitForEvent: () => (opens ? Promise.resolve(popup) : Promise.reject(new Error('timeout')))
  } as unknown as Page;
  const control = { click: () => Promise.resolve() } as unknown as Locator;
  const read = vi.fn(() => Promise.resolve('reply'));
  await expect(readDiscussionView(opener, control, read)).resolves.toBe('reply');
  expect(read).toHaveBeenCalledWith(opens ? popup : opener);
  expect(close).toHaveBeenCalledTimes(opens ? 1 : 0);
});
