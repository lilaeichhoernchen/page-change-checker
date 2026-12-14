import { expect, it } from 'vitest';

import {
  cooldownSchema,
  positiveRetryJitter,
  retryAfterMs
} from '../../src/monitor/retryTiming.js';

it('parses both Retry-After formats and ignores malformed values', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  expect(retryAfterMs('120', now)).toBe(120000);
  expect(retryAfterMs('Thu, 01 Jan 2026 00:01:00 GMT', now)).toBe(60000);
  expect(retryAfterMs('-1', now)).toBe(0);
  expect(retryAfterMs('99999999999999999999', now)).toBe(0);
});

it('never subtracts from the server delay and caps extra jitter', () => {
  expect(positiveRetryJitter(60000, () => 0)).toBe(60000);
  expect(positiveRetryJitter(60000, () => 0.99999)).toBe(65000);
});

it('preserves valid legacy cooldowns while rejecting corrupt versioned state', () => {
  expect(cooldownSchema.parse({ until: 2000 })).toEqual({ until: 2000 });
  expect(
    cooldownSchema.safeParse({ version: 1, reason: 'http-429', recordedAt: 1000, until: 2000 })
      .success
  ).toBe(true);
  expect(
    cooldownSchema.safeParse({ version: 1, reason: 'http-429', recordedAt: 2000, until: 1000 })
      .success
  ).toBe(false);
});
