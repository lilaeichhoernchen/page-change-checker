/** Execute SQL and return its unaligned, tuples-only output. */
export type JournalSql = (sql: string) => Promise<string>;

export function journalNamespace(schema: string): string {
  if (!/^monitor_[a-z0-9_]{1,55}$/u.test(schema))
    throw new Error('Expected a dedicated monitor_* schema');
  return `"${schema}"`;
}

export function journalText(value: string): string {
  if (value.includes('\0')) throw new Error('Journal text cannot contain a NUL character');
  return `convert_from(decode('${Buffer.from(value, 'utf8').toString('hex')}', 'hex'), 'UTF8')`;
}

export function journalJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Journal payload must be JSON serializable');
  return journalText(serialized);
}
