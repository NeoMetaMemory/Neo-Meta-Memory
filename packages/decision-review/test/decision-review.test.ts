import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Claim, Condition, Decision, Scope, ValidPeriod } from '@nmm/contracts';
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

describe('decision-review', () => {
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
    });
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
    });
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
    });
    const replay2 = reduceReviewLifecycle(decision, replay1.review, {
      triggeringRevision: rev3.evidence,
      recordedAt: rev3.recordedAt,
      trustStatus: 'confirmed',
      evaluation,
    });
    expect(replay1.action).toBe('no-op');
    expect(replay1.notifyOwner).toBe(false);
    expect(replay2.action).toBe('no-op');
    expect(replay2.review?.entries).toHaveLength(1);
    expect(decision.action).toBe('Repeat Q2 campaign');
    expect(decision.status).toBe('approved');
  });

  it('T12: 9 -> 8 -> 12 accumulates two entries on one review then supersedes it, and unacknowledged review escalates', () => {
    const decision = makeDecision(baseCondition);
    const sourceId = '00000000-0000-4000-8000-000000000101';
    const claimId = randomUUID();

    const c9 = makeClaim({ id: claimId, revision: 3, value: 9, recordedAt: '2026-05-03T09:00:00Z', evidence: { id: sourceId, revision: 3, locator: '$.value' } });
    const t1 = reduceReviewLifecycle(decision, null, {
      triggeringRevision: c9.evidence,
      recordedAt: c9.recordedAt,
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, [c9]),
    }, { deadlineMs: 3_600_000 });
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
    });
    expect(t2.action).toBe('append');
    expect(t2.review?.id).toBe(t1.review?.id);
    expect(t2.review?.entries).toHaveLength(2);

    // Escalation check while unacknowledged (deadline = 2026-05-03T10:00:00Z)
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

    // Acknowledged review does not escalate further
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
    });
    expect(t3.action).toBe('supersede');
    expect(t3.notifyOwner).toBe(true);
    expect(t3.review?.state).toBe('superseded');
    expect(t3.review?.entries).toHaveLength(2);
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
    });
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
    });
    expect(reviewFromMismatch.action).toBe('create');
    expect(reviewFromMismatch.review?.entries[0]?.reason).toContain('owner judgment');

    const marchOnly = makeClaim({ validPeriod: march, value: 8 });
    const periodEval = evaluateCondition(baseCondition, [marchOnly]);
    expect(periodEval.status).toBe('not_evaluable');
    expect(periodEval.reason).toBe('period_mismatch');
  });

  it('proposed claim crossing condition yields pending premise only and never triggers a review', () => {
    const decision = makeDecision(baseCondition);
    const confirmed = makeClaim({ value: 12, trustStatus: 'confirmed', recordedAt: '2026-05-01T09:00:00Z' });
    const proposedLow = makeClaim({
      value: 9,
      trustStatus: 'proposed',
      recordedAt: '2026-05-02T09:00:00Z',
      author: { kind: 'agent', subject: 'hermes-worker', assignmentId: '00000000-0000-4000-8000-000000000008' },
      evidence: { id: '00000000-0000-4000-8000-000000000107', revision: 1, locator: '$.value' },
    });
    const rejectedLow = makeClaim({
      value: 1,
      trustStatus: 'rejected',
      recordedAt: '2026-05-03T09:00:00Z',
    });

    const evaluation = evaluateCondition(baseCondition, [confirmed, proposedLow, rejectedLow]);
    expect(evaluation.status).toBe('satisfied');
    expect(evaluation.currentValue).toBe(12);
    expect(evaluation.pendingPremises).toEqual([
      {
        claimRef: { id: proposedLow.id, revision: proposedLow.revision },
        evidenceRef: { id: proposedLow.evidence.id, revision: proposedLow.evidence.revision },
        value: 9,
        units: 'count',
        reason: 'proposed_crosses_condition',
      },
    ]);

    const transition = reduceReviewLifecycle(decision, null, {
      triggeringRevision: proposedLow.evidence,
      recordedAt: proposedLow.recordedAt,
      trustStatus: 'proposed',
      evaluation,
    });
    expect(transition).toEqual({
      action: 'no-op',
      review: null,
      notifyOwner: false,
      pendingPremise: true,
      reason: 'proposed_claim_cannot_trigger_review',
    });
  });

  it('qualitative dependency without structured condition opens on material change and supports owner loss reassignment', () => {
    const decision = makeDecision(undefined);
    const ref1 = { id: '00000000-0000-4000-8000-000000000110', revision: 1 };
    const noop = reduceReviewLifecycle(decision, null, {
      triggeringRevision: ref1,
      recordedAt: '2026-05-02T09:00:00Z',
      trustStatus: 'confirmed',
      materialChange: false,
    });
    expect(noop.action).toBe('no-op');

    const opened = reduceReviewLifecycle(decision, null, {
      triggeringRevision: ref1,
      recordedAt: '2026-05-02T09:00:00Z',
      trustStatus: 'confirmed',
      materialChange: true,
    });
    expect(opened.action).toBe('create');
    expect(opened.review?.condition).toBeUndefined();

    const reassigned = reassignOnOwnerAccessLoss({
      decision,
      reviews: [opened.review!],
      ownerHasAccess: false,
      teamSupervisor: 'supervisor-bob',
    });
    expect(reassigned.reassigned).toBe(true);
    expect(reassigned.decision.owner).toBe('supervisor-bob');
    expect(reassigned.decision.action).toBe(decision.action);
    expect(reassigned.reviews[0]?.owner).toBe('supervisor-bob');
    expect(reassigned.reviews[0]?.escalationLevel).toBe(1);

    const resolved = applyReviewAction(reassigned.reviews[0]!, { type: 'resolve', outcome: 'revise' });
    expect(resolved.state).toBe('resolved');
    expect(resolved.outcome).toBe('revise');
    expect(() => applyReviewAction(resolved, { type: 'acknowledge' })).toThrow();
  });
});
