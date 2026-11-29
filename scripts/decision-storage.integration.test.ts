import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActiveClaim, Assignment, Condition, Decision, Event, OperationContext, Review, SourceRevision } from '../packages/contracts/src/index.js';
import { LibsqlStorage } from '../packages/storage-libsql/src/index.js';
import { Database, canonical, sha256 } from '../packages/storage-libsql/src/database.js';
import { KeyStore } from '../packages/storage-libsql/src/keys.js';
import { evaluateCondition, reassignOnOwnerAccessLoss, reduceReviewLifecycle } from '../packages/decision-review/src/index.js';

const now = '2026-11-29T08:00:00Z';
const period = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };
const condition: Condition = {
  metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count', period, aggregation: 'latest',
};
const { aggregation: _, ...omitted } = condition;

function context(companyId = randomUUID()): OperationContext {
  const assignment: Assignment = {
    id: randomUUID(), issuerId: randomUUID(), subject: 'owner', companyId,
    teamId: randomUUID(), projectId: randomUUID(), role: 'person',
    operations: ['read', 'capture', 'correct', 'decide', 'review', 'redact'],
    tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z',
  };
  return { assignment, scope: { level: 'project', companyId, teamId: assignment.teamId, projectId: assignment.projectId } };
}

describe('encrypted storage and decision-review integration', () => {
  let directory: string;
  let store: LibsqlStorage;
  let ctx: OperationContext;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'nmm-decision-storage-'));
    store = new LibsqlStorage(directory);
    ctx = context();
    await store.initializeCompany(ctx.assignment.companyId);
  });

  afterEach(async () => {
    await store.close();
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) {
      // Native prepared statements can keep Windows file handles alive until worker exit.
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  });

  async function capture(value: number, overrides: Partial<ActiveClaim> = {}, previous?: SourceRevision, caller = ctx) {
    const payload = { value };
    const source: SourceRevision = {
      id: previous?.id ?? randomUUID(), revision: (previous?.revision ?? 0) + 1, scope: caller.scope,
      ...(previous ? { predecessor: { id: previous.id, revision: previous.revision } } : {}),
      sourceKind: 'report', payload, hash: sha256(JSON.stringify(payload)),
      recordedAt: overrides.recordedAt ?? now,
      author: { kind: 'person', subject: caller.assignment.subject, assignmentId: caller.assignment.id },
    };
    const event: Event = {
      id: randomUUID(), scope: caller.scope, version: 1, type: previous ? 'source.corrected' : 'source.captured',
      recordRef: { id: source.id, revision: source.revision },
    };
    const claim: ActiveClaim = {
      id: randomUUID(), revision: 1, scope: caller.scope, type: 'outcome',
      metric: condition.metric, subject: condition.subject, value, units: condition.units,
      validPeriod: period, recordedAt: source.recordedAt, author: source.author,
      trustStatus: 'confirmed', conflicted: false,
      evidence: { ...event.recordRef, locator: '$.value' }, ...overrides,
    };
    if (previous) await store.correct(caller, previous.revision, source, event, [claim]);
    else await store.capture(caller, source, event, randomUUID(), [claim]);
    return { source, claim };
  }

  async function decisionFor(claim: ActiveClaim, premise = condition): Promise<Decision> {
    return store.recordDecision(ctx, {
      id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now,
      owner: 'owner', status: 'approved', action: 'repeat', alternatives: ['pause'],
      evidenceRefs: [{ id: claim.id, revision: claim.revision }], condition: premise,
    });
  }

  function reviewFor(decision: Decision, claim: ActiveClaim): Review {
    const evaluation = evaluateCondition(decision.condition!, [claim]);
    return reduceReviewLifecycle(decision, null, {
      triggeringRevision: { id: claim.id, revision: claim.revision },
      recordedAt: claim.recordedAt, trustStatus: claim.trustStatus, evaluation,
    }, []).review!;
  }

  it('I01 uses one persisted condition identity and replay history for omitted and explicit latest', async () => {
    const { claim } = await capture(9);
    const decision = await decisionFor(claim);
    const first = await store.createReview(ctx, reviewFor(decision, claim));
    const implicit = { ...first, id: randomUUID(), condition: omitted };
    expect(await store.createReview(ctx, implicit)).toEqual(first);
    const revised = await store.recordDecision(ctx, { ...decision, revision: 2, condition: omitted });
    expect(await store.createReview(ctx, { ...reviewFor(revised, claim), id: randomUUID() })).toEqual(first);
    expect(await store.listReviews(ctx, { state: 'open' })).toEqual([first]);

    const acknowledged = await store.updateReview(ctx, { ...first, condition: omitted, state: 'acknowledged' }, 'open');
    const next = await capture(8);
    const trigger = {
      triggeringRevision: { id: next.claim.id, revision: next.claim.revision },
      recordedAt: next.claim.recordedAt, trustStatus: next.claim.trustStatus,
      evaluation: evaluateCondition(condition, [next.claim]),
    };
    const transition = reduceReviewLifecycle({ ...revised, condition }, acknowledged, trigger,
      acknowledged.entries.map(entry => entry.triggeringRevision));
    expect(transition.action).toBe('append');
    const appended = await store.updateReview(ctx, transition.review!, 'acknowledged');
    expect(appended.entries).toHaveLength(2);
    const resolved = await store.resolveReview(ctx, { ...appended, condition, state: 'resolved', outcome: 'revise' }, 'acknowledged', { ...revised, revision: 3, status: 'revision_required' });
    expect(await store.createReview(ctx, implicit)).toEqual(resolved);
    expect(await store.listReviews(ctx)).toEqual([resolved]);

    const another = await decisionFor(claim, omitted);
    const second = await store.createReview(ctx, reviewFor(another, claim));
    const keys = new KeyStore(directory);
    const key = keys.get(ctx.assignment.companyId);
    keys.close();
    const db = await Database.open(join(directory, ctx.assignment.companyId + '.db'), key, false, false);
    try {
      const rows = await db.list<{ conditionKey: string; review: Review }>('reviews', canonical(ctx.scope));
      const legacyExplicitKey = sha256(canonical(condition));
      expect(rows).toHaveLength(2);
      expect(rows.map(row => [row.review.id, row.conditionKey])).toEqual([
        [first.id, legacyExplicitKey], [second.id, legacyExplicitKey],
      ]);
      const entries = await db.list<{ conditionKey: string }>('review_entries', canonical(ctx.scope));
      expect(entries).toHaveLength(3);
      expect(entries.every(entry => entry.conditionKey === legacyExplicitKey)).toBe(true);
    } finally { key.fill(0); await db.close(); }
  });

  it.each(['claim', 'source'] as const)('I02 removes the entire correction lineage after redacting the %s', async (target) => {
    const original = await capture(12);
    const correction = await capture(9, {
      supersedes: { id: original.claim.id, revision: original.claim.revision },
      recordedAt: '2026-11-29T09:00:00Z',
    }, original.source);
    const before = await store.readClaimLineage(ctx);
    const corrected = evaluateCondition(condition, before);
    expect(corrected).toMatchObject({ status: 'violated', currentValue: 9 });
    const ref = target === 'claim' ? correction.claim : correction.source;
    await store.redact(ctx, { id: ref.id, revision: ref.revision }, 'privacy');

    const lineage = await store.readClaimLineage(ctx);
    const tombstone = lineage.find(claim => claim.id === correction.claim.id)!;
    expect(tombstone).toMatchObject({
      id: correction.claim.id, revision: correction.claim.revision, scope: ctx.scope,
      supersedes: { id: original.claim.id, revision: original.claim.revision },
      hash: sha256(JSON.stringify(before.find(claim => claim.id === correction.claim.id))), reason: 'privacy',
    });
    for (const field of ['type', 'metric', 'subject', 'value', 'units', 'evidence', 'author', 'validPeriod']) {
      expect(tombstone).not.toHaveProperty(field);
    }
    // queryClaims defaults to claims of the current source revision (NMM-6b); history lists every
    // non-redacted revision. The original survives as history, but lineage evaluation never revives it.
    expect(await store.queryClaims(ctx, { history: true })).toEqual([original.claim]);
    expect(evaluateCondition(condition, lineage)).toMatchObject({
      status: 'not_evaluable', reason: 'no_confirmed_value', usedClaims: [],
      conflictingClaims: [], pendingPremises: [],
    });
    expect(evaluateCondition(condition, lineage)).not.toHaveProperty('currentValue');

    const foreign = context(ctx.assignment.companyId);
    expect(await store.readClaimLineage(foreign)).toEqual([]);
    await expect(store.readClaimLineage({ ...foreign, scope: ctx.scope })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.redact(foreign, { id: correction.claim.id, revision: 1 }, 'privacy')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.redact(foreign, { id: randomUUID(), revision: 1 }, 'privacy')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });


  it('I03 preserves exact recorded-time and period boundaries in claims and citation queries', async () => {
    const recordedAt = '2026-11-29T08:00:00.0000000009Z';
    const earlier = '2026-11-29T08:00:00.0000000008Z';
    const validPeriod = { start: '2026-11-01T00:00:00.0000000009Z', end: '2026-11-01T00:00:00.0000000011Z' };
    const { claim, source } = await capture(9, { recordedAt, validPeriod });
    const ref = claim.evidence;
    expect(await store.queryClaims(ctx, { recordedAt: earlier })).toEqual([]);
    await expect(store.cite(ctx, ref, { recordedAt: earlier })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.queryClaims(ctx, { recordedAt })).toEqual([claim]);
    expect(await store.cite(ctx, ref, { recordedAt })).toEqual(source);

    const offset = '2026-11-30T08:00:00.0000000009+24:00';
    expect(await store.queryClaims(ctx, { recordedAt: offset })).toEqual([claim]);
    expect(await store.cite(ctx, ref, { recordedAt: offset })).toEqual(source);
    const offsetRecord = await capture(8, { recordedAt: '2026-11-30T08:00+24:00' });
    expect(await store.queryClaims(ctx, { recordedAt: '2026-11-29T08:00:00Z' })).toEqual([offsetRecord.claim]);
    expect(await store.cite(ctx, offsetRecord.claim.evidence, { recordedAt: '2026-11-29T08:00:00Z' })).toEqual(offsetRecord.source);

    const touching = { start: '2026-11-01T00:00:00.0000000008Z', end: validPeriod.start };
    const overlapping = { start: '2026-11-01T00:00:00.0000000008Z', end: '2026-11-01T00:00:00.0000000010Z' };
    expect(await store.queryClaims(ctx, { validPeriod: touching })).not.toContainEqual(claim);
    expect(await store.queryClaims(ctx, { validPeriod: overlapping })).toContainEqual(claim);
    await expect(store.cite(ctx, ref, { validPeriod: touching })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.cite(ctx, ref, { validPeriod: overlapping })).toEqual(source);

    for (const invalid of ['', 'not a timestamp', '2026-02-30T00:00:00Z']) {
      await expect(store.queryClaims(ctx, { recordedAt: invalid })).rejects.toMatchObject({ code: 'INVALID' });
      await expect(store.cite(ctx, ref, { recordedAt: invalid })).rejects.toMatchObject({ code: 'INVALID' });
      await expect(store.queryClaims(ctx, { validPeriod: { ...validPeriod, start: invalid } })).rejects.toMatchObject({ code: 'INVALID' });
      await expect(store.cite(ctx, ref, { validPeriod: { ...validPeriod, end: invalid } })).rejects.toMatchObject({ code: 'INVALID' });
    }
    const reversed = { start: validPeriod.end, end: validPeriod.start };
    await expect(store.queryClaims(ctx, { validPeriod: reversed })).rejects.toMatchObject({ code: 'INVALID' });
    await expect(store.cite(ctx, ref, { validPeriod: reversed })).rejects.toMatchObject({ code: 'INVALID' });
  });


  it('I04 returns review reassignment in stable ID order for every permutation of persisted reviews', async () => {
    const { claim } = await capture(9);
    const decision = await decisionFor(claim);
    const other = await decisionFor(claim);
    const low = '00000000-0000-4000-8000-000000000001';
    const middle = '00000000-0000-4000-8000-000000000002';
    const high = '00000000-0000-4000-8000-000000000003';

    const first = await store.createReview(ctx, { ...reviewFor(decision, claim), id: high });
    const second = await store.createReview(ctx, { ...reviewFor(other, claim), id: low });
    await store.resolveReview(ctx, { ...first, state: 'resolved', outcome: 'revise' }, 'open', { ...decision, revision: 2, status: 'revision_required' });
    const next = await capture(8);
    const third = await store.createReview(ctx, { ...reviewFor(decision, next.claim), id: middle });
    const persisted = await store.listReviews(ctx);
    expect(persisted.map(review => review.id)).toEqual([first.id, second.id, third.id]);

    for (const ownerHasAccess of [false, true]) {
      const options = { decision, ownerHasAccess, teamSupervisor: 'supervisor' };
      const expected = reassignOnOwnerAccessLoss({ ...options, reviews: persisted });
      expect(expected.reviews.map(review => review.id)).toEqual([low, middle, high]);
      expect(expected.reviews.map(review => review.owner)).toEqual([
        'owner', ownerHasAccess ? 'owner' : 'supervisor', 'owner',
      ]);
      for (const a of persisted) {
        for (const b of persisted.filter(review => review.id !== a.id)) {
          const c = persisted.find(review => review.id !== a.id && review.id !== b.id)!;
          expect(reassignOnOwnerAccessLoss({ ...options, reviews: [a, b, c] })).toEqual(expected);
        }
      }
    }
  });

});
