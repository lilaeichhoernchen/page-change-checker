import { mkdtemp, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import type { CheckRecord } from '../../src/monitor/journal.js';
import type { CheckPager } from '../../src/monitor/replayExport.js';
import { writeRuleReplayReport } from '../../src/monitor/ruleReplayReport.js';
import type { MonitorRule, PageEvidence } from '../../src/monitor/rules.js';

it('preserves ordered replay decisions and reports unavailable archives without replacing a good report on error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pcc-rule-replay-'));
  const file = join(root, 'report.json');
  const summaryPath = join(root, 'summary.json');
  const since = '2026-01-01';
  const until = '2026-02-01';
  const rule: MonitorRule = {
    id: 'text',
    kind: 'visibleTextSnapshot',
    selector: 'main',
    message: 'Changed'
  };
  const proposed: MonitorRule = { ...rule, selector: 'aside' };
  const check = (day: number, value: string): CheckRecord => {
    const make = (second: number): PageEvidence => ({
      finalUrl: 'https://example.test',
      title: 'Example',
      httpStatus: 200,
      authentication: 'validated',
      text: value,
      inputs: { text: { value } },
      at: `2026-01-0${day}T10:00:0${second}Z`
    });
    const firstEvidence = make(1);
    const captureEvidence = make(2);
    const evidenceId = `id-${day}`;
    return {
      runId: 'fixture',
      target: 'fixture',
      startedAt: firstEvidence.at,
      endedAt: captureEvidence.at,
      validated: true,
      status: 'unchanged',
      retries: 0,
      authentication: 'validated',
      baselineVersion: '1',
      evidenceId,
      storageResult: 'ok',
      rejectedCandidates: 0,
      payload: { id: 'fixture', evidenceId, firstEvidence, captureEvidence }
    };
  };
  const records = [
    check(1, 'α before'),
    check(2, 'β after'),
    check(3, 'missing'),
    check(4, 'expired')
  ];
  const archive = (id: string) => {
    if (id === 'id-3') throw new Error('Missing fixture');
    return { expired: id === 'id-4', bundle: { rules: [rule] } };
  };
  const journal: CheckPager = {
    checkPage: (_since, _until, cursor) => ({
      cursor: cursor + 1,
      records: records.slice(cursor, cursor + 1)
    })
  };
  try {
    await expect(
      writeRuleReplayReport(file, journal, since, until, [proposed], archive)
    ).resolves.toMatchObject({ scanned: 4, evaluated: 2, unavailable: 2 });
    const original = await readFile(file, 'utf8');
    const report = JSON.parse(original) as {
      original: { decisions: { changed: boolean; initial: boolean }[] }[];
      proposed: { decisions: { valid: boolean }[] }[];
      unavailable: { evidenceId: string; reason: string }[];
    };
    expect(report.original.map((row) => row.decisions[0])).toMatchObject([
      { initial: true, changed: false },
      { initial: false, changed: true }
    ]);
    expect(report.proposed.every((row) => !row.decisions[0].valid)).toBe(true);
    expect(report.unavailable.map((row) => row.evidenceId)).toEqual(['id-3', 'id-4']);
    const summary = await writeRuleReplayReport(
      summaryPath,
      journal,
      since,
      until,
      [proposed],
      archive,
      { summaryOnly: true }
    );
    expect(summary.totals).toMatchObject({
      originalAlerts: 1,
      proposedAlerts: 0,
      suppressedAlerts: 0,
      originalAlertNowInconclusive: 1
    });
    const compact = await readFile(summaryPath, 'utf8');
    expect(JSON.parse(compact)).toEqual({ summary });
    expect(compact).not.toContain('β after');
    expect(compact).not.toContain('id-3');
    const broken: CheckPager = {
      checkPage: (start, end, cursor) => {
        if (cursor === 1) throw new Error('Interrupted next page');
        return journal.checkPage(start, end, cursor);
      }
    };
    await expect(
      writeRuleReplayReport(file, broken, since, until, [proposed], archive)
    ).rejects.toThrow('Interrupted next page');
    expect(await readFile(file, 'utf8')).toBe(original);
    expect((await readdir(root)).sort()).toEqual(['report.json', 'summary.json']);
  } finally {
    await unlink(file).catch(() => undefined);
    await unlink(summaryPath).catch(() => undefined);
    await rmdir(root);
  }
});
