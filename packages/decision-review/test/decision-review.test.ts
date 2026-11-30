import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { claimSchema, compareTimestamps, conditionSchema, validPeriodSchema } from '@nmm/contracts';
import type { Claim, Condition, Decision, RecordRef, Scope, ValidPeriod } from '@nmm/contracts';
import {
  applyReviewAction,
  evaluateCondition,
  evaluateEscalation,
  reassignOnOwnerAccessLoss,
  reduceReviewLifecycle,
} from '../src/index.js';
import type { EvaluatableClaim } from '../src/index.js';

const scope: Scope = {
  level: 'project',
  companyId: '00000000-0000-4000-8000-000000000001',
  teamId: '00000000-0000-4000-8000-000000000003',
  projectId: '00000000-0000-4000-8000-000000000005',
};
const april: ValidPeriod = { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' };
const march: ValidPeriod = { start: '2026-03-01T00:00:00Z', end: '2026-04-01T00:00:00Z' };
const partialApril: ValidPeriod = { start: '2026-04-01T00:00:00Z', end: '2026-04-15T00:00:00Z' };

const baseCondition: Condition = {
  metric: 'qualified_inquiries',
  subject: 'campaign-a',
  operator: '>=',
  value: 10,
  units: 'count',
  period: april,
  aggregation: 'latest',
};

function makeDecision(condition?: Condition): Decision {
  return {
    id: randomUUID(),
    scope,
    revision: 1,
    recordedAt: '2026-05-01T09:00:00Z',
    owner: 'owner-alice',
    status: 'approved',
    action: 'Repeat Q2 campaign',
    ...(condition ? { condition } : {}),
    evidenceRefs: [{ id: '00000000-0000-4000-8000-000000000101', revision: 1 }],
    alternatives: ['Pause campaign'],
  };
}

function makeClaim(overrides: Partial<Extract<Claim, { type: string }>> & { sourceKind?: string } = {}): EvaluatableClaim {
  return {
    id: overrides.id ?? randomUUID(),
    scope,
    revision: overrides.revision ?? 1,
    type: overrides.type ?? 'outcome',
    metric: overrides.metric ?? 'qualified_inquiries',
    subject: overrides.subject ?? 'campaign-a',
    value: overrides.value ?? 12,
    units: overrides.units ?? 'count',
    validPeriod: overrides.validPeriod ?? april,
    recordedAt: overrides.recordedAt ?? '2026-05-01T09:00:00Z',
    author: overrides.author ?? {
      kind: 'system',
      subject: 'synthetic-reporter',
      assignmentId: '00000000-0000-4000-8000-000000000007',
    },
    trustStatus: overrides.trustStatus ?? 'confirmed',
    conflicted: overrides.conflicted ?? false,
    evidence: overrides.evidence ?? {
      id: '00000000-0000-4000-8000-000000000101',
      revision: overrides.revision ?? 1,
      locator: '$.value',
    },
    ...(overrides.supersedes ? { supersedes: overrides.supersedes } : {}),
    ...(overrides.sourceKind ? { sourceKind: overrides.sourceKind } : {}),
  };
}

describe('decision-review core scenarios', () => {
  it('a proposed alternative does not turn confirmed evidence into a decision conflict', () => {
    const confirmed = makeClaim({ value: 14, conflicted: true, sourceKind: 'system' });
    const proposed = makeClaim({ value: 99, trustStatus: 'proposed', conflicted: true, sourceKind: 'system',
      recordedAt: '2026-05-03T09:00:00Z', evidence: { id: randomUUID(), revision: 1, locator: '$.value' } });
    const evaluation = evaluateCondition(baseCondition, [confirmed, proposed], { sourcePrecedence: ['system'] });
    expect(evaluation).toMatchObject({ currentValue: 14, status: 'satisfied', conflicted: false, conflictingClaims: [] });
  });
  it('per-source selection prefers an older confirmed report over a newer proposed one, as storage does', () => {
    const evidence = { id: randomUUID(), revision: 1, locator: '$.value' };
    const confirmed = makeClaim({ value: 14, recordedAt: '2026-05-02T09:00:00Z', evidence });
    const proposed = makeClaim({ value: 9, trustStatus: 'proposed', recordedAt: '2026-05-08T09:00:00Z',
      evidence: { ...evidence, locator: '$.notes[0]' } });
    const evaluation = evaluateCondition(baseCondition, [proposed, confirmed]);
    expect(evaluation).toMatchObject({ status: 'satisfied', currentValue: 14, pendingPremises: [] });
  });
  it('T2: 12 -> 11 with minimum 10 keeps decision satisfied with no review', () => {
    const decision = makeDecision(baseCondition);
    const claimId = randomUUID();
    const rev1 = makeClaim({ id: claimId, revision: 1, value: 12, recordedAt: '2026-05-01T09:00:00Z' });
    const rev2 = makeClaim({
      id: claimId,
      revision: 2,
      value: 11,
      recordedAt: '2026-05-02T09:00:00Z',
      supersedes: { id: claimId, revision: 1 },
    });

    const evaluation = evaluateCondition(baseCondition, [rev1, rev2]);
    expect(evaluation.status).toBe('satisfied');
    expect(evaluation.currentValue).toBe(11);
    expect(evaluation.usedClaims).toEqual([{ id: claimId, revision: 2 }]);
    expect(evaluation.conflicted).toBe(false);

    const transition = reduceReviewLifecycle(decision, null, {
      triggeringRevision: rev2.evidence,
      recordedAt: rev2.recordedAt,
      trustStatus: 'confirmed',
      evaluation,
    }, []);
    expect(transition).toEqual({
      action: 'no-op',
      review: null,
      notifyOwner: false,
      pendingPremise: false,
      reason: 'condition_satisfied',
    });
    expect(decision.action).toBe('Repeat Q2 campaign');
    expect(decision.status).toBe('approved');
  });

  it('T3: correction to 9 opens one review; replaying the same revision twice is a no-op', () => {
    const decision = makeDecision(baseCondition);
    const claimId = randomUUID();
    const rev3 = makeClaim({
      id: claimId,
      revision: 3,
      value: 9,
      recordedAt: '2026-05-03T09:00:00Z',
      evidence: { id: '00000000-0000-4000-8000-000000000101', revision: 3, locator: '$.value' },
    });

    const evaluation = evaluateCondition(baseCondition, [rev3]);
    expect(evaluation.status).toBe('violated');
    expect(evaluation.currentValue).toBe(9);

    const first = reduceReviewLifecycle(decision, null, {
      triggeringRevision: rev3.evidence,
      recordedAt: rev3.recordedAt,
      trustStatus: 'confirmed',
      evaluation,
    }, []);
    expect(first.action).toBe('create');
    expect(first.notifyOwner).toBe(true);
    expect(first.review?.state).toBe('open');
    expect(first.review?.entries).toHaveLength(1);
    expect(first.review?.owner).toBe('owner-alice');

    const replay1 = reduceReviewLifecycle(decision, first.review, {
      triggeringRevision: rev3.evidence,
      recordedAt: rev3.recordedAt,
      trustStatus: 'confirmed',
      evaluation,
    }, [rev3.evidence]);
    const replay2 = reduceReviewLifecycle(decision, replay1.review, {
      triggeringRevision: rev3.evidence,
      recordedAt: rev3.recordedAt,
      trustStatus: 'confirmed',
      evaluation,
    }, [rev3.evidence]);
    expect(replay1.action).toBe('no-op');
    expect(replay1.notifyOwner).toBe(false);
    expect(replay2.action).toBe('no-op');
    expect(replay2.review?.entries).toHaveLength(1);
    expect(decision.action).toBe('Repeat Q2 campaign');
    expect(decision.status).toBe('approved');
  });

  it('T12: 9 -> 8 -> 12 accumulates two entries on one review then supersedes it (with review metadata), and unacknowledged review escalates', () => {
    const decision = makeDecision(baseCondition);
    const sourceId = '00000000-0000-4000-8000-000000000101';
    const claimId = randomUUID();

    const c9 = makeClaim({ id: claimId, revision: 3, value: 9, recordedAt: '2026-05-03T09:00:00Z', evidence: { id: sourceId, revision: 3, locator: '$.value' } });
    const t1 = reduceReviewLifecycle(decision, null, {
      triggeringRevision: c9.evidence,
      recordedAt: c9.recordedAt,
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, [c9]),
    }, [], { deadlineMs: 3_600_000 });
    expect(t1.action).toBe('create');

    const c8 = makeClaim({
      id: claimId,
      revision: 4,
      value: 8,
      recordedAt: '2026-05-04T09:00:00Z',
      supersedes: { id: claimId, revision: 3 },
      evidence: { id: sourceId, revision: 4, locator: '$.value' },
    });
    const t2 = reduceReviewLifecycle(decision, t1.review, {
      triggeringRevision: c8.evidence,
      recordedAt: c8.recordedAt,
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, [c9, c8]),
    }, [c9.evidence]);
    expect(t2.action).toBe('append');
    expect(t2.review?.id).toBe(t1.review?.id);
    expect(t2.review?.entries).toHaveLength(2);

    const escCfg = {
      topSupervisorAfterMs: 3_600_000,
      teamSupervisor: 'supervisor-bob',
      topSupervisor: 'director-carol',
    };
    expect(evaluateEscalation(t2.review!, '2026-05-03T09:30:00Z', escCfg)).toEqual({
      level: 0, role: 'owner', escalated: false, assignee: 'owner-alice',
    });
    expect(evaluateEscalation(t2.review!, '2026-05-03T10:15:00Z', escCfg)).toEqual({
      level: 1, role: 'team_supervisor', escalated: true, assignee: 'supervisor-bob',
    });
    expect(evaluateEscalation(t2.review!, '2026-05-03T11:15:00Z', escCfg)).toEqual({
      level: 2, role: 'top_supervisor', escalated: true, assignee: 'director-carol',
    });

    const acked = applyReviewAction(t2.review!, { type: 'acknowledge' });
    expect(evaluateEscalation(acked, '2026-05-03T12:00:00Z', escCfg)).toEqual({
      level: 0, role: 'owner', escalated: false, assignee: 'owner-alice',
    });

    const c12 = makeClaim({
      id: claimId,
      revision: 5,
      value: 12,
      recordedAt: '2026-05-05T09:00:00Z',
      supersedes: { id: claimId, revision: 4 },
      evidence: { id: sourceId, revision: 5, locator: '$.value' },
    });
    const t3 = reduceReviewLifecycle(decision, t2.review, {
      triggeringRevision: c12.evidence,
      recordedAt: c12.recordedAt,
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, [c9, c8, c12]),
    }, [c9.evidence, c8.evidence]);
    expect(t3.action).toBe('supersede');
    expect(t3.notifyOwner).toBe(true);
    expect(t3.review?.state).toBe('superseded');
    expect(t3.review?.entries).toHaveLength(2);
    // Defect 10: supersession reason and triggering revision stored on Review itself
    expect(t3.review?.supersededBy).toEqual({ id: sourceId, revision: 5 });
    expect(t3.review?.supersededReason).toBe('Premise returned within condition');
  });

  it('T10: late March report does not change April; conflicting April source is flagged and resolved by precedence', () => {
    const aprilSys = makeClaim({
      value: 14,
      validPeriod: april,
      recordedAt: '2026-05-02T09:00:00Z',
      sourceKind: 'campaign-system',
      evidence: { id: '00000000-0000-4000-8000-000000000103', revision: 1, locator: '$.value' },
    });
    const lateMarch = makeClaim({
      value: 8,
      validPeriod: march,
      recordedAt: '2026-05-05T09:00:00Z',
      sourceKind: 'campaign-system',
      evidence: { id: '00000000-0000-4000-8000-000000000104', revision: 1, locator: '$.value' },
    });

    const withoutConflict = evaluateCondition(baseCondition, [aprilSys, lateMarch], {
      sourcePrecedence: ['campaign-system', 'manual-report'],
    });
    expect(withoutConflict.status).toBe('satisfied');
    expect(withoutConflict.currentValue).toBe(14);
    expect(withoutConflict.conflicted).toBe(false);

    const conflictingApril = makeClaim({
      value: 13,
      validPeriod: april,
      recordedAt: '2026-05-06T09:00:00Z',
      sourceKind: 'manual-report',
      evidence: { id: '00000000-0000-4000-8000-000000000105', revision: 1, locator: '$.value' },
    });

    const evalSysFirst = evaluateCondition(baseCondition, [aprilSys, lateMarch, conflictingApril], {
      sourcePrecedence: ['campaign-system', 'manual-report'],
    });
    expect(evalSysFirst.status).toBe('satisfied');
    expect(evalSysFirst.currentValue).toBe(14);
    expect(evalSysFirst.conflicted).toBe(true);
    expect(evalSysFirst.conflictingClaims).toHaveLength(2);

    const evalManualFirst = evaluateCondition(baseCondition, [aprilSys, lateMarch, conflictingApril], {
      sourcePrecedence: ['manual-report', 'campaign-system'],
    });
    expect(evalManualFirst.currentValue).toBe(13);
    expect(evalManualFirst.conflicted).toBe(true);

    const decision = makeDecision(baseCondition);
    const conflictReview = reduceReviewLifecycle(decision, null, {
      triggeringRevision: conflictingApril.evidence,
      recordedAt: conflictingApril.recordedAt,
      trustStatus: 'confirmed',
      evaluation: evalSysFirst,
    }, []);
    expect(conflictReview.action).toBe('create');
    expect(conflictReview.review?.entries[0]?.reason).toContain('Conflicting');
  });

  it('unit mismatch and period mismatch yield not_evaluable and open a review asking for owner judgment', () => {
    const decision = makeDecision(baseCondition);
    const wrongUnit = makeClaim({ units: 'percent', value: 50 });
    const unitEval = evaluateCondition(baseCondition, [wrongUnit]);
    expect(unitEval.status).toBe('not_evaluable');
    expect(unitEval.reason).toBe('unit_mismatch');

    const reviewFromMismatch = reduceReviewLifecycle(decision, null, {
      triggeringRevision: wrongUnit.evidence,
      recordedAt: wrongUnit.recordedAt,
      trustStatus: 'confirmed',
      evaluation: unitEval,
    }, []);
    expect(reviewFromMismatch.action).toBe('create');
    expect(reviewFromMismatch.review?.entries[0]?.reason).toContain('owner judgment');

    const marchOnly = makeClaim({ validPeriod: march, value: 8 });
    const periodEval = evaluateCondition(baseCondition, [marchOnly]);
    expect(periodEval.status).toBe('not_evaluable');
    expect(periodEval.reason).toBe('period_mismatch');
  });
});

