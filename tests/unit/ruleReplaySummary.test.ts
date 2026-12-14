import { expect, it } from 'vitest';

import { createRuleReplaySummary } from '../../src/monitor/ruleReplaySummary.js';
import type { RuleDecision } from '../../src/monitor/rules.js';

const decision = (id: string, state: 'changed' | 'unchanged' | 'inconclusive'): RuleDecision => ({
  id,
  initial: false,
  rebaselined: false,
  valid: state !== 'inconclusive',
  confirmed: state !== 'inconclusive',
  changed: state === 'changed',
  active: state === 'changed'
});

it('distinguishes confirmed alert differences from added rules and missing evidence', () => {
  const audit = createRuleReplaySummary();
  audit.add(
    'fixture',
    [
      decision('suppressed', 'changed'),
      decision('added', 'unchanged'),
      decision('removed-rule', 'changed'),
      decision('missing', 'changed'),
      decision('unknown-before', 'inconclusive'),
      decision('both', 'changed')
    ],
    [
      decision('added', 'changed'),
      decision('suppressed', 'unchanged'),
      decision('new-rule', 'changed'),
      decision('missing', 'inconclusive'),
      decision('unknown-before', 'changed'),
      decision('both', 'changed')
    ]
  );
  expect(audit.result().totals).toEqual({
    rulePairs: 7,
    directlyComparable: 3,
    originalAlerts: 4,
    proposedAlerts: 4,
    bothAlert: 1,
    addedAlerts: 1,
    suppressedAlerts: 1,
    newRuleAlerts: 1,
    removedRuleAlerts: 1,
    originalAlertNowInconclusive: 1,
    proposedAlertWithInconclusiveOriginal: 1,
    originalInconclusive: 1,
    proposedInconclusive: 1
  });
  expect(audit.result().byTargetAndRule[0]).toMatchObject({
    target: 'fixture',
    rule: 'added',
    counts: { addedAlerts: 1 }
  });
});
