import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sourceRevisionSchema } from '@nmm/contracts';
import type { CaptureInput, Condition, OperationContext, Scope } from '@nmm/contracts';
import { evaluateCondition } from '@nmm/decision-review';
import { createCaptureHost } from '../src/composition.js';

function fixture(name: string) {
  return sourceRevisionSchema.parse(JSON.parse(readFileSync(new URL('../../../fixtures/' + name + '.json', import.meta.url), 'utf8')));
}

function context(scope: Scope, subject: string, role: string, operations: OperationContext['assignment']['operations']): OperationContext {
  if (scope.level !== 'project') throw new Error('Project required');
  return { scope, assignment: {
    id: randomUUID(), issuerId: randomUUID(), subject, role,
    companyId: scope.companyId, teamId: scope.teamId, projectId: scope.projectId,
    operations, tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z',
  } };
}

describe('host claim confirmation', () => {
  let directory: string;
  let host: ReturnType<typeof createCaptureHost>;
  let clock: string;
  const april = fixture('company-a-april');
  const scope = april.scope;
  // System of record, an agent that only proposes, and a person who reviews.
  const reporter = context(scope, 'reporter', 'ingestion', ['read', 'capture', 'correct', 'decide', 'review']);
  const worker = context(scope, 'agent-worker', 'worker', ['read', 'capture']);
  const person = () => context(scope, 'maria', 'human', ['read', 'review']);

  const proposal = (value: number): CaptureInput => ({
    sourceKind: 'agent-note', requestKey: randomUUID(),
    payload: { ...(april.payload as Record<string, unknown>), sourceKind: 'agent-note', value },
  });
  const report = (): CaptureInput => ({ sourceKind: april.sourceKind, payload: april.payload!, requestKey: randomUUID() });

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'nmm-host-review-'));
    clock = '2026-05-01T09:00:00Z';
    host = createCaptureHost(directory, { [scope.companyId]: { sourceKinds: ['campaign-system', 'agent-note'], ingestionRoles: ['ingestion'] } }, () => clock);
    await host.storage.initializeCompany(scope.companyId);
    host.registerScope(scope);
  });

  afterEach(async () => {
    await host.storage.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    expect(existsSync(directory)).toBe(false);
  });

  async function decide(premiseValue = 12) {
    const [premise] = (await host.storage.queryClaims(reporter)).filter(claim => claim.value === premiseValue);
    const condition: Condition = { metric: premise!.metric, subject: premise!.subject, operator: '>=', value: 10,
      units: premise!.units, period: premise!.validPeriod };
    const decision = await host.registry.recordDecision(reporter, { owner: reporter.assignment.subject, action: 'Repeat campaign',
      alternatives: ['Pause'], evidenceRefs: [{ id: premise!.id, revision: premise!.revision }], condition });
    return { premise: premise!, condition, decision };
  }

  it('R5 a failed reconciliation does not fail the confirmation, and repeating it reconciles without CONFLICT', async () => {
    await host.registry.capture(reporter, report());
    const { decision } = await decide();
    clock = '2026-05-02T09:00:00Z';
    await host.registry.capture(worker, proposal(8));
    const proposed = (await host.storage.queryClaims(reporter)).find(claim => claim.trustStatus === 'proposed')!;

    clock = '2026-05-03T09:00:00Z';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fail = vi.spyOn(host.storage, 'listReviews').mockRejectedValueOnce(new Error('private review content'));
    try {
      const confirmed = await host.registry.confirmClaim(person(), proposed.id, 'confirm');
      expect(confirmed).toMatchObject({ id: proposed.id, revision: 2, trustStatus: 'confirmed' });
      expect(log.mock.calls).toEqual([['Post-confirmation review reconciliation failed; retry pending']]);
      expect(JSON.stringify(log.mock.calls)).not.toContain('private');
      expect(await host.storage.listReviews(reporter)).toEqual([]);

      // The caller retries: the same revision comes back, and this time the review is opened.
      const again = await host.registry.confirmClaim(person(), proposed.id, 'confirm');
      expect(again).toEqual(confirmed);
      expect(await host.storage.readClaimLineage(reporter)).toHaveLength(3);
      const reviews = await host.storage.listReviews(reporter);
      expect(reviews).toEqual([expect.objectContaining({ decisionId: decision.id, state: 'open' })]);
      expect(reviews[0]!.entries.map(entry => entry.triggeringRevision)).toEqual([{ id: proposed.id, revision: 2 }]);
      // A third try changes nothing.
      expect(await host.registry.confirmClaim(person(), proposed.id, 'confirm')).toEqual(confirmed);
      expect(await host.storage.listReviews(reporter)).toEqual(reviews);
    } finally { log.mockRestore(); fail.mockRestore(); }
  });

  it('R8 a different person repeating a confirmation gets CONFLICT and nothing re-triggers', async () => {
    await host.registry.capture(reporter, report());
    await decide();
    clock = '2026-05-02T09:00:00Z';
    await host.registry.capture(worker, proposal(8));
    const proposed = (await host.storage.queryClaims(reporter)).find(claim => claim.trustStatus === 'proposed')!;
    clock = '2026-05-03T09:00:00Z';
    const confirmed = await host.registry.confirmClaim(person(), proposed.id, 'confirm');
    const reviews = await host.storage.listReviews(reporter);
    const lineage = await host.storage.readClaimLineage(reporter);
    const other = context(scope, 'colleague', 'human', ['read', 'review']);
    await expect(host.registry.confirmClaim(other, proposed.id, 'confirm')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await host.storage.readClaimLineage(reporter)).toEqual(lineage);
    expect(await host.storage.listReviews(reporter)).toEqual(reviews);
    // The person who confirmed may still repeat it.
    expect(await host.registry.confirmClaim(person(), proposed.id, 'confirm')).toEqual(confirmed);
  });

  it('R9 confirming a cited proposal opens no review, and rejecting one opens exactly one, on the confirmation clock', async () => {
    const draft = async (value: number) => {
      await host.registry.capture(worker, proposal(value));
      const claim = (await host.storage.queryClaims(reporter)).filter(item => item.trustStatus === 'proposed' && item.value === value)[0]!;
      await host.registry.recordDecision(reporter, { owner: reporter.assignment.subject, action: 'Repeat campaign',
        alternatives: ['Pause'], evidenceRefs: [{ id: claim.id, revision: claim.revision }] });
      return claim;
    };
    clock = '2026-05-02T09:00:00Z';
    const confirmedOne = await draft(8);
    const rejectedOne = await draft(7);
    clock = '2026-05-20T10:00:00Z';
    await host.registry.confirmClaim(person(), confirmedOne.id, 'confirm');
    expect(await host.storage.listReviews(reporter)).toEqual([]);
    await host.registry.confirmClaim(person(), rejectedOne.id, 'reject');
    const reviews = await host.storage.listReviews(reporter);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ state: 'open', deadline: '2026-05-21T10:00:00Z' });
    expect(reviews[0]!.entries).toEqual([expect.objectContaining({ triggeringRevision: { id: rejectedOne.id, revision: 2 }, recordedAt: '2026-05-20T10:00:00Z' })]);
  });

  it('R6 a late confirmation of an older proposal does not outrank a newer system-of-record value', async () => {
    clock = '2026-05-01T09:00:00Z';
    await host.registry.capture(worker, proposal(8));
    const proposed = (await host.storage.queryClaims(reporter)).find(claim => claim.trustStatus === 'proposed')!;
    clock = '2026-05-02T09:00:00Z';
    await host.registry.capture(reporter, report());
    const { condition } = await decide(12);
    const system = (await host.storage.queryClaims(reporter)).find(claim => claim.trustStatus === 'confirmed')!;

    clock = '2026-05-09T09:00:00Z';
    const confirmed = await host.registry.confirmClaim(person(), proposed.id, 'confirm');
    expect(confirmed).toMatchObject({ recordedAt: '2026-05-01T09:00:00Z', confirmedAt: '2026-05-09T09:00:00Z', trustStatus: 'confirmed' });

    // Both sources are confirmed now. Precedence and trust tie, so the newer observation wins.
    const current = await host.storage.queryClaims(reporter);
    const evaluation = evaluateCondition(condition, current);
    expect(evaluation).toMatchObject({ status: 'satisfied', currentValue: 12, conflicted: true });
    expect(evaluation.usedClaims).toEqual([{ id: system.id, revision: system.revision }]);
    // Two confirmed values disagree, so the owner is asked to judge. The review reports the conflict, not a violation.
    const reviews = await host.storage.listReviews(reporter);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]!.entries[0]).toMatchObject({ reason: 'Conflicting confirmed claims require owner judgment' });
  });

  it('R7 an agent cannot confirm, even one holding review, and a person cannot confirm their own claim', async () => {
    await host.registry.capture(worker, proposal(8));
    const proposed = (await host.storage.queryClaims(reporter)).find(claim => claim.trustStatus === 'proposed')!;
    const agentReviewer = context(scope, 'agent-reviewer', 'worker', ['read', 'review']);
    const authorWithReview = { ...worker, assignment: { ...worker.assignment, role: 'human', operations: ['read', 'capture', 'review'] as const } };
    const missing = await host.registry.confirmClaim(person(), randomUUID(), 'confirm').catch(error => error);
    for (const caller of [agentReviewer, worker, reporter, authorWithReview as unknown as OperationContext]) {
      const denied = await host.registry.confirmClaim(caller, proposed.id, 'confirm').catch(error => error);
      expect(denied).toMatchObject({ code: 'NOT_FOUND', message: missing.message });
    }
    expect((await host.storage.readClaimLineage(reporter)).filter(claim => claim.id === proposed.id)).toHaveLength(1);
    expect(await host.registry.confirmClaim(person(), proposed.id, 'confirm')).toMatchObject({ revision: 2, trustStatus: 'confirmed' });
  });
});