describe('review defect regressions and policy rules', () => {
  it('Defect 1: confirmed 12 + proposed 9 (min 10) yields pending premise only, not a conflict review', () => {
    const decision = makeDecision(baseCondition);
    const confirmed12 = makeClaim({
      value: 12,
      trustStatus: 'confirmed',
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: '00000000-0000-4000-8000-000000000101', revision: 1, locator: '$.value' },
    });
    const proposed9 = makeClaim({
      value: 9,
      trustStatus: 'proposed',
      recordedAt: '2026-05-02T09:00:00Z',
      author: { kind: 'agent', subject: 'hermes-worker', assignmentId: '00000000-0000-4000-8000-000000000008' },
      evidence: { id: '00000000-0000-4000-8000-000000000107', revision: 1, locator: '$.value' },
    });

    const evaluation = evaluateCondition(baseCondition, [confirmed12, proposed9]);
    expect(evaluation.status).toBe('satisfied');
    expect(evaluation.currentValue).toBe(12);
    expect(evaluation.conflicted).toBe(false);
    expect(evaluation.conflictingClaims).toEqual([]);
    expect(evaluation.pendingPremises).toHaveLength(1);
    expect(evaluation.pendingPremises[0]?.value).toBe(9);

    const transition = reduceReviewLifecycle(decision, null, {
      triggeringRevision: proposed9.evidence,
      recordedAt: proposed9.recordedAt,
      trustStatus: 'proposed',
      evaluation,
    }, []);
    expect(transition).toEqual({
      action: 'no-op',
      review: null,
      notifyOwner: false,
      pendingPremise: true,
      reason: 'proposed_claim_cannot_trigger_review',
    });
  });

  it('Decision E: replaying a resolved review, then replaying again with the returned review and same history is a no-op both times', () => {
    const decision = makeDecision(baseCondition);
    const sourceId = '00000000-0000-4000-8000-000000000101';
    const claimId = randomUUID();
    const rev3 = makeClaim({ id: claimId, revision: 3, value: 9, evidence: { id: sourceId, revision: 3, locator: '$.value' } });
    const eval9 = evaluateCondition(baseCondition, [rev3]);

    const history: RecordRef[] = [];
    const created = reduceReviewLifecycle(decision, null, {
      triggeringRevision: rev3.evidence,
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: eval9,
    }, history);
    expect(created.action).toBe('create');
    history.push({ id: rev3.evidence.id, revision: rev3.evidence.revision });

    const resolved = applyReviewAction(created.review!, { type: 'resolve', outcome: 'revise' });

    const replay1 = reduceReviewLifecycle(decision, resolved, {
      triggeringRevision: rev3.evidence,
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: eval9,
    }, history);
    expect(replay1.action).toBe('no-op');
    expect(replay1.review).toBeNull();
    expect(replay1.reason).toBe('duplicate_triggering_revision');

    const replay2 = reduceReviewLifecycle(decision, replay1.review, {
      triggeringRevision: rev3.evidence,
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: eval9,
    }, history);
    expect(replay2.action).toBe('no-op');
    expect(replay2.review).toBeNull();
    expect(replay2.reason).toBe('duplicate_triggering_revision');

    expect(() =>
      reduceReviewLifecycle(
        decision,
        null,
        {
          triggeringRevision: rev3.evidence,
          recordedAt: '2026-05-03T09:00:00Z',
          trustStatus: 'confirmed',
          evaluation: eval9,
        },
        undefined as unknown as RecordRef[],
      ),
    ).toThrow('historicalTriggeringRevisions is required');
  });

  it('Defect 3: April 12 superseded by March or partial-April correction does not remain current for April', () => {
    const aprilId = randomUUID();
    const april12 = makeClaim({
      id: aprilId,
      revision: 1,
      value: 12,
      validPeriod: april,
      recordedAt: '2026-05-01T09:00:00Z',
    });
    const marchCorrection = makeClaim({
      id: randomUUID(),
      revision: 1,
      value: 12,
      validPeriod: march,
      recordedAt: '2026-05-02T09:00:00Z',
      supersedes: { id: aprilId, revision: 1 },
    });
    const partialAprilCorrection = makeClaim({
      id: randomUUID(),
      revision: 1,
      value: 12,
      validPeriod: partialApril,
      recordedAt: '2026-05-02T09:00:00Z',
      supersedes: { id: aprilId, revision: 1 },
    });

    const evalMarch = evaluateCondition(baseCondition, [april12, marchCorrection]);
    expect(evalMarch.status).toBe('not_evaluable');
    expect(evalMarch.reason).toBe('period_mismatch');
    expect(evalMarch.usedClaims).toEqual([]);

    const evalPartial = evaluateCondition(baseCondition, [april12, partialAprilCorrection]);
    expect(evalPartial.status).toBe('not_evaluable');
    expect(evalPartial.reason).toBe('period_mismatch');
    expect(evalPartial.usedClaims).toEqual([]);
  });

  it('Decision A: absent and latest select one value; every other aggregation is unsupported in M1', () => {
    const c1 = makeClaim({
      value: 6,
      evidence: { id: '00000000-0000-4000-8000-000000000101', revision: 1, locator: '$.value' },
    });
    const c2 = makeClaim({
      value: 5,
      evidence: { id: '00000000-0000-4000-8000-000000000102', revision: 1, locator: '$.value' },
    });

    const sumCondition: Condition = { ...baseCondition, aggregation: 'sum', value: 10 };
    const sumEval = evaluateCondition(sumCondition, [c1, c2]);
    expect(sumEval).toEqual({
      status: 'not_evaluable',
      reason: 'aggregation_unsupported_in_m1',
      usedClaims: [],
      premiseClaims: [{ id: c1.id, revision: c1.revision }, { id: c2.id, revision: c2.revision }].sort((a, b) => a.id.localeCompare(b.id)),
      conflicted: false,
      conflictingClaims: [],
      pendingPremises: [],
    });

    const unsupportedCondition: Condition = { ...baseCondition, aggregation: 'weighted_p95' };
    const unsupportedEval = evaluateCondition(unsupportedCondition, [c1, c2]);
    expect(unsupportedEval.status).toBe('not_evaluable');
    expect(unsupportedEval.reason).toBe('aggregation_unsupported_in_m1');

    const { aggregation: _aggregation, ...absentAggregation } = baseCondition;
    const parsed = conditionSchema.parse(absentAggregation);
    expect(evaluateCondition(parsed, [c1, c2])).toEqual(evaluateCondition(baseCondition, [c1, c2]));
    expect(evaluateCondition(parsed, [c1, c2]).status).toBe('violated');
  });

  it('Defect 5: revision 1 = 12 followed by revision 2 redaction tombstone ends lineage -> not_evaluable', () => {
    const claimId = randomUUID();
    const rev1 = makeClaim({ id: claimId, revision: 1, value: 12 });
    const rev2Redacted: Claim = {
      id: claimId,
      scope,
      revision: 2,
      hash: 'sha256-tombstone',
      reason: 'Synthetic secret removed',
      redactedBy: 'admin',
      redactedAt: '2026-05-02T09:00:00Z',
    };

    const evaluation = evaluateCondition(baseCondition, [rev1, rev2Redacted]);
    expect(evaluation.status).toBe('not_evaluable');
    expect(evaluation.reason).toBe('no_confirmed_value');
    expect(evaluation.usedClaims).toEqual([]);
  });

  it('Defect 6: uppercase triggeringRevision UUID returns no-op instead of throwing duplicate error', () => {
    const decision = makeDecision(baseCondition);
    const sourceId = '00000000-0000-4000-8000-000000000101';
    const c9 = makeClaim({ value: 9, evidence: { id: sourceId, revision: 3, locator: '$.value' } });
    const created = reduceReviewLifecycle(decision, null, {
      triggeringRevision: { id: sourceId, revision: 3 },
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, [c9]),
    }, []);

    const upperReplay = reduceReviewLifecycle(decision, created.review, {
      triggeringRevision: { id: sourceId.toUpperCase(), revision: 3 },
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, [c9]),
    }, []);
    expect(upperReplay.action).toBe('no-op');
    expect(upperReplay.reason).toBe('duplicate_triggering_revision');
  });

  it('Defect 7: one source reporting 12 (rev 1) and 11 (rev 2) under different claim IDs is not a conflict', () => {
    const sourceId = '00000000-0000-4000-8000-000000000101';
    const claimA = makeClaim({
      id: randomUUID(),
      revision: 1,
      value: 12,
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: sourceId, revision: 1, locator: '$.value' },
    });
    const claimB = makeClaim({
      id: randomUUID(),
      revision: 1,
      value: 11,
      recordedAt: '2026-05-02T09:00:00Z',
      evidence: { id: sourceId, revision: 2, locator: '$.value' },
    });

    const evaluation = evaluateCondition(baseCondition, [claimA, claimB]);
    expect(evaluation.status).toBe('satisfied');
    expect(evaluation.currentValue).toBe(11);
    expect(evaluation.conflicted).toBe(false);
    expect(evaluation.conflictingClaims).toEqual([]);
  });

  it('Defect 8: deterministic tie-breaker independent of input order and sub-millisecond precision', () => {
    const idLow = '00000000-0000-4000-8000-000000000201';
    const idHigh = '00000000-0000-4000-8000-000000000202';
    const src1 = '00000000-0000-4000-8000-000000000301';
    const src2 = '00000000-0000-4000-8000-000000000302';

    const tie12 = makeClaim({
      id: idLow,
      value: 12,
      recordedAt: '2026-05-01T09:00:00.000001Z',
      evidence: { id: src1, revision: 1, locator: '$.value' },
    });
    const tie9 = makeClaim({
      id: idHigh,
      value: 9,
      recordedAt: '2026-05-01T09:00:00.000001Z',
      evidence: { id: src2, revision: 1, locator: '$.value' },
    });

    const orderA = evaluateCondition(baseCondition, [tie12, tie9]);
    const orderB = evaluateCondition(baseCondition, [tie9, tie12]);
    expect(orderA.currentValue).toBe(12);
    expect(orderB.currentValue).toBe(12);
    expect(orderA.usedClaims).toEqual([{ id: idLow, revision: 1 }]);
    expect(orderB.usedClaims).toEqual([{ id: idLow, revision: 1 }]);

    // Sub-millisecond ordering: .000002Z > .000001Z even though both truncate to identical ms
    const newerSubMs = makeClaim({
      id: idHigh,
      value: 9,
      recordedAt: '2026-05-01T09:00:00.000002Z',
      evidence: { id: src2, revision: 1, locator: '$.value' },
    });
    const subMsA = evaluateCondition(baseCondition, [tie12, newerSubMs]);
    const subMsB = evaluateCondition(baseCondition, [newerSubMs, tie12]);
    expect(subMsA.currentValue).toBe(9);
    expect(subMsB.currentValue).toBe(9);
  });

  it('Defect 9: rejects open review from another decision or mismatched condition', () => {
    const decision = makeDecision(baseCondition);
    const otherDecision = makeDecision(baseCondition);
    const c9 = makeClaim({ value: 9, evidence: { id: '00000000-0000-4000-8000-000000000101', revision: 3, locator: '$.value' } });
    const eval9 = evaluateCondition(baseCondition, [c9]);

    const foreignReview = reduceReviewLifecycle(otherDecision, null, {
      triggeringRevision: { id: c9.evidence.id, revision: 3 },
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: eval9,
    }, []).review!;

    expect(() =>
      reduceReviewLifecycle(decision, foreignReview, {
        triggeringRevision: { id: c9.evidence.id, revision: 4 },
        recordedAt: '2026-05-04T09:00:00Z',
        trustStatus: 'confirmed',
        evaluation: eval9,
      }, []),
    ).toThrow('Review belongs to a different decision');

    const diffConditionDecision = makeDecision({ ...baseCondition, value: 20 });
    const reviewOn10 = reduceReviewLifecycle(decision, null, {
      triggeringRevision: { id: c9.evidence.id, revision: 3 },
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: eval9,
    }, []).review!;

    expect(() =>
      reduceReviewLifecycle({ ...diffConditionDecision, id: decision.id }, reviewOn10, {
        triggeringRevision: { id: c9.evidence.id, revision: 4 },
        recordedAt: '2026-05-04T09:00:00Z',
        trustStatus: 'confirmed',
        evaluation: eval9,
      }, []),
    ).toThrow('Review condition does not match decision condition');
  });

  it('Policies: numeric == uses 1e-9 relative tolerance, inverted between is not_evaluable, and owner reassignment scopes to the decision', () => {
    const eqCondition: Condition = { ...baseCondition, operator: '==', value: 10 };
    const withinTol = makeClaim({ value: 10 + 5e-9 });
    const outsideTol = makeClaim({ value: 10 + 5e-8 });
    expect(evaluateCondition(eqCondition, [withinTol]).status).toBe('satisfied');
    expect(evaluateCondition(eqCondition, [outsideTol]).status).toBe('violated');

    const invertedBetween: Condition = { ...baseCondition, operator: 'between', value: [20, 10] };
    const invEval = evaluateCondition(invertedBetween, [makeClaim({ value: 15 })]);
    expect(invEval.status).toBe('not_evaluable');
    expect(invEval.reason).toBe('invalid_condition');

    const d1 = makeDecision(undefined);
    const d2 = makeDecision(undefined);
    const r1 = reduceReviewLifecycle(d1, null, {
      triggeringRevision: { id: '00000000-0000-4000-8000-000000000110', revision: 1 },
      recordedAt: '2026-05-02T09:00:00Z',
      trustStatus: 'confirmed',
      materialChange: true,
    }, []).review!;
    const r2 = reduceReviewLifecycle(d2, null, {
      triggeringRevision: { id: '00000000-0000-4000-8000-000000000111', revision: 1 },
      recordedAt: '2026-05-02T09:00:00Z',
      trustStatus: 'confirmed',
      materialChange: true,
    }, []).review!;

    const reassigned = reassignOnOwnerAccessLoss({
      decision: d1,
      reviews: [r1, r2],
      ownerHasAccess: false,
      teamSupervisor: 'supervisor-bob',
    });
    expect(reassigned.decision.owner).toBe('supervisor-bob');
    expect(reassigned.reviews.find(review => review.id === r1.id)?.owner).toBe('supervisor-bob');
    expect(reassigned.reviews.find(review => review.id === r2.id)?.owner).toBe('owner-alice');
  });

  it('Decision B: same source, locator, timestamp and revision with values 12 and 9 yields identical result under input reversal', () => {
    const sourceId = '00000000-0000-4000-8000-000000000401';
    const claimLowId = makeClaim({
      id: '00000000-0000-4000-8000-000000000501',
      revision: 1,
      value: 12,
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: sourceId, revision: 1, locator: '$.value' },
    });
    const claimHighId = makeClaim({
      id: '00000000-0000-4000-8000-000000000502',
      revision: 1,
      value: 9,
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: sourceId, revision: 1, locator: '$.value' },
    });

    const forward = evaluateCondition(baseCondition, [claimLowId, claimHighId]);
    const reversed = evaluateCondition(baseCondition, [claimHighId, claimLowId]);
    expect(forward).toEqual(reversed);
    expect(forward.currentValue).toBe(12);
    expect(forward.conflicted).toBe(false);
  });

  it('Decision B: same source reporting 12 at $.value then 11 at $.count yields current 11 and not conflicted', () => {
    const sourceId = '00000000-0000-4000-8000-000000000402';
    const earlier = makeClaim({
      value: 12,
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: sourceId, revision: 1, locator: '$.value' },
    });
    const later = makeClaim({
      value: 11,
      recordedAt: '2026-05-02T09:00:00Z',
      evidence: { id: sourceId, revision: 2, locator: '$.count' },
    });

    const evaluation = evaluateCondition(baseCondition, [earlier, later]);
    expect(evaluation.status).toBe('satisfied');
    expect(evaluation.currentValue).toBe(11);
    expect(evaluation.conflicted).toBe(false);
    expect(evaluation.conflictingClaims).toEqual([]);
  });

  it('Decision C: existing review period starting 00:00:00Z vs condition starting 00:00:00.000001Z is rejected as a different condition', () => {
    const condZero: Condition = {
      ...baseCondition,
      period: { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' },
    };
    const condMicro: Condition = {
      ...baseCondition,
      period: { start: '2026-04-01T00:00:00.000001Z', end: '2026-05-01T00:00:00Z' },
    };
    const decisionZero = makeDecision(condZero);
    const decisionMicro = { ...makeDecision(condMicro), id: decisionZero.id };
    const claim9 = makeClaim({
      value: 9,
      validPeriod: condZero.period,
      evidence: { id: '00000000-0000-4000-8000-000000000101', revision: 1, locator: '$.value' },
    });
    const reviewZero = reduceReviewLifecycle(decisionZero, null, {
      triggeringRevision: claim9.evidence,
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(condZero, [claim9]),
    }, []).review!;

    expect(() =>
      reduceReviewLifecycle(decisionMicro, reviewZero, {
        triggeringRevision: { id: claim9.evidence.id, revision: 2 },
        recordedAt: '2026-05-04T09:00:00Z',
        trustStatus: 'confirmed',
        evaluation: evaluateCondition(condMicro, [claim9]),
      }, []),
    ).toThrow('Review condition does not match decision condition');
  });

  it('Decision C: comparator orders .000002+0530 versus .000001Z correctly in contracts and evaluator', () => {
    const plus0530 = '2026-05-01T14:30:00.000002+0530';
    const utcMicro1 = '2026-05-01T09:00:00.000001Z';
    expect(compareTimestamps(plus0530, utcMicro1)).toBe(1);

    const claimPlus0530 = makeClaim({
      value: 14,
      recordedAt: plus0530,
      evidence: { id: '00000000-0000-4000-8000-000000000403', revision: 1, locator: '$.value' },
    });
    const claimUtc = makeClaim({
      value: 12,
      recordedAt: utcMicro1,
      evidence: { id: '00000000-0000-4000-8000-000000000404', revision: 1, locator: '$.value' },
    });

    const evalForward = evaluateCondition(baseCondition, [claimUtc, claimPlus0530]);
    const evalReversed = evaluateCondition(baseCondition, [claimPlus0530, claimUtc]);
    expect(evalForward.currentValue).toBe(14);
    expect(evalReversed.currentValue).toBe(14);
  });

  it('Decision D: proposed revision 2 plus its tombstone with older confirmed history yields no pending premise', () => {
    const proposalId = randomUUID();
    const olderConfirmedSameLineage = makeClaim({
      id: proposalId,
      revision: 1,
      value: 12,
      trustStatus: 'confirmed',
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: '00000000-0000-4000-8000-000000000405', revision: 1, locator: '$.value' },
    });
    const proposedRev2 = makeClaim({
      id: proposalId,
      revision: 2,
      value: 9,
      trustStatus: 'proposed',
      recordedAt: '2026-05-02T09:00:00Z',
      evidence: { id: '00000000-0000-4000-8000-000000000405', revision: 2, locator: '$.value' },
    });
    const tombstoneRev2: Claim = {
      id: proposalId,
      scope,
      revision: 2,
      hash: 'sha256-redacted-proposal',
      reason: 'Synthetic secret redacted from proposal',
      redactedBy: 'admin',
      redactedAt: '2026-05-02T10:00:00Z',
    };

    const evalSameLineage = evaluateCondition(baseCondition, [olderConfirmedSameLineage, proposedRev2, tombstoneRev2]);
    expect(evalSameLineage.pendingPremises).toEqual([]);
    expect(evalSameLineage.status).toBe('not_evaluable');
    expect(evalSameLineage.reason).toBe('no_confirmed_value');

    // Also when another unrelated confirmed claim exists alongside the redacted proposal lineage
    const independentConfirmed = makeClaim({
      value: 15,
      trustStatus: 'confirmed',
      recordedAt: '2026-05-01T09:00:00Z',
      evidence: { id: '00000000-0000-4000-8000-000000000406', revision: 1, locator: '$.value' },
    });
    const evalWithSeparateConfirmed = evaluateCondition(baseCondition, [independentConfirmed, proposedRev2, tombstoneRev2]);
    expect(evalWithSeparateConfirmed.status).toBe('satisfied');
    expect(evalWithSeparateConfirmed.currentValue).toBe(15);
    expect(evalWithSeparateConfirmed.pendingPremises).toEqual([]);
  });
});

