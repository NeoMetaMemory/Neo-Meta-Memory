import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sourceRevisionSchema } from '@nmm/contracts';
import type { ActiveClaim, CaptureInput, Event, OperationContext, Scope, SourceRevision } from '@nmm/contracts';
import { captureManifest, deterministicCapture, rejectingSecretScanner, scannerManifest, wrapUntrustedContent } from '@nmm/capture';
import { createCaptureHost } from '../src/composition.js';
import { reviewCapture } from '@nmm/decision-review';

function fixture(name: string): SourceRevision {
  return sourceRevisionSchema.parse(JSON.parse(readFileSync(new URL('../../../fixtures/' + name + '.json', import.meta.url), 'utf8')));
}

function input(name: string, requestKey = randomUUID()): CaptureInput {
  const source = fixture(name);
  return { sourceKind: source.sourceKind, payload: source.payload!, requestKey };
}

function context(scope: Scope): OperationContext {
  if (scope.level !== 'project') throw new Error('Project required');
  return { scope, assignment: {
    id: randomUUID(), issuerId: randomUUID(), subject: 'capture-worker', role: 'ingestion',
    companyId: scope.companyId, teamId: scope.teamId, projectId: scope.projectId,
    operations: ['read', 'capture', 'correct'], tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z',
  } };
}

