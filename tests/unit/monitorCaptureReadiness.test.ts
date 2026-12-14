import type { Page } from 'playwright';
import { expect, it, vi } from 'vitest';

import type { CaptureOptions } from '../../src/monitor/capture.js';
import { capturePage, settleImages } from '../../src/monitor/capture.js';
import type { MonitorRule } from '../../src/monitor/rules.js';

function fixture() {
  const innerText = vi.fn().mockResolvedValue('Fixture content');
  const waitFor = vi.fn().mockResolvedValue(undefined);
  const evaluateAll = vi.fn().mockResolvedValue([]);
  const count = vi.fn().mockResolvedValue(0);
  const evaluate = vi.fn().mockResolvedValue({
    title: 'Fixture',
    width: 1,
    height: 1,
    sourceHeight: 1,
    pixels: 'AAAA'
  });
  const waitForFunction = vi.fn().mockResolvedValue(undefined);
  const waitForTimeout = vi.fn().mockResolvedValue(undefined);
  const screenshot = vi.fn().mockResolvedValue(Buffer.from('picture'));
  const locator = { innerText, waitFor, evaluateAll, count, first: () => locator };
  const page = {
    url: () => 'https://example.test/fixture',
    title: () => Promise.resolve('Fixture'),
    locator: () => locator,
    evaluate,
    waitForFunction,
    waitForTimeout,
    screenshot
  } as unknown as Page;
  const options = {
    navigate: vi.fn().mockResolvedValue(200),
    authenticate: vi.fn().mockReturnValue(null),
    timeoutMs: 200
  } satisfies CaptureOptions;
  return {
    page,
    options,
    innerText,
    waitFor,
    evaluateAll,
    count,
    evaluate,
    waitForFunction,
    waitForTimeout,
    screenshot
  };
}

it('waits for required stats, checks the authenticated selector, and revalidates after settling', async () => {
  const f = fixture();
  f.innerText.mockResolvedValueOnce('Loading').mockResolvedValue('12\nTotal');
  await expect(
    settleImages(f.page, 200, {
      ...f.options,
      title: (title) => title.trim(),
      requiredStatistics: ['Total'],
      authenticatedSelector: 'main',
      preScreenshotWaitMs: 12
    })
  ).resolves.toBe(200);
  expect(f.innerText).toHaveBeenCalledTimes(3);
  expect(f.waitFor).toHaveBeenCalledTimes(2);
  expect(f.waitForTimeout.mock.calls[1]).toEqual([12]);
  expect(f.options.navigate).not.toHaveBeenCalled();
});

it('rejects missing statistics, unreachable pages, and missing authenticated content', async () => {
  const f = fixture();
  await expect(settleImages(f.page, 404, f.options)).rejects.toThrow('HTTP 404');
  await expect(
    settleImages(f.page, 200, {
      ...f.options,
      timeoutMs: 0,
      requiredStatistics: ['Total']
    })
  ).rejects.toThrow('statistics did not finish loading');
  f.waitFor.mockRejectedValueOnce(new Error('Missing'));
  await expect(
    settleImages(f.page, 200, {
      ...f.options,
      authenticatedSelector: 'main'
    })
  ).rejects.toThrow('authenticated content was not found');
  f.count.mockResolvedValueOnce(1);
  await expect(settleImages(f.page, null, f.options)).rejects.toThrow(/offline|browser error/iu);
  expect(f.screenshot).not.toHaveBeenCalled();
});

it('reloads and revalidates after incomplete images, then accepts a fully decoded image', async () => {
  const f = fixture();
  f.evaluate
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce([{ complete: true, naturalWidth: 0, decoded: false }])
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce([{ complete: true, naturalWidth: 50, decoded: true }]);
  await expect(
    settleImages(f.page, 200, {
      ...f.options,
      requireLoadedImages: true,
      eagerLoadImages: true,
      minimumLoadedImages: 1,
      imageDecodeTimeoutMs: 50,
      reloadOnIncompleteImages: true
    })
  ).resolves.toBe(200);
  expect(f.options.navigate).toHaveBeenCalledOnce();
  expect(f.waitForFunction).toHaveBeenCalledTimes(2);
  expect(f.options.authenticate).toHaveBeenCalledTimes(3);
});

it('never accepts a failed readiness retry as a successful screenshot', async () => {
  const f = fixture();
  f.waitForFunction.mockRejectedValue(new Error('Timed out'));
  await expect(
    settleImages(f.page, 200, {
      ...f.options,
      requireLoadedImages: true,
      imageLoadAttempts: 1,
      reloadOnIncompleteImages: true
    })
  ).rejects.toThrow('Images did not finish loading');
  expect(f.options.navigate).not.toHaveBeenCalled();
  expect(f.screenshot).not.toHaveBeenCalled();
});

const discussion: MonitorRule = {
  id: 'thread',
  kind: 'visibleTextSnapshot',
  selector: 'main',
  discussionSnapshot: true,
  message: 'New activity'
};

it.each([
  ['Discussion scan rate limited', 'Discussion provider rate limit; retry deferred.'],
  [
    'Discussion scan deferred by server rate limit',
    'Discussion provider rate limit; retry deferred.'
  ],
  [
    'No due discussion thread could be validated; prior baseline retained',
    'No due discussion thread could be validated; prior baseline retained'
  ],
  ['Unrecognized reader failure', 'Discussion reader could not verify the feed or thread.']
])('keeps discussion failure %s out of capture evidence', async (message, diagnostic) => {
  const f = fixture();
  const result = await capturePage(f.page, [discussion], 200, {
    ...f.options,
    readDiscussion: () => Promise.reject(new Error(message))
  });
  expect(result.evidence.inputs.thread).toEqual({ error: diagnostic });
});

it('uses the greatest rendered feed ID without number rounding or relying on row order', async () => {
  const f = fixture();
  const feed: MonitorRule = {
    id: 'feed',
    kind: 'visibleTextSnapshot',
    selector: 'article',
    message: 'New message',
    increasingIdAttribute: 'data-id'
  };
  f.evaluateAll.mockResolvedValue(['9007199254740993', '9007199254740995', '9007199254740994']);
  const result = await capturePage(f.page, [feed], 200, f.options);
  expect(result.evidence.inputs.feed).toEqual({ value: '9007199254740995' });
  expect(f.evaluateAll).toHaveBeenLastCalledWith(expect.any(Function), 'data-id');
});

it.each([{ ids: [] }, { ids: ['15', ''] }])(
  'does not treat incomplete feed IDs as a change: $ids',
  async ({ ids }) => {
    const f = fixture();
    f.evaluateAll.mockResolvedValue(ids);
    const result = await capturePage(
      f.page,
      [
        {
          id: 'feed',
          kind: 'visibleTextSnapshot',
          selector: 'article',
          message: 'New message',
          increasingIdAttribute: 'data-id'
        }
      ],
      200,
      f.options
    );
    expect(result.evidence.inputs.feed).toEqual({
      error: 'Required element was not found or could not be captured.'
    });
  }
);