describe('independent re-check regressions', () => {
  it('treats omitted and latest aggregation as the same review condition', () => {
    const { aggregation: _aggregation, ...condition } = baseCondition;
    const decision = makeDecision(baseCondition);
    const claim = makeClaim({ value: 9 });
    const trigger = {
      triggeringRevision: { id: claim.id, revision: 1 },
      recordedAt: claim.recordedAt,
      trustStatus: 'confirmed' as const,
      evaluation: evaluateCondition(baseCondition, [claim]),
    };
    const review = reduceReviewLifecycle(decision, null, trigger, []).review!;
    expect(reduceReviewLifecycle({ ...decision, condition }, review, {
      ...trigger, triggeringRevision: { id: claim.id, revision: 2 },
    }, []).action).toBe('append');
  });

  it('redacts transitive supersession lineage in both directions across trust statuses and cycles', () => {
    const a = makeClaim({ value: 12 });
    const b = makeClaim({ value: 9, supersedes: { id: a.id, revision: 1 } });
    const c = makeClaim({ value: 8, trustStatus: 'rejected', supersedes: { id: b.id, revision: 1 } });
    const d = makeClaim({ value: 7, trustStatus: 'proposed', supersedes: { id: c.id, revision: 1 } });
    const cycle = { ...a, supersedes: { id: d.id, revision: 1 } };
    const tombstone = {
      id: b.id, scope, revision: 2, hash: 'hash', reason: 'redacted',
      redactedBy: 'owner', redactedAt: '2026-05-03T00:00:00Z',
    };
    const independent = makeClaim({ value: 15, evidence: { id: randomUUID(), revision: 1, locator: '$.value' } });
    expect(evaluateCondition(baseCondition, [a, b, c, d, tombstone])).toMatchObject({
      status: 'not_evaluable', reason: 'no_confirmed_value', usedClaims: [], pendingPremises: [],
    });
    expect(evaluateCondition(baseCondition, [cycle, b, c, d, tombstone, independent]))
      .toEqual(evaluateCondition(baseCondition, [independent]));
    const redactedCorrection = claimSchema.parse({ ...tombstone, revision: 1, supersedes: { id: a.id, revision: 1 } });
    expect(evaluateCondition(baseCondition, [a, redactedCorrection, c, d]))
      .toMatchObject({ status: 'not_evaluable', reason: 'no_confirmed_value', pendingPremises: [] });
  });

  it('accepts contract timestamps without seconds in periods and claim recency', () => {
    const period = validPeriodSchema.parse({ start: '2026-04-01T00:00Z', end: '2026-05-01T05:30+0530' });
    const older = makeClaim({ value: 12, recordedAt: '2026-05-01T23:59:59Z' });
    const newer = claimSchema.parse(makeClaim({ value: 9, validPeriod: period, recordedAt: '2026-05-02T00:00Z' }));
    expect(evaluateCondition(baseCondition, [older, newer])).toMatchObject({ status: 'violated', currentValue: 9 });
  });

  it('reports invalid evaluation timestamps structurally even for a single claim', () => {
    const invalid = makeClaim({ recordedAt: '2026-05-02T99:00Z' });
    expect(evaluateCondition(baseCondition, [invalid])).toMatchObject({
      status: 'not_evaluable', reason: 'invalid_timestamp', usedClaims: [],
    });
    expect(evaluateCondition(baseCondition, [makeClaim(), invalid])).toMatchObject({
      status: 'not_evaluable', reason: 'invalid_timestamp',
    });
    expect(evaluateCondition({ ...baseCondition, period: { ...april, start: 'invalid' } }, []))
      .toMatchObject({ status: 'not_evaluable', reason: 'invalid_timestamp' });
    expect(validPeriodSchema.safeParse({ start: '2026-04-01T00:00+99:99', end: april.end }).success).toBe(false);
  });

  it('preserves every fractional digit across deadline arithmetic and UTC rollover', () => {
    const review = reduceReviewLifecycle(makeDecision(), null, {
      triggeringRevision: { id: randomUUID(), revision: 1 },
      recordedAt: '2026-05-02T05:29:59.9990000009+0530',
      trustStatus: 'confirmed', materialChange: true,
    }, [], { deadlineMs: 1 }).review!;
    expect(review.deadline).toBe('2026-05-02T00:00:00.0000000009Z');
  });

  it('escalates to top supervisor only at the full-precision deadline plus delay', () => {
    const review = reduceReviewLifecycle(makeDecision(), null, {
      triggeringRevision: { id: randomUUID(), revision: 1 },
      recordedAt: '2026-05-02T00:00:00Z',
      trustStatus: 'confirmed', materialChange: true,
    }, []).review!;
    const precise = { ...review, deadline: '2026-05-02T00:00:00.0000000009Z' };
    const config = { topSupervisorAfterMs: 1 };
    expect(evaluateEscalation(precise, '2026-05-02T00:00:00.0000000008Z', config).level).toBe(0);
    expect(evaluateEscalation(precise, '2026-05-02T00:00:00.0010000008Z', config).level).toBe(1);
    expect(evaluateEscalation(precise, '2026-05-02T00:00:00.0010000009Z', config).level).toBe(2);
  });

  it('returns identical complete evaluation for every permutation of mixed inputs', () => {
    const makeDistinct = (value: number, trustStatus: 'confirmed' | 'proposed', recordedAt: string) =>
      makeClaim({ value, trustStatus, recordedAt, evidence: { id: randomUUID(), revision: 1, locator: '$.value' } });
    const claims = [
      makeDistinct(12, 'confirmed', '2026-05-01T00:00:00Z'),
      makeDistinct(11, 'confirmed', '2026-05-02T00:00:00Z'),
      makeDistinct(8, 'proposed', '2026-05-01T00:00:00Z'),
      makeDistinct(9, 'proposed', '2026-05-03T00:00:00Z'),
    ];
    const expected = evaluateCondition(baseCondition, claims);
    expect(expected.usedClaims).toHaveLength(1);
    expect(expected.conflictingClaims).toHaveLength(2);
    expect(expected.pendingPremises).toHaveLength(2);
    function permutations<T>(items: readonly T[]): T[][] {
      if (items.length === 0) return [[]];
      return items.flatMap((item, index) =>
        permutations(items.filter((_, i) => i !== index)).map(rest => [item, ...rest]));
    }
    for (const permutation of permutations(claims)) {
      expect(evaluateCondition(baseCondition, permutation)).toEqual(expected);
    }
    expect(expected.pendingPremises.map(premise => premise.value)).toEqual([9, 8]);

    const decision = makeDecision();
    const unrelated = makeDecision();
    const reviews = [decision, decision, unrelated].map((owner, index) => reduceReviewLifecycle(owner, null, {
      triggeringRevision: { id: randomUUID(), revision: 1 },
      recordedAt: '2026-05-02T00:00:00Z', trustStatus: 'confirmed', materialChange: true,
    }, [], { newReviewId: () => '00000000-0000-4000-8000-00000000000' + (3 - index) }).review!);
    for (const ownerHasAccess of [false, true]) {
      const options = { decision, ownerHasAccess, teamSupervisor: 'supervisor-bob' };
      const ordered = reassignOnOwnerAccessLoss({ ...options, reviews });
      expect(ordered.reviews.map(review => review.id)).toEqual(reviews.map(review => review.id).sort());
      for (const permutation of permutations(reviews)) {
        expect(reassignOnOwnerAccessLoss({ ...options, reviews: permutation })).toEqual(ordered);
      }
    }
  });

  it('treats equivalent UTC and offset/fractional period timestamps as the same review condition', () => {
    const decision = makeDecision({
      ...baseCondition,
      period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' },
    });
    const claim = makeClaim({ value: 9, validPeriod: decision.condition!.period });
    const triggerRef = claim.evidence;
    const evaluation = evaluateCondition(decision.condition!, [claim]);
    const review = reduceReviewLifecycle(decision, null, {
      triggeringRevision: triggerRef,
      recordedAt: '2026-11-02T00:00:00Z',
      trustStatus: 'confirmed',
      evaluation,
    }, []).review!;

    const revisedDecision: Decision = {
      ...decision,
      revision: 2,
      condition: {
        ...decision.condition!,
        period: { start: '2026-11-01T05:30:00+05:30', end: '2026-12-01T00:00:00.000Z' },
      },
    };
    const replay = reduceReviewLifecycle(revisedDecision, review, {
      triggeringRevision: triggerRef,
      recordedAt: '2026-11-02T00:00:00Z',
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(revisedDecision.condition!, [claim]),
    }, [triggerRef]);
    expect(replay.action).toBe('no-op');
    expect(replay.review?.id).toBe(review.id);
  });

  it('counts supersession triggers in replay history so replaying 9, 12, 8 twice in shuffled order leaves review 8 open', () => {
    const decision = makeDecision(baseCondition);
    const sourceId = '00000000-0000-4000-8000-000000000101';
    const claimId = randomUUID();
    const r9 = makeClaim({ id: claimId, revision: 1, value: 9, recordedAt: '2026-05-03T09:00:00Z', evidence: { id: sourceId, revision: 1, locator: '$.value' } });
    const r12 = makeClaim({ id: claimId, revision: 2, value: 12, recordedAt: '2026-05-04T09:00:00Z', supersedes: { id: claimId, revision: 1 }, evidence: { id: sourceId, revision: 2, locator: '$.value' } });
    const r8 = makeClaim({ id: claimId, revision: 3, value: 8, recordedAt: '2026-05-05T09:00:00Z', supersedes: { id: claimId, revision: 2 }, evidence: { id: sourceId, revision: 3, locator: '$.value' } });

    const trig9 = { triggeringRevision: r9.evidence, recordedAt: r9.recordedAt, trustStatus: 'confirmed' as const, evaluation: evaluateCondition(baseCondition, [r9]) };
    const trig12 = { triggeringRevision: r12.evidence, recordedAt: r12.recordedAt, trustStatus: 'confirmed' as const, evaluation: evaluateCondition(baseCondition, [r9, r12]) };
    const trig8 = { triggeringRevision: r8.evidence, recordedAt: r8.recordedAt, trustStatus: 'confirmed' as const, evaluation: evaluateCondition(baseCondition, [r9, r12, r8]) };

    const history: RecordRef[] = [];
    const created1 = reduceReviewLifecycle(decision, null, trig9, history);
    expect(created1.action).toBe('create');
    history.push(r9.evidence);

    const superseded1 = reduceReviewLifecycle(decision, created1.review, trig12, history);
    expect(superseded1.action).toBe('supersede');
    expect(superseded1.review?.supersededBy).toEqual({ id: r12.evidence.id, revision: r12.evidence.revision });
    history.push(r12.evidence);

    const created2 = reduceReviewLifecycle(decision, null, trig8, history);
    expect(created2.action).toBe('create');
    history.push(r8.evidence);

    let active = created2.review!;
    for (const replayTrigger of [trig12, trig8, trig9, trig12, trig9, trig8]) {
      const transition = reduceReviewLifecycle(decision, active, replayTrigger, history);
      expect(transition.action).toBe('no-op');
      expect(transition.reason).toBe('duplicate_triggering_revision');
      expect(transition.review).toEqual(active);
      active = transition.review!;
    }
    expect(active.state).toBe('open');
    expect(active.entries.map(e => e.triggeringRevision)).toEqual([{ id: r8.evidence.id, revision: r8.evidence.revision }]);
  });
});
