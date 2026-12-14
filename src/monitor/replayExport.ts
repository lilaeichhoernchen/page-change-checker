import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

import type { CheckRecord } from './journal.js';

export type CheckPage = { cursor: number; records: CheckRecord[] };
export interface CheckPager {
  checkPage(
    since: string,
    until: string,
    after: number,
    target?: string
  ): CheckPage | Promise<CheckPage>;
}

export const replayPageRows = 64;

export async function* replayChecks(
  journal: CheckPager,
  since: string,
  until: string,
  target?: string
) {
  let cursor = 0;
  for (;;) {
    const page = await journal.checkPage(since, until, cursor, target);
    if (!page.records.length) return;
    if (!Number.isSafeInteger(page.cursor) || page.cursor <= cursor)
      throw new Error('Replay database cursor did not advance');
    cursor = page.cursor;
    for (const record of page.records) {
      if (target !== undefined && record.target !== target)
        throw new Error('Replay query returned a different target');
      yield record;
    }
  }
}

/** Stream a valid JSON array into a private sibling file, then replace the
 * previous export only after every page has been written successfully. */
export async function exportReplayChecks(
  journal: CheckPager,
  since: string,
  until: string,
  path: string
): Promise<number> {
  let written = 0;
  async function* contents() {
    yield '[\n';
    for await (const check of replayChecks(journal, since, until)) {
      yield (written++ ? ',\n' : '') + JSON.stringify(check);
    }
    yield '\n]\n';
  }
  await writeReplayFile(path, contents());
  return written;
}

export async function writeReplayFile(
  path: string,
  contents: AsyncIterable<Buffer | string>
): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await pipeline(contents, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
