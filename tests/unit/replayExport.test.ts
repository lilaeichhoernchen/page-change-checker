import { mkdtemp, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import type { CheckRecord } from '../../src/monitor/journal.js';
import { MonitorJournal } from '../../src/monitor/journal.js';
import { exportReplayChecks } from '../../src/monitor/replayExport.js';

it('exports checks across page boundaries and preserves the previous file if an export fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pcc-replay-export-'));
  const file = join(root, 'checks.json');
  const journal = new MonitorJournal(':memory:');
  try {
    const since = '2026-01-01';
    const until = '2026-01-03';
    const sample: CheckRecord = {
      runId: 'example',
      target: 'fixture',
      startedAt: since,
      endedAt: '2026-01-02',
      validated: true,
      status: 'unchanged',
      retries: 0,
      authentication: 'not-required',
      baselineVersion: '1',
      evidenceId: 'sample',
      storageResult: 'ok',
      rejectedCandidates: 0,
      payload: { text: 'sample α' }
    };
    for (let i = 0; i < 70; i++) journal.record({ ...sample, evidenceId: String(i) });
    journal.record({ ...sample, target: 'other', evidenceId: 'other-target' });
    journal.record({ ...sample, endedAt: until, evidenceId: 'out-of-window' });
    await expect(exportReplayChecks(journal, since, until, file)).resolves.toBe(71);
    expect(journal.checkPage(since, until, 64, 'fixture').records).toHaveLength(6);
    expect(journal.checkPage(since, until, 0, 'other').records).toMatchObject([
      { evidenceId: 'other-target' }
    ]);
    const original = await readFile(file, 'utf8');
    expect(JSON.parse(original)).toEqual(journal.checks(since, until));

    const stalled = { checkPage: vi.fn(() => ({ cursor: 0, records: [sample] })) };
    await expect(exportReplayChecks(stalled, since, until, file)).rejects.toThrow('cursor');
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(await readdir(root)).toEqual(['checks.json']);
  } finally {
    journal.close();
    await unlink(file).catch(() => undefined);
    await rmdir(root);
  }
});
