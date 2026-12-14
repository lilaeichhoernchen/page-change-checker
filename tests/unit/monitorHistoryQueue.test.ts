import { expect, it, vi } from 'vitest';

import { drainHistory } from '../../src/monitor/delivery.js';

it('waits for the destination commit before acknowledging an async queue entry', async () => {
  let commit: (() => void) | undefined;
  const destination = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let start: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const queue = {
    backlog: vi.fn(() => Promise.resolve([{ id: 'sample', payload: '{}' }])),
    storageAttempt: vi.fn(() => Promise.resolve()),
    acknowledgeStorage: vi.fn(() => Promise.resolve())
  };
  const drain = drainHistory(
    queue,
    () => {
      start?.();
      return destination;
    },
    2
  );
  await started;
  expect(queue.backlog).toHaveBeenCalledWith(2);
  expect(queue.acknowledgeStorage).not.toHaveBeenCalled();
  commit?.();
  await expect(drain).resolves.toEqual({ stored: 1, error: null });
  expect(queue.acknowledgeStorage).toHaveBeenCalledWith('sample');
});
