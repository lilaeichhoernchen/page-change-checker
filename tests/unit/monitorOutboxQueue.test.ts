import { expect, it, vi } from 'vitest';

import { drainOutbox } from '../../src/monitor/delivery.js';

it('does not record a transport failure when SMTP accepts mail but acknowledgement fails', async () => {
  const mail = { id: 'm', payload: '{}' };
  const queue = {
    claim: vi.fn().mockResolvedValue(mail),
    renewClaim: vi.fn().mockResolvedValue(true),
    completeClaim: vi.fn().mockRejectedValue(new Error('database unavailable'))
  };
  const send = vi.fn().mockResolvedValue(undefined);
  await expect(drainOutbox(queue, send)).rejects.toThrow('database unavailable');
  expect(send).toHaveBeenCalledExactlyOnceWith(mail);
  expect(queue.completeClaim).toHaveBeenCalledTimes(1);
  expect(queue.completeClaim.mock.calls[0]?.[2]).toBe(true);
});
