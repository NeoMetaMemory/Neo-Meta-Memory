import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { activeClaimSchema, MemoryError } from '@nmm/contracts';
import type {
  ActiveClaim, Claim, ClaimVerdict, Condition, Decision, MemoryViewStorage,
  OperationContext, RecordRef, Review, ReviewFilter, Scope, SourceRevision, WorkLogEntry,
} from '@nmm/contracts';
import {
  applyReviewAction, createDecisionReviewProvider, evaluateCondition,
  reduceReviewLifecycle, reviewCapture,
} from '../src/index.js';

const scope: Scope = {
  level: 'project',
  companyId: '00000000-0000-4000-8000-000000000001',
  teamId: '00000000-0000-4000-8000-000000000003',
  projectId: '00000000-0000-4000-8000-000000000005',
};
const april = { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' };
const baseCondition: Condition = {
  metric: 'qualified_inquiries',
  subject: 'campaign-a',
  operator: '>=',
  value: 10,
  units: 'count',
  period: april,
  aggregation: 'latest',
};

function makeContext(subject = 'owner-alice', operations: OperationContext['assignment']['operations'] = ['read', 'decide', 'review']): OperationContext {
  return {
    scope,
    assignment: {
      id: randomUUID(),
      issuerId: randomUUID(),
      subject,
      companyId: scope.companyId,
      teamId: scope.teamId,
      projectId: scope.projectId,
      role: 'supervisor',
      operations,
      tokenBudget: 2000,
      expiresAt: '2030-01-01T00:00:00Z',
    },
  };
}

class InMemoryReviewStorage implements MemoryViewStorage {
  readonly sources: SourceRevision[] = [];
  readonly claims: Claim[] = [];
  readonly decisions: Decision[] = [];
  readonly reviews = new Map<string, Review>();
  readonly replayHistory = new Map<string, RecordRef[]>();
  readonly sequences = new Map<string, number>();
  private seq = 0;

  private historyKey(decisionId: string, condition?: Condition): string {
    return `${decisionId}:${JSON.stringify(condition ?? null)}`;
  }

  private nextSeq(kind: 'source' | 'decision' | 'claim', ref: RecordRef): number {
    this.seq += 1;
    this.sequences.set(`${kind}:${ref.id}:${ref.revision}`, this.seq);
    return this.seq;
  }

  addSource(source: SourceRevision, extractedClaims: ActiveClaim[]): void {
    this.sources.push(source);
    this.nextSeq('source', { id: source.id, revision: source.revision });
    for (const claim of extractedClaims) {
      this.claims.push(claim);
    }
  }

  async listSources(_ctx: OperationContext): Promise<SourceRevision[]> {
    return [...this.sources];
  }

  async readClaimLineage(_ctx: OperationContext): Promise<Claim[]> {
    return [...this.claims];
  }

  async queryClaims(_ctx: OperationContext): Promise<ActiveClaim[]> {
    const latestSourceRev = new Map<string, number>();
    for (const s of this.sources) {
      latestSourceRev.set(s.id, Math.max(latestSourceRev.get(s.id) ?? 0, s.revision));
    }
    const maxClaimRev = new Map<string, number>();
    for (const c of this.claims) {
      maxClaimRev.set(c.id, Math.max(maxClaimRev.get(c.id) ?? 0, c.revision));
    }
    return this.claims.filter((c): c is ActiveClaim =>
      'type' in c
      && latestSourceRev.get(c.evidence.id) === c.evidence.revision
      && c.revision === maxClaimRev.get(c.id)
      && c.trustStatus !== 'rejected');
  }

  async cite(_ctx: OperationContext): Promise<SourceRevision> {
    throw new MemoryError('NOT_FOUND');
  }

  async readRevisionSequence(_ctx: OperationContext, kind: 'source' | 'decision' | 'claim', ref: RecordRef): Promise<number> {
    const found = this.sequences.get(`${kind}:${ref.id}:${ref.revision}`);
    if (found === undefined) throw new MemoryError('NOT_FOUND');
    return found;
  }

  async listDecisions(_ctx: OperationContext): Promise<Decision[]> {
    return [...this.decisions];
  }

  async recordDecision(_ctx: OperationContext, decision: Decision): Promise<Decision> {
    this.decisions.push(decision);
    this.nextSeq('decision', { id: decision.id, revision: decision.revision });
    return decision;
  }

  async listReviews(_ctx: OperationContext, filter: ReviewFilter = {}): Promise<Review[]> {
    return [...this.reviews.values()].filter(r =>
      (filter.state === undefined || r.state === filter.state)
      && (filter.owner === undefined || r.owner === filter.owner)
      && (filter.escalationLevel === undefined || r.escalationLevel === filter.escalationLevel));
  }

  async readHandoffReviews(ctx: OperationContext): Promise<Review[]> {
    return this.listReviews(ctx, {});
  }

  async createReview(_ctx: OperationContext, review: Review): Promise<Review> {
    this.reviews.set(review.id, structuredClone(review));
    const key = this.historyKey(review.decisionId, review.condition);
    const list = this.replayHistory.get(key) ?? [];
    for (const entry of review.entries) list.push(entry.triggeringRevision);
    this.replayHistory.set(key, list);
    return structuredClone(review);
  }

  async updateReview(_ctx: OperationContext, review: Review, expectedState: Review['state']): Promise<Review> {
    const existing = this.reviews.get(review.id);
    if (!existing) throw new MemoryError('NOT_FOUND');
    if (existing.state !== expectedState || existing.state === 'resolved' || existing.state === 'superseded') {
      throw new MemoryError('CONFLICT');
    }
    this.reviews.set(review.id, structuredClone(review));
    const key = this.historyKey(review.decisionId, review.condition);
    const list = this.replayHistory.get(key) ?? [];
    for (const entry of review.entries) {
      if (!list.some(r => r.id === entry.triggeringRevision.id && r.revision === entry.triggeringRevision.revision)) {
        list.push(entry.triggeringRevision);
      }
    }
    if (review.supersededBy && !list.some(r => r.id === review.supersededBy!.id && r.revision === review.supersededBy!.revision)) {
      list.push(review.supersededBy);
    }
    this.replayHistory.set(key, list);
    return structuredClone(review);
  }

  async readReplayHistory(_ctx: OperationContext, decisionId: string, condition?: Condition): Promise<RecordRef[]> {
    return [...(this.replayHistory.get(this.historyKey(decisionId, condition)) ?? [])];
  }

  async readDecisionForReview(ctx: OperationContext, reviewId: string): Promise<Decision> {
    const review = this.reviews.get(reviewId);
    if (!review || review.owner !== ctx.assignment.subject) throw new MemoryError('NOT_FOUND');
    const found = this.decisions.filter(d => d.id === review.decisionId).sort((a, b) => b.revision - a.revision)[0];
    if (!found) throw new MemoryError('NOT_FOUND');
    return found;
  }

  async resolveReview(ctx: OperationContext, review: Review, expectedState: Review['state'], nextDecision: Decision): Promise<Review> {
    const updated = await this.updateReview(ctx, review, expectedState);
    this.decisions.push(nextDecision);
    this.nextSeq('decision', { id: nextDecision.id, revision: nextDecision.revision });
    return updated;
  }

  async confirmClaim(ctx: OperationContext, claimId: string, verdict: ClaimVerdict, recordedAt: string): Promise<ActiveClaim> {
    const matching = this.claims.filter((c): c is ActiveClaim => 'type' in c && c.id === claimId);
    if (matching.length === 0) throw new MemoryError('NOT_FOUND');
    const latest = matching.reduce((a, b) => (a.revision > b.revision ? a : b));
    if (latest.trustStatus !== 'proposed') throw new MemoryError('CONFLICT');
    const next = activeClaimSchema.parse({
      ...latest,
      revision: latest.revision + 1,
      confirmedAt: recordedAt,
      author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id },
      trustStatus: verdict === 'confirm' ? 'confirmed' : 'rejected',
      supersedes: { id: latest.id, revision: latest.revision },
    });
    this.claims.push(next);
    this.nextSeq('claim', { id: next.id, revision: next.revision });
    return next;
  }

  async recordWork(): Promise<WorkLogEntry> {
    throw new MemoryError('NOT_FOUND');
  }

  async listWorkLog(): Promise<WorkLogEntry[]> {
    return [];
  }
}