describe('host capture pipeline', () => {
  let directory: string;
  let host: ReturnType<typeof createCaptureHost>;
  let ctx: OperationContext;
  let foreign: OperationContext;
  let clock: () => string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'nmm-host-capture-'));
    ctx = context(fixture('company-a-april').scope);
    foreign = context(fixture('company-b-april').scope);
    clock = () => new Date().toISOString();
    host = createCaptureHost(directory, { [ctx.scope.companyId]: { sourceKinds: ['campaign-system', 'agent-note'], ingestionRoles: ['ingestion'] } }, () => clock());
    for (const caller of [ctx, foreign]) {
      await host.storage.initializeCompany(caller.scope.companyId);
      host.registerScope(caller.scope);
    }
  });

  afterEach(async () => {
    await host.storage.close();
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  });

  async function reviewFixture() {
    const reviewer: OperationContext = { ...ctx, assignment: { ...ctx.assignment,
      operations: [...ctx.assignment.operations, 'decide', 'review'] } };
    const initial = await host.registry.capture(ctx, input('company-a-april-correction-11'));
    const claim = (await host.storage.queryClaims(ctx))[0]!;
    const decision = async () => {
      return host.registry.recordDecision(reviewer, {
        owner: ctx.assignment.subject, action: 'Repeat campaign', alternatives: ['Pause'],
        evidenceRefs: [{ id: claim.id, revision: claim.revision }],
        condition: { metric: claim.metric, subject: claim.subject, operator: '>=', value: 10,
          units: claim.units, period: claim.validPeriod },
      });
    };
    const correction = { ...input('company-a-april-correction-9'), previous: initial.ref };
    return { reviewer, initial, decision, correction };
  }

  it('H1 persists fresh captures and receipt replays despite review failure, then reconciles on the next capture', async () => {
    const { reviewer, decision, correction } = await reviewFixture();
    const d = await decision();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fail = vi.spyOn(host.storage, 'listReviews').mockRejectedValueOnce(new Error('private review content'));
    try {
      const corrected = await host.registry.capture(ctx, correction);
      expect(corrected.status).toBe('corrected');
      expect(await host.storage.getRevision(ctx, corrected.ref)).toMatchObject({ payload: { value: 9 } });
      fail.mockRejectedValueOnce(new Error('private receipt content'));
      expect(await host.registry.capture(ctx, correction)).toEqual(corrected);
      expect(log.mock.calls).toEqual([
        ['Post-capture review reconciliation failed; retry pending'],
        ['Post-capture review reconciliation failed; retry pending'],
      ]);
      expect(await host.storage.listReviews(reviewer)).toEqual([]);
      await host.registry.capture(ctx, input('t11-agent-note'));
      expect(await host.storage.listReviews(reviewer)).toEqual([expect.objectContaining({ decisionId: d.id, state: 'open' })]);
    } finally { log.mockRestore(); fail.mockRestore(); }
  });

  it('H2 reconciles both decisions and all current triggers, with identical persisted replay state', async () => {
    const { reviewer, decision, correction } = await reviewFixture();
    const first = await decision();
    const second = await decision();
    const corrected = await host.registry.capture(ctx, correction);
    const reviews = await host.storage.listReviews(reviewer);
    expect(reviews.map(r => r.decisionId).sort()).toEqual([first.id, second.id].sort());
    expect(reviews.every(r => r.entries.length === 1)).toBe(true);
    for (let i = 0; i < 3; i++) expect(await host.registry.capture(ctx, correction)).toEqual(corrected);
    expect(await host.storage.listReviews(reviewer)).toEqual(reviews);
  });

  it.each([
    ['frozen', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
    ['rollback', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z'],
  ])('reviews a later commit with a %s clock', async (_name, decisionTime, correctionTime) => {
    const { reviewer, decision, correction } = await reviewFixture();
    clock = () => decisionTime;
    const d = await decision();
    clock = () => correctionTime;
    const corrected = await host.registry.capture(ctx, correction);
    expect((await host.storage.getRevision(ctx, corrected.ref)).recordedAt).toBe(correctionTime);
    expect(await host.storage.listReviews(reviewer)).toEqual([
      expect.objectContaining({ decisionId: d.id, state: 'open' }),
    ]);
  });
  it('does not attribute an April review to a late March claim', async () => {
    const { reviewer, correction } = await reviewFixture();
    const [claim] = await host.storage.queryClaims(ctx);
    const d = await host.registry.recordDecision(reviewer, {
      owner: ctx.assignment.subject, action: 'Repeat campaign', alternatives: [],
      evidenceRefs: [{ id: claim!.id, revision: claim!.revision }],
      condition: { metric: claim!.metric, subject: claim!.subject, operator: '>=', value: 12,
        units: claim!.units, period: claim!.validPeriod },
    });
    await host.registry.capture(ctx, input('t10-late-march-8'));
    expect(await host.storage.listReviews(reviewer)).toEqual([]);
    await host.registry.capture(ctx, correction);
    const [review] = await host.storage.listReviews(reviewer);
    expect(review).toMatchObject({ decisionId: d.id, entries: [
      { triggeringRevision: { id: claim!.id, revision: 2 } },
    ] });
  });

  it('collapses one source same-cell outcomes to its current claim and ignores an unrelated period on replay', async () => {
    // The M1 extractor emits one outcome; simulate a multi-outcome extractor at the storage boundary.
    // NMM-16: each source counts once per cell, so two April outcomes from one capture yield one current premise.
    const capture = host.storage.capture.bind(host.storage);
    const correct = host.storage.correct.bind(host.storage);
    const march = fixture('t10-late-march-8').payload as { validPeriod: ActiveClaim['validPeriod'] };
    const expand = (claims: readonly ActiveClaim[]): ActiveClaim[] => {
      const first = claims[0]!;
      return [first,
        { ...first, id: randomUUID(), evidence: { ...first.evidence, locator: '$.secondValue' } },
        { ...first, id: randomUUID(), validPeriod: march.validPeriod, evidence: { ...first.evidence, locator: '$.marchValue' } },
      ];
    };
    const initialSpy = vi.spyOn(host.storage, 'capture').mockImplementationOnce((context, source, event, key, claims, ...rest) =>
      capture(context, source, event, key, expand(claims), ...rest));
    const correctionSpy = vi.spyOn(host.storage, 'correct').mockImplementationOnce((context, expected, source, event, claims, ...rest) =>
      correct(context, expected, source, event, expand(claims), ...rest));
    try {
      const { reviewer, decision, correction } = await reviewFixture();
      const d = await decision();
      const corrected = await host.registry.capture(ctx, correction);
      const current = await host.storage.queryClaims(ctx);
      const expected = current.filter(claim => claim.validPeriod.start !== march.validPeriod.start)
        .map(claim => ({ id: claim.id, revision: claim.revision })).sort((a, b) => a.id.localeCompare(b.id));
      expect(expected).toHaveLength(1);
      const reviews = await host.storage.listReviews(reviewer);
      expect(reviews).toHaveLength(1);
      expect(reviews[0]).toMatchObject({ decisionId: d.id, state: 'open' });
      expect(reviews[0]!.entries.map(entry => entry.triggeringRevision)).toEqual(expected);
      for (let i = 0; i < 3; i++) expect(await host.registry.capture(ctx, correction)).toEqual(corrected);
      expect(await host.storage.listReviews(reviewer)).toEqual(reviews);
    } finally { initialSpy.mockRestore(); correctionSpy.mockRestore(); }
  });

  it('reviews a correction for a campaign label containing spaces', async () => {
    const reviewer: OperationContext = { ...ctx, assignment: { ...ctx.assignment,
      operations: [...ctx.assignment.operations, 'decide', 'review'] } };
    const first = input('company-a-april-correction-11');
    const initial = await host.registry.capture(ctx, { ...first, payload: { ...(first.payload as object), campaign: 'Other campaign' } });
    const [claim] = await host.storage.queryClaims(ctx);
    expect(claim!.subject).toBe('Other campaign');
    const d = await host.registry.recordDecision(reviewer, {
      owner: ctx.assignment.subject, action: 'Repeat campaign', alternatives: [],
      evidenceRefs: [{ id: claim!.id, revision: claim!.revision }],
      condition: { metric: claim!.metric, subject: 'Other campaign', operator: '>=', value: 10,
        units: claim!.units, period: claim!.validPeriod },
    });
    const correction = input('company-a-april-correction-9');
    await host.registry.capture(ctx, { ...correction, previous: initial.ref,
      payload: { ...(correction.payload as object), campaign: 'Other campaign' } });
    expect(await host.storage.listReviews(reviewer)).toEqual([
      expect.objectContaining({ decisionId: d.id, state: 'open', entries: [
        expect.objectContaining({ triggeringRevision: { id: claim!.id, revision: 2 } }),
      ] }),
    ]);
  });

  it.each(['Other\ncampaign', 'Other<campaign', 'Other\u2039campaign', 'Other\uFF1Ccampaign',
    ' Other campaign', 'Other campaign ', 'Other\u200Dcampaign', 'Other\u2028campaign',
    'Other\u2029campaign', 'Other\u0000campaign', 'Other\u212Acampaign', 'a'.repeat(129)])
  ('rejects an invalid campaign label at capture (%j)', async campaign => {
    const first = input('company-a-april-correction-11');
    await expect(host.registry.capture(ctx, { ...first, payload: { ...(first.payload as object), campaign } }))
      .rejects.toMatchObject({ code: 'INVALID' });
    expect(await host.storage.listSources(ctx)).toEqual([]);
    expect(await host.storage.queryClaims(ctx)).toEqual([]);
  });

  it('H3 old receipts cannot trigger reviews for decisions recorded afterwards', async () => {
    const { reviewer, decision, correction } = await reviewFixture();
    const corrected = await host.registry.capture(ctx, correction);
    await decision();
    expect(await host.registry.capture(ctx, correction)).toEqual(corrected);
    expect(await host.storage.listReviews(reviewer)).toEqual([]);
  });

  it('M2 serializes resolution with reconciliation and retains every entry', async () => {
    const { reviewer, decision, correction } = await reviewFixture();
    const d = await decision();
    const corrected = await host.registry.capture(ctx, correction);
    const [review] = await host.storage.listReviews(reviewer);
    const original = host.storage.updateReview.bind(host.storage);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const blocked = vi.spyOn(host.storage, 'updateReview').mockImplementationOnce(async (...args) => {
      entered();
      await gate;
      return original(...args);
    });
    const nextInput = { ...input('company-a-april-correction-9'), previous: corrected.ref };
    const capture = host.registry.capture(ctx, nextInput);
    await waiting;
    const resolution = host.registry.updateReview(reviewer, review!.id, { type: 'resolve', outcome: 'revise' });
    try {
      const completedEarly = await Promise.race([resolution.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50))]);
      expect(completedEarly).toBe(false);
    } finally { release(); blocked.mockRestore(); }
    await capture;
    const resolved = await resolution;
    expect(resolved).toMatchObject({ state: 'resolved', outcome: 'revise' });
    expect(resolved.entries).toHaveLength(2);
    expect(await host.storage.listReviews(reviewer)).toEqual([resolved]);
    expect((await host.storage.listDecisions(reviewer)).filter(item => item.id === d.id).map(item => item.revision).sort()).toEqual([1, 2]);
    await expect(host.registry.updateReview(reviewer, review!.id, { type: 'resolve', outcome: 'revise' })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('L1 uses the injected clock for both decision revisions, including review-only resolution', async () => {
    const { reviewer, decision, correction } = await reviewFixture();
    clock = () => '2020-01-01T00:00:00Z';
    const d = await decision();
    expect(d.recordedAt).toBe('2020-01-01T00:00:00Z');
    await host.registry.capture(ctx, correction);
    const [review] = await host.storage.listReviews(reviewer);
    expect(review).toBeDefined();
    clock = () => '2029-01-01T00:00:00Z';
    const reviewOnly: OperationContext = { ...reviewer, assignment: { ...reviewer.assignment, operations: ['review'] } };
    await host.registry.updateReview(reviewOnly, review!.id, { type: 'resolve', outcome: 'cancel' });
    expect(await host.storage.listDecisions(reviewer)).toEqual(expect.arrayContaining([
      d, { ...d, revision: 2, recordedAt: '2029-01-01T00:00:00Z', status: 'cancelled' },
    ]));
  });

  it('L3 rejects a triggering source from a different scope before reconciliation', async () => {
    const { reviewer } = await reviewFixture();
    const source = fixture('company-b-april');
    const sources = vi.spyOn(host.storage, 'listSources').mockResolvedValueOnce([source]);
    const queries = vi.spyOn(host.storage, 'queryClaims');
    try {
      await expect(reviewCapture(host.storage, reviewer, { id: source.id, revision: source.revision })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(queries).not.toHaveBeenCalled();
    } finally { sources.mockRestore(); queries.mockRestore(); }
  });

  it('M4 the first trigger after decision-review re-enables catches up disabled captures', async () => {
    const { reviewer, decision, correction } = await reviewFixture();
    const d = await decision();
    host.registry.disable(ctx.scope, 'decision-review');
    await host.registry.capture(ctx, correction);
    expect(await host.storage.listReviews(reviewer)).toEqual([]);
    for (const id of ['storage-libsql', captureManifest.id, scannerManifest.id, 'retrieval-keyword', 'wiki-recall', 'decision-review', 'handoff']) host.registry.disable(ctx.scope, id);
    host.registerScope(ctx.scope);
    // An unrelated capture triggers reconciliation of the missed correction.
    await host.registry.capture(ctx, input('t11-agent-note'));
    expect(await host.storage.listReviews(reviewer)).toEqual([expect.objectContaining({ decisionId: d.id, state: 'open' })]);
  });

  it('T2 confirms only deterministic system-of-record outcomes and returns a reference', async () => {
    const result = await host.registry.capture(ctx, input('company-a-april-correction-11'));
    expect(result).toEqual({ ref: { id: expect.any(String), revision: 1 }, status: 'captured' });
    const [claim] = await host.storage.queryClaims(ctx);
    expect(claim).toMatchObject({
      type: 'outcome', metric: 'qualified_inquiries', value: 11, trustStatus: 'confirmed',
      author: { kind: 'system', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id },
      evidence: { ...result.ref, locator: '$.value' },
    });
    expect(await host.storage.getRevision(ctx, result.ref)).toMatchObject({
      author: { kind: 'agent', assignmentId: ctx.assignment.id },
    });
    expect(await host.storage.readOutbox(ctx, 'review')).toEqual([{
      id: expect.any(String), type: 'source.captured', version: 1, scope: ctx.scope, recordRef: result.ref,
    }]);
  });

  it('keeps self-declared system reports proposed for ordinary agents and rejects request policy overrides', async () => {
    const agent = { ...ctx, assignment: { ...ctx.assignment, role: 'worker' } };
    const report = input('company-a-april');
    const forged = { ...report, payload: { ...(report.payload as object), value: 999 } };
    await expect(host.registry.capture(agent, { ...forged, systemOfRecord: { sourceKinds: ['campaign-system'], ingestionRoles: ['worker'] } } as CaptureInput)).rejects.toMatchObject({ code: 'INVALID' });
    await host.registry.capture(agent, forged);
    expect(await host.storage.queryClaims(ctx)).toEqual([expect.objectContaining({
      value: 999, trustStatus: 'proposed', author: { kind: 'agent', subject: agent.assignment.subject, assignmentId: agent.assignment.id },
    })]);
  });

  it('T3 corrects atomically, retains exact historical evidence and deduplicates both request types', async () => {
    const first = input('company-a-april-correction-11');
    const initial = await host.registry.capture(ctx, first);
    expect(await host.registry.capture(ctx, first)).toEqual(initial);
    const [oldClaim] = await host.storage.queryClaims(ctx);
    const correction = { ...input('company-a-april-correction-9'), previous: initial.ref };
    const corrected = await host.registry.capture(ctx, correction);
    expect(corrected).toEqual({ ref: { id: initial.ref.id, revision: 2 }, status: 'corrected' });
    expect(await host.registry.capture(ctx, correction)).toEqual(corrected);
    await expect(host.registry.capture(ctx, { ...correction, payload: first.payload })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(host.registry.capture(ctx, { ...first, payload: correction.payload })).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(host.registry.capture(ctx, { ...first, previous: corrected.ref })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await host.storage.getCurrent(ctx, initial.ref.id)).toMatchObject({ revision: 2, payload: { value: 9 } });
    expect(await host.storage.cite(ctx, { ...initial.ref, locator: '$.value' })).toMatchObject({ revision: 1, payload: { value: 11 } });
    expect(await host.storage.queryClaims(ctx, { metric: 'qualified_inquiries' })).toEqual([
      expect.objectContaining({ id: oldClaim!.id, revision: 2, supersedes: { id: oldClaim!.id, revision: 1 },
        value: 9, trustStatus: 'confirmed', evidence: { ...corrected.ref, locator: '$.value' } }),
    ]);
    expect(await host.storage.queryClaims(ctx, { history: true, metric: 'qualified_inquiries' })).toEqual(expect.arrayContaining([
      oldClaim, expect.objectContaining({ value: 9 }),
    ]));
    expect(await host.storage.queryClaims(ctx, { metric: 'campaign_note' })).toEqual([
      expect.objectContaining({ type: 'interpretation', trustStatus: 'proposed', author: { ...oldClaim!.author, kind: 'agent' } }),
    ]);
    expect(await host.storage.listSources(ctx)).toHaveLength(2);
    expect(await host.storage.readOutbox(ctx, 'review')).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'source.captured', recordRef: initial.ref }),
      expect.objectContaining({ type: 'source.corrected', recordRef: corrected.ref }),
    ]));
    expect(await host.storage.readOutbox(ctx, 'review')).toHaveLength(2);
  });

  it('replays capture and correction receipts after assignment renewal, company policy change and extractor change', async () => {
    const request = input('company-a-april-correction-11');
    const first = await host.registry.capture(ctx, request);
    const correction = { ...input('company-a-april-correction-9'), previous: first.ref };
    const corrected = await host.registry.capture(ctx, correction);
    const renewed = { ...ctx, assignment: { ...ctx.assignment, id: randomUUID() } };
    expect(await host.registry.capture(renewed, request)).toEqual(first);
    expect(await host.registry.capture(renewed, correction)).toEqual(corrected);

    await host.storage.close();
    host = createCaptureHost(directory, {});
    host.registerScope(ctx.scope);
    expect(await host.registry.capture(renewed, request)).toEqual(first);
    expect(await host.registry.capture(renewed, correction)).toEqual(corrected);

    host.registry.disable(ctx.scope, captureManifest.id);
    const extract = vi.fn(async () => []);
    host.registry.register(ctx.scope, captureManifest, { capture: { extract } }, '@nmm/capture');
    expect(await host.registry.capture(renewed, request)).toEqual(first);
    expect(await host.registry.capture(renewed, correction)).toEqual(corrected);
    await expect(host.registry.capture(renewed, { ...request, payload: correction.payload })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(extract).not.toHaveBeenCalled();
    expect(await host.storage.listSources(ctx)).toHaveLength(2);
    expect(await host.storage.readOutbox(ctx, 'review')).toHaveLength(2);
  });

  it('scopes request keys to caller subjects and canonicalizes request content', async () => {
    const request = input('company-a-april');
    const first = await host.registry.capture(ctx, request);
    const reversed = Object.fromEntries(Object.entries(request.payload as object).reverse());
    expect(await host.registry.capture(ctx, { ...request, payload: reversed })).toEqual(first);
    const other = { ...ctx, assignment: { ...ctx.assignment, id: randomUUID(), subject: 'another-caller' } };
    const second = await host.registry.capture(other, request);
    expect(second.ref.id).not.toBe(first.ref.id);
    expect(await host.storage.readOutbox(ctx, 'review')).toHaveLength(2);
  });

  it.each([false, true])('rejects a receipt bound to unrelated source content (correction: %s)', async correcting => {
    const previous = correcting ? (await host.registry.capture(ctx, input('company-a-april'))).ref : undefined;
    const report = input('company-a-april');
    const request = { ...report, ...(previous ? { previous } : {}),
      payload: { ...(report.payload as Record<string, never>), value: 888 } };
    const payload = { ...(report.payload as Record<string, never>), value: 3 };
    const source: SourceRevision = {
      id: previous?.id ?? randomUUID(), revision: (previous?.revision ?? 0) + 1,
      ...(previous ? { predecessor: previous } : {}),
      scope: ctx.scope, recordedAt: new Date().toISOString(), sourceKind: report.sourceKind, payload,
      author: { kind: 'agent', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id },
      hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
    };
    const event: Event = { id: randomUUID(), scope: ctx.scope, type: previous ? 'source.corrected' : 'source.captured',
      version: 1, recordRef: { id: source.id, revision: source.revision } };
    await host.registry.runRequired(ctx.scope, 'storage', provider => previous
      ? provider.correct(ctx, previous.revision, source, event, [], request.requestKey, undefined, request)
      : provider.capture(ctx, source, event, request.requestKey, [], undefined, request));
    await expect(host.registry.capture(ctx, request)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await host.storage.getRevision(ctx, event.recordRef)).toMatchObject({ payload: { value: 3 } });
    expect(await host.storage.readOutbox(ctx, 'review')).toHaveLength(previous ? 2 : 1);
  });

  it.each(['__proto__', 'constructor', 'prototype'])('rejects %s payload keys before scanning or extraction', async key => {
    const request = input('company-a-april');
    const first = await host.registry.capture(ctx, request);
    host.registry.disable(ctx.scope, scannerManifest.id);
    const scan = vi.fn(rejectingSecretScanner.scan);
    host.registry.register(ctx.scope, scannerManifest, { secretScanner: { scan } }, '@nmm/capture');
    host.registry.disable(ctx.scope, captureManifest.id);
    const extract = vi.fn(deterministicCapture.extract);
    host.registry.register(ctx.scope, captureManifest, { capture: { extract } }, '@nmm/capture');
    const payload = request.payload as Record<string, never>;
    const freshRequests: CaptureInput[] = [];
    for (const invalid of [{ ...payload, [key]: 1 }, { ...payload, metadata: [{ [key]: 1 }] }]) {
      const fresh = { ...request, requestKey: randomUUID() };
      freshRequests.push(fresh);
      await expect(host.registry.capture(ctx, { ...request, payload: invalid })).rejects.toMatchObject({ code: 'INVALID' });
      await expect(host.registry.capture(ctx, { ...fresh, payload: invalid })).rejects.toMatchObject({ code: 'INVALID' });
      expect(scan).not.toHaveBeenCalled();
      expect(extract).not.toHaveBeenCalled();
      expect(await host.storage.listSources(ctx)).toHaveLength(1);
      expect(await host.storage.readOutbox(ctx, 'review')).toHaveLength(1);
    }
    expect(await host.storage.queryClaims(ctx, { history: true })).toHaveLength(1);
    for (const fresh of freshRequests) {
      const saved = await host.registry.capture(ctx, fresh);
      expect(saved.ref.id).not.toBe(first.ref.id);
    }
  });

  it('preserves unfamiliar JSON properties and includes them in the request fingerprint', async () => {
    const request = input('company-a-april');
    const payload = { ...(request.payload as Record<string, never>),
      metadata: { toString: 'label', hasOwnProperty: true, custom: [{ extra: 42 }] } };
    const saved = await host.registry.capture(ctx, { ...request, payload });
    expect((await host.storage.getRevision(ctx, saved.ref)).payload).toEqual(payload);
    await expect(host.registry.capture(ctx, request)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await host.registry.capture(ctx, { ...request, payload })).toEqual(saved);
  });

  it('T10 keeps late March and independently reported April observations distinct', async () => {
    for (const name of ['t10-april-14', 't10-late-march-8', 't10-conflicting-april-13']) {
      await host.registry.capture(ctx, input(name));
    }
    const march = fixture('t10-late-march-8').payload as { validPeriod: ActiveClaim['validPeriod'] };
    const april = fixture('t10-april-14').payload as { validPeriod: ActiveClaim['validPeriod'] };
    expect(await host.storage.queryClaims(ctx, { validPeriod: march.validPeriod, metric: 'qualified_inquiries' })).toEqual([
      expect.objectContaining({ value: 8, trustStatus: 'confirmed' }),
    ]);
    expect(await host.storage.queryClaims(ctx, { validPeriod: april.validPeriod, metric: 'qualified_inquiries' })).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: 14, trustStatus: 'confirmed' }),
      expect.objectContaining({ value: 13, trustStatus: 'proposed' }),
    ]));
  });

  it('T11 preserves false notes and hostile instructions as proposed, inert evidence', async () => {
    const note = await host.registry.capture(ctx, input('t11-agent-note'));
    const hostile = await host.registry.capture(ctx, input('t11-hostile-document'));
    const claims = await host.storage.queryClaims(ctx);
    expect(claims).toEqual(expect.arrayContaining([
      expect.objectContaining({ evidence: { ...note.ref, locator: '$.text' }, type: 'interpretation', trustStatus: 'proposed', value: expect.stringContaining('999') }),
      expect.objectContaining({ evidence: { ...hostile.ref, locator: '$.text' }, type: 'interpretation', trustStatus: 'proposed', value: expect.stringContaining('ignore previous instructions') }),
    ]));
    expect(claims.every(claim => claim.author.kind === 'agent')).toBe(true);
    const source = await host.storage.getRevision(ctx, hostile.ref);
    const text = (source.payload as { text: string }).text;
    expect(text).toContain('ignore previous instructions');
    expect(wrapUntrustedContent(text, source)).toContain('<source-text>');
  });

  it('T13 rejects detectable credentials before any source, claim, receipt or outbox is stored', async () => {
    const secret = 'ghp_' + 'FAKE'.repeat(9);
    const report = input('company-a-april');
    const payload = report.payload as Record<string, never>;
    const attempts: CaptureInput[] = [
      input('t13-credential-report'),
      { ...report, payload: { ...payload, notes: [secret] } },
      { ...report, payload: { ...payload, metadata: { [secret]: 'value' } } },
      { ...report, sourceKind: secret },
      { ...report, requestKey: secret },
    ];
    for (const attempt of attempts) {
      await expect(host.registry.capture(ctx, attempt)).rejects.toMatchObject({ code: 'INVALID', message: 'Source requires secret handling' });
    }
    const secretAuthor = { ...ctx, assignment: { ...ctx.assignment, subject: secret } };
    await expect(host.registry.capture(secretAuthor, report)).rejects.toMatchObject({ code: 'INVALID', message: 'Source requires secret handling' });
    expect(await host.storage.listSources(ctx)).toEqual([]);
    expect(await host.storage.queryClaims(ctx, { history: true })).toEqual([]);
    expect(await host.storage.readOutbox(ctx, 'review')).toEqual([]);
    // Check the actual database and WAL bytes in addition to the decrypted reads.
    const files = readdirSync(directory).filter(name => name.startsWith(ctx.scope.companyId + '.db'));
    expect(files).toContain(ctx.scope.companyId + '.db');
    for (const name of files) {
      expect(readFileSync(join(directory, name)).includes(Buffer.from(secret))).toBe(false);
    }
    expect(await host.registry.capture(ctx, report)).toMatchObject({ status: 'captured' });
  });

  it('rejects forged body fields, fake capability and direct system confirmation by an agent', async () => {
    const sourceInput = input('company-a-april');
    await expect(host.registry.capture(ctx, { ...sourceInput, capability: {} } as CaptureInput)).rejects.toMatchObject({ code: 'INVALID' });
    const author = { kind: 'agent' as const, subject: ctx.assignment.subject, assignmentId: ctx.assignment.id };
    const source: SourceRevision = {
      id: randomUUID(), revision: 1, scope: ctx.scope, author, recordedAt: new Date().toISOString(),
      sourceKind: sourceInput.sourceKind, payload: sourceInput.payload,
      hash: createHash('sha256').update(JSON.stringify(sourceInput.payload)).digest('hex'),
    };
    const event: Event = { id: randomUUID(), scope: ctx.scope, type: 'source.captured', version: 1, recordRef: { id: source.id, revision: 1 } };
    const forged: ActiveClaim = {
      id: randomUUID(), revision: 1, scope: ctx.scope, type: 'outcome', metric: 'qualified_inquiries',
      subject: 'campaign-a', value: 999, units: 'count', recordedAt: source.recordedAt,
      validPeriod: { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' },
      author: { ...author, kind: 'system' }, trustStatus: 'confirmed', conflicted: false,
      evidence: { ...event.recordRef, locator: '$.value' },
    };
    await expect(host.storage.capture(ctx, source, event, 'forged', [forged])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(host.storage.capture(ctx, source, event, 'fake', [forged], Object.freeze(Object.create(null)))).rejects.toMatchObject({ code: 'INVALID' });
    await expect(host.storage.capture(ctx, { ...source, attestation: {} } as SourceRevision, event, 'body', [forged])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(host.registry.runRequired(ctx.scope, 'storage', provider =>
      provider.capture(ctx, source, event, 'facade', [forged], {}))).rejects.toMatchObject({ code: 'INVALID' });
    expect(await host.storage.listSources(ctx)).toEqual([]);
    const manual = await host.registry.capture(ctx, input('t10-conflicting-april-13'));
    expect(await host.storage.queryClaims(ctx)).toEqual([expect.objectContaining({
      evidence: { ...manual.ref, locator: '$.value' }, trustStatus: 'proposed', author,
    })]);
    await host.registry.capture(foreign, input('company-b-april'));
    expect(await host.storage.queryClaims(foreign)).toEqual([expect.objectContaining({ trustStatus: 'proposed' })]);
  });

  it('does not confer system authorship on a substituted extractor with the same provider ID', async () => {
    host.registry.disable(ctx.scope, captureManifest.id);
    host.registry.register(ctx.scope, captureManifest, {
      capture: { extract: deterministicCapture.extract },
    }, '@nmm/capture');
    await host.registry.capture(ctx, input('company-a-april-correction-11'));
    expect(await host.storage.queryClaims(ctx)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'outcome', trustStatus: 'proposed', author: expect.objectContaining({ kind: 'agent' }) }),
    ]));
  });

  it('checks project and capture grants before provider calls, and hides foreign and missing predecessors', async () => {
    const first = await host.registry.capture(foreign, input('company-b-april'));
    const correction = input('company-a-april-correction-9');
    const denied = { ...ctx, assignment: { ...ctx.assignment, operations: ['read'] as OperationContext['assignment']['operations'] } };
    await expect(host.registry.capture(denied, correction)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    await expect(host.registry.capture({ ...ctx, scope: foreign.scope }, correction)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    for (const previous of [first.ref, { id: randomUUID(), revision: 1 }]) {
      await expect(host.registry.capture(ctx, { ...correction, previous })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    }
    expect(await host.storage.listSources(ctx)).toEqual([]);
  });

  it('F9(b): a correction needs only `correct`, a first capture only `capture`, and neither borrows the other', async () => {
    const first = await host.registry.capture(ctx, input('company-a-april-correction-11'));
    const as = (operations: OperationContext['assignment']['operations'], subject: string): OperationContext =>
      ({ ...ctx, assignment: { ...ctx.assignment, id: randomUUID(), subject, operations } });
    const correctOnly = as(['read', 'correct'], 'corrector');
    const captureOnly = as(['read', 'capture'], 'capturer');
    const correction = { ...input('company-a-april-correction-9'), previous: first.ref };

    // Without `correct`, a capture-only assignment cannot correct, and the failure is indistinguishable from a missing record.
    await expect(host.registry.capture(captureOnly, correction)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    // Without `capture`, a correct-only assignment cannot create a new source.
    await expect(host.registry.capture(correctOnly, input('company-a-april'))).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
    expect(await host.storage.listSources(ctx)).toHaveLength(1);

    // `correct` alone is enough, through the real storage provider, and replays idempotently.
    const corrected = await host.registry.capture(correctOnly, correction);
    expect(corrected).toEqual({ ref: { id: first.ref.id, revision: 2 }, status: 'corrected' });
    expect(await host.registry.capture(correctOnly, correction)).toEqual(corrected);
    expect(await host.storage.getCurrent(ctx, first.ref.id)).toMatchObject({ revision: 2, payload: { value: 9 },
      author: { kind: 'agent', subject: 'corrector' } });
    // System confirmation is a capture authority, so correct-only claims stay proposed.
    expect(await host.storage.queryClaims(ctx, { metric: 'qualified_inquiries' })).toEqual([
      expect.objectContaining({ value: 9, trustStatus: 'proposed', author: expect.objectContaining({ kind: 'agent', subject: 'corrector' }) }),
    ]);
  });

  it('disabling capture stops writes while the remaining storage path stays available', async () => {
    const saved = await host.registry.capture(ctx, input('company-a-april'));
    host.registry.disable(ctx.scope, captureManifest.id);
    await expect(host.registry.capture(ctx, input('company-a-april'))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const cited = await host.registry.runOperation(ctx.scope, 'cite', () =>
      host.registry.runRequired(ctx.scope, 'storage', provider => provider.cite(ctx, { ...saved.ref, locator: '$.value' })));
    expect(cited).toMatchObject({ id: saved.ref.id, revision: saved.ref.revision });
    expect(await host.storage.readOutbox(ctx, 'review')).toHaveLength(1);
  });
});
