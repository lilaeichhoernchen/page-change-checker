import type { RuleDecision } from './rules.js';

type Outcome = 'absent' | 'inconclusive' | 'change' | 'unchanged';

function outcome(decision: RuleDecision | undefined): Outcome {
  if (!decision) return 'absent';
  if (!decision.valid || !decision.confirmed) return 'inconclusive';
  return decision.changed ? 'change' : 'unchanged';
}

function emptyCounts() {
  return {
    rulePairs: 0,
    directlyComparable: 0,
    originalAlerts: 0,
    proposedAlerts: 0,
    bothAlert: 0,
    addedAlerts: 0,
    suppressedAlerts: 0,
    newRuleAlerts: 0,
    removedRuleAlerts: 0,
    originalAlertNowInconclusive: 0,
    proposedAlertWithInconclusiveOriginal: 0,
    originalInconclusive: 0,
    proposedInconclusive: 0
  };
}
type Counts = ReturnType<typeof emptyCounts>;

function tally(counts: Counts, before: Outcome, after: Outcome) {
  counts.rulePairs++;
  if (
    (before === 'change' || before === 'unchanged') &&
    (after === 'change' || after === 'unchanged')
  )
    counts.directlyComparable++;
  if (before === 'change') counts.originalAlerts++;
  if (after === 'change') counts.proposedAlerts++;
  if (before === 'inconclusive') counts.originalInconclusive++;
  if (after === 'inconclusive') counts.proposedInconclusive++;
  if (before === 'change' && after === 'change') counts.bothAlert++;
  if (before === 'unchanged' && after === 'change') counts.addedAlerts++;
  if (before === 'change' && after === 'unchanged') counts.suppressedAlerts++;
  if (before === 'absent' && after === 'change') counts.newRuleAlerts++;
  if (before === 'change' && after === 'absent') counts.removedRuleAlerts++;
  if (before === 'change' && after === 'inconclusive') counts.originalAlertNowInconclusive++;
  if (before === 'inconclusive' && after === 'change')
    counts.proposedAlertWithInconclusiveOriginal++;
}

/** Match by target and rule ID. An absent rule or missing evidence must not
 * be misrepresented as a validated unchanged outcome. */
export function createRuleReplaySummary() {
  const totals = emptyCounts();
  const rules = new Map<string, { target: string; rule: string; counts: Counts }>();
  return {
    add(target: string, original: RuleDecision[], proposed: RuleDecision[]) {
      const before = new Map(original.map((decision) => [decision.id, decision]));
      const after = new Map(proposed.map((decision) => [decision.id, decision]));
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        const key = JSON.stringify([target, id]);
        let row = rules.get(key);
        if (!row) {
          row = { target, rule: id, counts: emptyCounts() };
          rules.set(key, row);
        }
        const old = outcome(before.get(id)),
          next = outcome(after.get(id));
        tally(totals, old, next);
        tally(row.counts, old, next);
      }
    },
    result() {
      return {
        totals,
        byTargetAndRule: [...rules.values()].sort(
          (a, b) => a.target.localeCompare(b.target) || a.rule.localeCompare(b.rule)
        )
      };
    }
  };
}