function makeSource(id: string, revision: number, value: number, recordedAt: string, kind: 'system' | 'agent' = 'system'): SourceRevision {
  return {
    id,
    scope,
    revision,
    recordedAt,
    ...(revision > 1 ? { predecessor: { id, revision: revision - 1 } } : {}),
    hash: `hash-${id}-${revision}`,
    author: { kind, subject: kind === 'system' ? 'reporter' : 'agent-1', assignmentId: randomUUID() },
    sourceKind: kind === 'system' ? 'campaign-system' : 'agent-note',
    payload: { value },
  };
}

function makeClaim(id: string, revision: number, sourceId: string, sourceRevision: number, value: number, recordedAt: string, trustStatus: ActiveClaim['trustStatus'], supersedes?: RecordRef): ActiveClaim {
  return {
    id,
    scope,
    revision,
    type: 'outcome',
    metric: 'qualified_inquiries',
    subject: 'campaign-a',
    value,
    units: 'count',
    validPeriod: april,
    recordedAt,
    author: { kind: trustStatus === 'confirmed' ? 'system' : 'agent', subject: 'worker', assignmentId: randomUUID() },
    trustStatus,
    conflicted: false,
    evidence: { id: sourceId, revision: sourceRevision, locator: '$.value' },
    ...(supersedes ? { supersedes } : {}),
  };
}

