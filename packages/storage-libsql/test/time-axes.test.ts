import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActiveClaim, Assignment, Event, OperationContext, SourceRevision } from '@nmm/contracts';
import { LibsqlStorage } from '../src/index.js';
import { sha256 } from '../src/database.js';

const now = '2026-11-29T08:00:00Z';
const period = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };

function context(companyId = randomUUID()): OperationContext {
  const assignment: Assignment = {
    id: randomUUID(), issuerId: randomUUID(), subject: 'test actor', companyId,
    teamId: randomUUID(), projectId: randomUUID(), role: 'person',
    operations: ['read', 'capture', 'correct', 'record_work', 'decide', 'review', 'redact', 'admin'],
    tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z',
  };
  return { assignment, scope: { level: 'project', companyId, teamId: assignment.teamId, projectId: assignment.projectId } };
}
function record(ctx: OperationContext, value = 12, previous?: SourceRevision) {
  const payload = { value, marker: 'synthetic-campaign-marker' };
  const source: SourceRevision = {
    id: previous?.id ?? randomUUID(), scope: ctx.scope, revision: (previous?.revision ?? 0) + 1,
    ...(previous ? { predecessor: { id: previous.id, revision: previous.revision } } : {}),
    recordedAt: now, hash: sha256(JSON.stringify(payload)), sourceKind: 'report', payload,
    author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id },
  };
  const event: Event = { id: randomUUID(), scope: ctx.scope, type: previous ? 'source.corrected' : 'source.captured',
    version: 1, recordRef: { id: source.id, revision: source.revision } };
  const claim: ActiveClaim = {
    id: randomUUID(), scope: ctx.scope, revision: 1, type: 'outcome', metric: 'inquiries',
    subject: 'campaign', value, units: 'count', validPeriod: period, recordedAt: now,
    author: source.author, trustStatus: 'confirmed', conflicted: false,
    evidence: { ...event.recordRef, locator: '$.value' },
  };
  return { source, event, claim };
}

describe('valid and recording time axes', () => {
  it('keeps periods and independent sources separate, with historical citations', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nmm-time-axes-'));
    const store = new LibsqlStorage(directory);
    const ctx = context();
    const other = context();
    const april = { start: '2026-04-01T00:00:00Z', end: '2026-05-01T00:00:00Z' };
    const march = { start: '2026-03-01T00:00:00Z', end: april.start };
    function fixture(value: number, recordedAt: string, validPeriod = april, previous?: SourceRevision) {
      const item = record(ctx, value, previous);
      item.source.recordedAt = recordedAt;
      item.claim.recordedAt = recordedAt;
      item.claim.validPeriod = validPeriod;
      return item;
    }
    async function capture(item: ReturnType<typeof fixture>) {
      await store.capture(ctx, item.source, item.event, randomUUID(), [item.claim]);
    }
    try {
      await store.initializeCompany(ctx.assignment.companyId);
      await store.initializeCompany(other.assignment.companyId);
      const first = fixture(14, '2026-05-02T09:00:00Z');
      const late = fixture(8, '2026-05-05T09:00:00Z', march);
      const competitor = fixture(13, '2026-05-06T09:00:00Z');
      const older = { ...first.claim, id: randomUUID(), value: 15, recordedAt: '2026-05-02T08:00:00Z', evidence: { ...first.claim.evidence, locator: '$.notes[0]' } };
      const oldest = { ...older, id: randomUUID(), value: 16, recordedAt: '2026-05-02T07:00:00Z', evidence: { ...first.claim.evidence, locator: '$.notes[1]' } };
      await store.capture(ctx, first.source, first.event, randomUUID(), [oldest, older, first.claim]);
      await capture(late);
      expect(await store.queryClaims(ctx, { validPeriod: april })).toEqual([first.claim]);
      expect(await store.queryClaims(ctx, { validPeriod: march })).toEqual([late.claim]);
      expect(await store.queryClaims(ctx, { validPeriod: march, recordedAt: first.source.recordedAt })).toEqual([]);
      await capture(competitor);
      const disputed = await store.queryClaims(ctx, { validPeriod: april });
      expect(disputed).toHaveLength(2);
      expect((await store.queryClaims(ctx, { validPeriod: april, history: true })).map(c => c.value).sort()).toEqual([13, 14, 15, 16]);
      expect(disputed).toEqual(expect.arrayContaining([{ ...first.claim, conflicted: true }, { ...competitor.claim, conflicted: true }]));
      expect(await store.queryClaims(ctx, { validPeriod: april, recordedAt: late.source.recordedAt })).toEqual([first.claim]);
      expect(await store.queryClaims(ctx, { validPeriod: march })).toEqual([late.claim]);
      await expect(store.cite(ctx, competitor.claim.evidence, { recordedAt: late.source.recordedAt })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(store.cite(ctx, first.claim.evidence, { validPeriod: march })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await store.cite(ctx, first.claim.evidence, { validPeriod: april, recordedAt: first.source.recordedAt })).toEqual(first.source);
      const corrected = fixture(14, '2026-05-07T09:00:00Z', april, competitor.source);
      await store.correct(ctx, 1, corrected.source, corrected.event, [corrected.claim], randomUUID());
      const resolved = await store.queryClaims(ctx, { validPeriod: april });
      expect(resolved.map(c => c.value)).toEqual([14, 14]);
      expect(resolved.every(c => !c.conflicted)).toBe(true);
      expect(await store.queryClaims(ctx, { validPeriod: april, recordedAt: competitor.source.recordedAt })).toEqual(disputed);
      expect(await store.cite(ctx, competitor.claim.evidence, { validPeriod: april })).toEqual(competitor.source);
      expect(await store.queryClaims(other)).toEqual([]);
      const may = { start: '2026-05-01T00:00:00Z', end: '2026-06-01T00:00:00Z' };
      const trusted = fixture(20, '2026-05-08T09:00:00Z', may);
      const newerProposed = { ...trusted.claim, id: randomUUID(), value: 21, trustStatus: 'proposed' as const,
        recordedAt: '2026-05-08T10:00:00Z', evidence: { ...trusted.claim.evidence, locator: '$.notes[0]' } };
      await store.capture(ctx, trusted.source, trusted.event, randomUUID(), [newerProposed, trusted.claim]);
      expect(await store.queryClaims(ctx, { validPeriod: may })).toEqual([trusted.claim]);
      await expect(store.cite(other, first.claim.evidence)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      await store.close();
      try { rmSync(directory, { recursive: true, force: true }); }
      catch (error) { if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
    }
  });
});
