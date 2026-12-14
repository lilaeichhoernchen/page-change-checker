import { z } from 'zod';

/** Parse Retry-After without interpreting malformed delta values as dates. */
export function retryAfterMs(header: string | undefined, now = Date.now()): number {
  const value = header?.trim();
  if (!value) return 0;
  if (/^\d+$/u.test(value)) {
    const ms = Number(value) * 1000;
    return Number.isSafeInteger(ms) && ms <= 8.64e15 - now ? ms : 0;
  }
  if (!/^[A-Za-z]{3}, /u.test(value)) return 0;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

export function positiveRetryJitter(minimumMs: number, random = Math.random): number {
  const extra = Math.min(5000, Math.floor(minimumMs / 10));
  return minimumMs + Math.floor(random() * (extra + 1));
}
const epoch = z.number().int().min(0).max(8.64e15);
const versionedCooldown = z
  .strictObject({
    version: z.literal(1),
    reason: z.literal('http-429'),
    until: epoch,
    recordedAt: epoch
  })
  .refine((value) => value.until >= value.recordedAt, 'Cooldown expiry precedes its observation');
// Existing unversioned expiry files still enforce their original delay.
export const cooldownSchema = z.union([versionedCooldown, z.strictObject({ until: epoch })]);