describe('NMM-17 review lifecycle completion (M2)', () => {
  it('supersedes unresolved review on return inside condition with note, and replay adds no duplicate entry', async () => {
    const storage = new InMemoryReviewStorage();
    let tick = 1;
    const provider = createDecisionReviewProvider(storage, () => undefined, () => `2026-05-0${tick++}T10:00:00Z`);
    const ctx = makeContext('owner-alice');

    const sourceId = randomUUID();
    const claimId = randomUUID();
    const c12 = makeClaim(claimId, 1, sourceId, 1, 12, '2026-05-01T09:00:00Z', 'confirmed');
    storage.addSource(makeSource(sourceId, 1, 12, '2026-05-01T09:00:00Z'), [c12]);

    const decision = await provider.recordDecision(ctx, {
      owner: 'owner-alice',
      evidenceRefs: [{ id: claimId, revision: 1 }],
      condition: baseCondition,
      alternatives: ['Pause campaign'],
      action: 'Repeat campaign',
    });

    const c9 = makeClaim(claimId, 2, sourceId, 2, 9, '2026-05-02T09:00:00Z', 'confirmed', { id: claimId, revision: 1 });
    storage.addSource(makeSource(sourceId, 2, 9, '2026-05-02T09:00:00Z'), [c9]);
    await reviewCapture(storage, ctx, { id: sourceId, revision: 2 });
    // Replay 9
    await reviewCapture(storage, ctx, { id: sourceId, revision: 2 });

    const c8 = makeClaim(claimId, 3, sourceId, 3, 8, '2026-05-03T09:00:00Z', 'confirmed', { id: claimId, revision: 2 });
    storage.addSource(makeSource(sourceId, 3, 8, '2026-05-03T09:00:00Z'), [c8]);
    await reviewCapture(storage, ctx, { id: sourceId, revision: 3 });
    await reviewCapture(storage, ctx, { id: sourceId, revision: 3 });

    const openReviews = await provider.listReviews(ctx, { state: 'open' });
    expect(openReviews).toHaveLength(1);
    expect(openReviews[0]?.entries.map(e => e.triggeringRevision)).toEqual([
      { id: claimId, revision: 2 },
      { id: claimId, revision: 3 },
    ]);

    const c12Back = makeClaim(claimId, 4, sourceId, 4, 12, '2026-05-04T09:00:00Z', 'confirmed', { id: claimId, revision: 3 });
    storage.addSource(makeSource(sourceId, 4, 12, '2026-05-04T09:00:00Z'), [c12Back]);
    await reviewCapture(storage, ctx, { id: sourceId, revision: 4 });
    // Replay 12
    await reviewCapture(storage, ctx, { id: sourceId, revision: 4 });

    expect(await provider.listReviews(ctx, { state: 'open' })).toEqual([]);
    const superseded = await provider.listReviews(ctx, { state: 'superseded' });
    expect(superseded).toHaveLength(1);
    expect(superseded[0]?.entries).toHaveLength(2);
    expect(superseded[0]?.supersededBy).toEqual({ id: claimId, revision: 4 });
    expect(superseded[0]?.supersededReason).toBe('Premise returned within condition');
    expect(storage.decisions.at(-1)?.status).toBe('approved');
    expect(storage.decisions).toHaveLength(1);

    // A new crossing after the supersede opens a new review. The superseded one is not reopened.
    const supersededId = superseded[0]!.id;
    const c7 = makeClaim(claimId, 5, sourceId, 5, 7, '2026-05-05T09:00:00Z', 'confirmed', { id: claimId, revision: 4 });
    storage.addSource(makeSource(sourceId, 5, 7, '2026-05-05T09:00:00Z'), [c7]);
    await reviewCapture(storage, ctx, { id: sourceId, revision: 5 });
    const open = await provider.listReviews(ctx, { state: 'open' });
    expect(open).toHaveLength(1);
    expect(open[0]?.id).not.toBe(supersededId);
    expect(open[0]?.entries.map(e => e.triggeringRevision)).toEqual([{ id: claimId, revision: 5 }]);
    const stillSuperseded = (await provider.listReviews(ctx, { state: 'superseded' }))[0];
    expect(stillSuperseded).toMatchObject({ id: supersededId, state: 'superseded' });
    expect(stillSuperseded?.entries).toHaveLength(2);
  });

  it('lists pending premises without creating reviews, confirms to open one review, and rejects without ever opening one', async () => {
    const storage = new InMemoryReviewStorage();
    let tick = 10;
    const provider = createDecisionReviewProvider(storage, () => undefined, () => `2026-05-${String(tick++).padStart(2, '0')}T10:00:00Z`);
    const ctx = makeContext('owner-alice');

    const sysSource = randomUUID();
    const sysClaim = randomUUID();
    storage.addSource(
      makeSource(sysSource, 1, 12, '2026-05-01T09:00:00Z'),
      [makeClaim(sysClaim, 1, sysSource, 1, 12, '2026-05-01T09:00:00Z', 'confirmed')],
    );
    const decision = await provider.recordDecision(ctx, {
      owner: 'owner-alice',
      evidenceRefs: [{ id: sysClaim, revision: 1 }],
      condition: baseCondition,
      alternatives: ['Pause'],
      action: 'Repeat campaign',
    });

    // Proposed claim A (8 inquiries) -> pending premise only, no review created
    const propSourceA = randomUUID();
    const propClaimA = randomUUID();
    storage.addSource(
      makeSource(propSourceA, 1, 8, '2026-05-02T09:00:00Z', 'agent'),
      [makeClaim(propClaimA, 1, propSourceA, 1, 8, '2026-05-02T09:00:00Z', 'proposed')],
    );
    await reviewCapture(storage, ctx, { id: propSourceA, revision: 1 });

    expect(await provider.listReviews(ctx, {})).toEqual([]);
    const pendingBefore = await provider.listPendingPremises(ctx, {});
    expect(pendingBefore).toHaveLength(1);
    expect(pendingBefore[0]).toMatchObject({
      decisionId: decision.id,
      claimRef: { id: propClaimA, revision: 1 },
      evidenceRef: { id: propSourceA, revision: 1 },
      value: 8,
      units: 'count',
      reason: 'proposed_crosses_condition',
    });
    expect(await provider.listPendingPremises(ctx, { state: 'superseded' })).toEqual([]);
    expect(await provider.listPendingPremises(ctx, { owner: 'someone-else' })).toEqual([]);

    // Reject proposed claim A -> writes revision 2 rejected, clears pending premise, never creates review
    const rejected = await provider.confirmClaim(ctx, propClaimA, 'reject');
    expect(rejected.revision).toBe(2);
    expect(rejected.trustStatus).toBe('rejected');
    expect(rejected.supersedes).toEqual({ id: propClaimA, revision: 1 });
    await reviewCapture(storage, ctx, { id: propSourceA, revision: 1 });
    expect(await provider.listReviews(ctx, {})).toEqual([]);
    expect(await provider.listPendingPremises(ctx, {})).toEqual([]);
    await expect(provider.confirmClaim(ctx, propClaimA, 'confirm')).rejects.toMatchObject({ code: 'CONFLICT' });

    // Proposed claim B (9 inquiries) -> pending premise -> confirm -> opens one review
    const propSourceB = randomUUID();
    const propClaimB = randomUUID();
    storage.addSource(
      makeSource(propSourceB, 1, 9, '2026-05-03T09:00:00Z', 'agent'),
      [makeClaim(propClaimB, 1, propSourceB, 1, 9, '2026-05-03T09:00:00Z', 'proposed')],
    );
    await reviewCapture(storage, ctx, { id: propSourceB, revision: 1 });
    expect(await provider.listReviews(ctx, {})).toEqual([]);
    expect(await provider.listPendingPremises(ctx, {})).toHaveLength(1);

    const confirmed = await provider.confirmClaim(ctx, propClaimB, 'confirm');
    expect(confirmed.revision).toBe(2);
    expect(confirmed.trustStatus).toBe('confirmed');
    expect(confirmed.supersedes).toEqual({ id: propClaimB, revision: 1 });
    expect(await provider.listPendingPremises(ctx, {})).toEqual([]);

    await reviewCapture(storage, ctx, { id: propSourceB, revision: 1 });
    // Replaying reconciliation does not duplicate entry
    await reviewCapture(storage, ctx, { id: propSourceB, revision: 1 });

    const reviews = await provider.listReviews(ctx, {});
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.entries.map(e => e.triggeringRevision)).toEqual([{ id: propClaimB, revision: 2 }]);
  });

  it('a rejected claim never appears as current, and a source whose current claim is reviewed contributes no pending premise', async () => {
    const storage = new InMemoryReviewStorage();
    const provider = createDecisionReviewProvider(storage, () => undefined, () => '2026-05-12T10:00:00Z');
    const ctx = makeContext('owner-alice');
    const sysSource = randomUUID();
    const sysClaim = randomUUID();
    storage.addSource(makeSource(sysSource, 1, 12, '2026-05-01T09:00:00Z'),
      [makeClaim(sysClaim, 1, sysSource, 1, 12, '2026-05-01T09:00:00Z', 'confirmed')]);
    const propSource = randomUUID();
    const propClaim = randomUUID();
    storage.addSource(makeSource(propSource, 1, 8, '2026-05-02T09:00:00Z', 'agent'),
      [makeClaim(propClaim, 1, propSource, 1, 8, '2026-05-02T09:00:00Z', 'proposed')]);
    const pendingOf = () => evaluateCondition(baseCondition, storage.claims).pendingPremises;
    expect(pendingOf().map(p => p.claimRef)).toEqual([{ id: propClaim, revision: 1 }]);

    const rejected = await provider.confirmClaim(ctx, propClaim, 'reject');
    expect(rejected.trustStatus).toBe('rejected');
    expect((await storage.queryClaims(ctx)).some(c => c.id === propClaim)).toBe(false);
    expect(pendingOf()).toEqual([]);
    expect(evaluateCondition(baseCondition, storage.claims)).toMatchObject({ status: 'satisfied', currentValue: 12 });

    const otherSource = randomUUID();
    const otherClaim = randomUUID();
    storage.addSource(makeSource(otherSource, 1, 9, '2026-05-03T09:00:00Z', 'agent'),
      [makeClaim(otherClaim, 1, otherSource, 1, 9, '2026-05-03T09:00:00Z', 'proposed')]);
    expect(pendingOf().map(p => p.claimRef)).toEqual([{ id: otherClaim, revision: 1 }]);
    await provider.confirmClaim(ctx, otherClaim, 'confirm');
    expect(pendingOf()).toEqual([]);
    expect((await storage.queryClaims(ctx)).find(c => c.id === otherClaim)).toMatchObject({ revision: 2, trustStatus: 'confirmed' });
  });

  it('reassigns a review without changing decision status, and only resolution changes decision status', async () => {
    const storage = new InMemoryReviewStorage();
    const provider = createDecisionReviewProvider(storage, () => undefined, () => '2026-05-05T10:00:00Z');
    const aliceCtx = makeContext('owner-alice');
    const bobCtx = makeContext('supervisor-bob', ['review']);

    const sourceId = randomUUID();
    const claimId = randomUUID();
    storage.addSource(
      makeSource(sourceId, 1, 9, '2026-05-02T09:00:00Z'),
      [makeClaim(claimId, 1, sourceId, 1, 9, '2026-05-02T09:00:00Z', 'confirmed')],
    );
    const decision = await provider.recordDecision(aliceCtx, {
      owner: 'owner-alice',
      evidenceRefs: [{ id: claimId, revision: 1 }],
      condition: baseCondition,
      alternatives: ['Pause'],
      action: 'Repeat',
    });

    const created = await storage.createReview(aliceCtx, reduceReviewLifecycle(decision, null, {
      triggeringRevision: { id: claimId, revision: 1 },
      recordedAt: '2026-05-03T09:00:00Z',
      trustStatus: 'confirmed',
      evaluation: evaluateCondition(baseCondition, storage.claims),
    }, []).review!);

    const acked = await provider.updateReview(aliceCtx, created.id, { type: 'acknowledge' });
    expect(acked.state).toBe('acknowledged');
    expect(storage.decisions).toHaveLength(1);
    expect(storage.decisions[0]?.status).toBe('approved');

    // A holder of `review` who is not the owner cannot take the review, and cannot reach resolve through it.
    await expect(provider.updateReview(bobCtx, created.id, { type: 'reassign', owner: 'supervisor-bob' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(provider.updateReview(bobCtx, created.id, { type: 'resolve', outcome: 'cancel' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(storage.reviews.get(created.id)).toMatchObject({ owner: 'owner-alice', state: 'acknowledged' });
    expect(storage.decisions).toHaveLength(1);

    // The owner reassigns: the review is open again, the handover is recorded, and the decision is untouched.
    const reassigned = await provider.updateReview(aliceCtx, created.id, { type: 'reassign', owner: 'supervisor-bob' });
    expect(reassigned.owner).toBe('supervisor-bob');
    expect(reassigned.state).toBe('open');
    expect(reassigned.entries.at(-1)).toMatchObject({
      reassignment: { from: 'owner-alice', to: 'supervisor-bob', by: 'owner-alice' },
      recordedAt: '2026-05-05T10:00:00Z',
      triggeringRevision: { id: created.id, revision: 1 },
    });
    expect(storage.decisions).toHaveLength(1);
    expect(storage.decisions[0]?.status).toBe('approved');

    // Old owner can no longer resolve or reassign; new owner can resolve
    await expect(provider.updateReview(aliceCtx, created.id, { type: 'reassign', owner: 'owner-alice' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(provider.updateReview(aliceCtx, created.id, { type: 'resolve', outcome: 'revise' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const resolved = await provider.updateReview(bobCtx, created.id, { type: 'resolve', outcome: 'revise' });
    expect(resolved.state).toBe('resolved');
    expect(resolved.outcome).toBe('revise');
    expect(storage.decisions).toHaveLength(2);
    expect(storage.decisions[1]?.status).toBe('revision_required');

    // Cannot reassign a resolved review
    await expect(provider.updateReview(bobCtx, created.id, { type: 'reassign', owner: 'owner-alice' })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(() => applyReviewAction(resolved, { type: 'reassign', owner: 'owner-alice' })).toThrow();
  });

  it('only the owner acknowledges: anyone else gets the answer for a missing review and the state stays open', async () => {
    const storage = new InMemoryReviewStorage();
    const provider = createDecisionReviewProvider(storage, () => undefined, () => '2026-05-05T10:00:00Z');
    const aliceCtx = makeContext('owner-alice');
    const bobCtx = makeContext('supervisor-bob', ['review']);
    const sourceId = randomUUID();
    const claimId = randomUUID();
    storage.addSource(makeSource(sourceId, 1, 9, '2026-05-02T09:00:00Z'), [makeClaim(claimId, 1, sourceId, 1, 9, '2026-05-02T09:00:00Z', 'confirmed')]);
    const decision = await provider.recordDecision(aliceCtx, { owner: 'owner-alice', evidenceRefs: [{ id: claimId, revision: 1 }],
      condition: baseCondition, alternatives: ['Pause'], action: 'Repeat' });
    const created = await storage.createReview(aliceCtx, reduceReviewLifecycle(decision, null, { triggeringRevision: { id: claimId, revision: 1 },
      recordedAt: '2026-05-03T09:00:00Z', trustStatus: 'confirmed', evaluation: evaluateCondition(baseCondition, storage.claims) }, []).review!);

    const missing = await provider.updateReview(bobCtx, randomUUID(), { type: 'acknowledge' }).catch(error => error);
    const denied = await provider.updateReview(bobCtx, created.id, { type: 'acknowledge' }).catch(error => error);
    expect(missing).toMatchObject({ code: 'NOT_FOUND' });
    expect(denied).toMatchObject({ code: 'NOT_FOUND', message: missing.message });
    expect(storage.reviews.get(created.id)).toMatchObject({ owner: 'owner-alice', state: 'open' });
    expect(await provider.updateReview(aliceCtx, created.id, { type: 'acknowledge' })).toMatchObject({ state: 'acknowledged' });
  });

  it('starts the review clock at the confirmation, not at the proposal', async () => {
    const storage = new InMemoryReviewStorage();
    let clock = '2026-05-02T09:30:00Z';
    const provider = createDecisionReviewProvider(storage, () => undefined, () => clock);
    const ctx = makeContext('owner-alice');
    const sysSource = randomUUID();
    const sysClaim = randomUUID();
    storage.addSource(makeSource(sysSource, 1, 12, '2026-05-01T09:00:00Z'), [makeClaim(sysClaim, 1, sysSource, 1, 12, '2026-05-01T09:00:00Z', 'confirmed')]);
    await provider.recordDecision(ctx, { owner: 'owner-alice', evidenceRefs: [{ id: sysClaim, revision: 1 }], condition: baseCondition,
      alternatives: ['Pause'], action: 'Repeat campaign' });
    const propSource = randomUUID();
    const propClaim = randomUUID();
    storage.addSource(makeSource(propSource, 1, 8, '2026-05-02T09:00:00Z', 'agent'),
      [makeClaim(propClaim, 1, propSource, 1, 8, '2026-05-02T09:00:00Z', 'proposed')]);

    // A person confirms the proposal 18 days after it was made.
    clock = '2026-05-20T10:00:00Z';
    const confirmed = await provider.confirmClaim(ctx, propClaim, 'confirm');
    expect(confirmed).toMatchObject({ recordedAt: '2026-05-02T09:00:00Z', confirmedAt: '2026-05-20T10:00:00Z' });
    clock = '2026-05-20T10:05:00Z';
    await reviewCapture(storage, ctx, { id: propSource, revision: 1 });
    const [review] = await provider.listReviews(ctx, { state: 'open' });
    expect(review!.deadline).toBe('2026-05-21T10:00:00Z');
    expect(review!.entries).toHaveLength(1);
    expect(review!.entries[0]).toMatchObject({ triggeringRevision: { id: propClaim, revision: 2 }, recordedAt: '2026-05-20T10:00:00Z' });
  });

  describe('a cited claim that is confirmed or rejected', () => {
    async function citing(proposed: number) {
      const storage = new InMemoryReviewStorage();
      let clock = '2026-05-03T09:00:00Z';
      const provider = createDecisionReviewProvider(storage, () => undefined, () => clock);
      const ctx = makeContext('owner-alice');
      const source = randomUUID();
      const claim = randomUUID();
      storage.addSource(makeSource(source, 1, proposed, '2026-05-02T09:00:00Z', 'agent'),
        [makeClaim(claim, 1, source, 1, proposed, '2026-05-02T09:00:00Z', 'proposed')]);
      // No condition: the decision depends on the cited claim itself.
      const decision = await provider.recordDecision(ctx, { owner: 'owner-alice', evidenceRefs: [{ id: claim, revision: 1 }],
        alternatives: ['Pause'], action: 'Repeat campaign' });
      clock = '2026-05-04T09:00:00Z';
      return { storage, provider, ctx, source, claim, decision };
    }

    it('opens no review when it is confirmed with its value unchanged', async () => {
      const { storage, provider, ctx, source, claim } = await citing(8);
      expect(await provider.confirmClaim(ctx, claim, 'confirm')).toMatchObject({ revision: 2, trustStatus: 'confirmed', value: 8 });
      await reviewCapture(storage, ctx, { id: source, revision: 1 });
      expect(await provider.listReviews(ctx, {})).toEqual([]);
    });

    it('opens a review when it is rejected', async () => {
      const { storage, provider, ctx, source, claim, decision } = await citing(8);
      expect(await provider.confirmClaim(ctx, claim, 'reject')).toMatchObject({ revision: 2, trustStatus: 'rejected' });
      await reviewCapture(storage, ctx, { id: source, revision: 1 });
      await reviewCapture(storage, ctx, { id: source, revision: 1 });
      const reviews = await provider.listReviews(ctx, {});
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ decisionId: decision.id, state: 'open', owner: 'owner-alice', deadline: '2026-05-05T09:00:00Z' });
      expect(reviews[0]!.entries).toEqual([expect.objectContaining({ triggeringRevision: { id: claim, revision: 2 }, recordedAt: '2026-05-04T09:00:00Z' })]);
      // Only the owner's resolution changes the decision. A review never runs the business action.
      expect(storage.decisions).toHaveLength(1);
      expect(storage.decisions[0]!.status).toBe('approved');
    });

    it('still opens a review when a later revision of the cited claim changes its value', async () => {
      const { storage, provider, ctx, source, claim, decision } = await citing(8);
      await provider.confirmClaim(ctx, claim, 'confirm');
      storage.addSource(makeSource(source, 2, 9, '2026-05-06T09:00:00Z', 'agent'),
        [makeClaim(claim, 3, source, 2, 9, '2026-05-06T09:00:00Z', 'confirmed', { id: claim, revision: 2 })]);
      storage.sequences.set(`claim:${claim}:3`, 99);
      await reviewCapture(storage, ctx, { id: source, revision: 2 });
      const reviews = await provider.listReviews(ctx, {});
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ decisionId: decision.id });
      expect(reviews[0]!.entries.map(entry => entry.triggeringRevision)).toEqual([{ id: claim, revision: 3 }]);
    });
  });
});
