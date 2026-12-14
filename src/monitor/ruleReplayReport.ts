import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { open, rm } from 'node:fs/promises';

import { z } from 'zod';

import { ruleVersion } from './journal.js';
import { createRuleReplayer } from './replay.js';
import type { CheckPager } from './replayExport.js';
import { replayChecks, writeReplayFile } from './replayExport.js';
import { createRuleReplaySummary } from './ruleReplaySummary.js';
import type { MonitorRule, PageEvidence } from './rules.js';
import { ruleSchema } from './rules.js';

type ReadArchive = (evidenceId: string) => { bundle: unknown; expired: boolean };
type ReplayPayload = {
  id?: string;
  evidenceId?: string;
  captureEvidence?: PageEvidence;
  firstEvidence?: PageEvidence;
};
const archivedRules = z.object({ rules: ruleSchema.array() });

/** Process the archive once. Keep the two rolling baselines in memory but
 * stage the result arrays on disk to retain the existing JSON report shape. */
export async function writeRuleReplayReport(
  path: string,
  journal: CheckPager,
  since: string,
  until: string,
  proposed: MonitorRule[],
  readArchive: ReadArchive,
  options: { summaryOnly?: boolean; target?: string } = {}
) {
  const prefix = `${path}.${randomUUID()}`;
  const original = new ReplaySection(prefix, 'original');
  const proposal = new ReplaySection(prefix, 'proposed');
  const unavailable = new ReplaySection(prefix, 'unavailable');
  const sections = options.summaryOnly ? [] : [original, proposal, unavailable];
  const compareOriginal = createRuleReplayer();
  const compareProposal = createRuleReplayer(proposed);
  const summary = createRuleReplaySummary();
  let scanned = 0;
  let omittedWithoutCapture = 0;
  let evaluated = 0;
  let missing = 0;
  try {
    for (const section of sections) await section.open();
    for await (const check of replayChecks(journal, since, until, options.target)) {
      scanned++;
      const payload = check.payload as ReplayPayload | null;
      if (options.target !== undefined && payload?.id && payload.id !== options.target)
        throw new Error('Archived replay payload belongs to a different target');
      if (
        !payload?.id ||
        !payload.evidenceId ||
        !payload.captureEvidence ||
        !payload.firstEvidence
      ) {
        omittedWithoutCapture++;
        continue;
      }
      const archived = tryReadArchive(readArchive, payload.evidenceId);
      if ('reason' in archived) {
        if (!options.summaryOnly)
          await unavailable.append({ evidenceId: payload.evidenceId, reason: archived.reason });
        missing++;
        continue;
      }
      const entry = {
        target: payload.id,
        evidenceId: payload.evidenceId,
        firstEvidence: payload.firstEvidence,
        evidence: payload.captureEvidence,
        rules: archived.rules
      };
      const before = compareOriginal(entry);
      const after = compareProposal(entry);
      summary.add(payload.id, before.decisions, after.decisions);
      if (!options.summaryOnly) {
        await original.append(before);
        await proposal.append(after);
      }
      evaluated++;
    }
    for (const section of sections) await section.close();
    const result = {
      since,
      until,
      target: options.target ?? null,
      proposedRuleVersion: ruleVersion(proposed),
      scanned,
      evaluated,
      unavailable: missing,
      omittedWithoutCapture,
      ...summary.result()
    };
    await writeReplayFile(path, assembleSections(sections, result));
    return result;
  } finally {
    await Promise.all(sections.map((section) => section.dispose()));
  }
}

function tryReadArchive(
  read: ReadArchive,
  id: string
): { rules: MonitorRule[] } | { reason: string } {
  let archive;
  try {
    archive = read(id);
  } catch {
    return { reason: 'Archive unavailable; recapture required.' };
  }
  const definition = archivedRules.safeParse(archive.bundle);
  return archive.expired || !definition.success
    ? { reason: 'Archive expired or lacks rule definitions; recapture required.' }
    : { rules: definition.data.rules };
}

class ReplaySection {
  readonly path: string;
  private file: FileHandle | undefined;
  private opened = false;
  private first = true;

  constructor(
    prefix: string,
    readonly key: string
  ) {
    this.path = `${prefix}.${key}.tmp`;
  }

  async open() {
    this.file = await open(this.path, 'wx', 0o600);
    this.opened = true;
  }

  async append(value: unknown) {
    if (!this.file) throw new Error('Replay report section is not open');
    await this.file.writeFile((this.first ? '' : ',\n') + JSON.stringify(value));
    this.first = false;
  }

  async close() {
    await this.file?.close();
    this.file = undefined;
  }

  async dispose() {
    try {
      await this.close();
    } finally {
      if (this.opened) await rm(this.path, { force: true });
    }
  }
}

async function* assembleSections(
  sections: ReplaySection[],
  summary: unknown
): AsyncGenerator<Buffer | string> {
  yield '{\n';
  for (const [index, section] of sections.entries()) {
    yield (index ? ',\n' : '') + `"${section.key}": [\n`;
    for await (const bytes of createReadStream(section.path) as AsyncIterable<Buffer>) {
      yield bytes;
    }
    yield '\n]';
  }
  yield (sections.length ? ',\n' : '') + `"summary": ${JSON.stringify(summary, null, 2)}\n}\n`;
}
