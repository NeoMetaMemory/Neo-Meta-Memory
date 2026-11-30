import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import type { Assignment, CredentialExecutor, CredentialsProvider, ProviderMap } from '../src/index.js';
import { claimSchema, compareTimestamps, formatTimestampNanos, formatTimestampUtc, normalizeCondition, parseTimestampNanos, validPeriodSchema, wikiPageSchema, handoffPageSchema, workLogEntrySchema, exportRecordSchema, learningRecordSchema, providerRoleSchema, idSchema, recordRefSchema, conditionSchema, credentialRecordSchema, MemoryError, reviewSchema, sourceRevisionSchema } from '../src/index.js';

const scope = { level: 'company', companyId: randomUUID() };
const time = '2026-11-29T00:00:00Z';

describe('contracts', () => {
  it('uses the same not-found response for denied and missing records', () => {
    expect(new MemoryError('NOT_FOUND', 'Permission denied').message).toBe(new MemoryError('NOT_FOUND', 'Missing record').message);
  });

  it('rejects credential values, including values nested in storage metadata', () => {
    const credential = {
      handle: randomUUID(), name: 'deploy', scope, allowedUses: [{ tool: 'git', actions: ['push'] }],
      usageNotes: '', owner: 'operator', storage: { kind: 'local' },
    };
    expect(credentialRecordSchema.safeParse(credential).success).toBe(true);
    expect(credentialRecordSchema.safeParse({ ...credential, value: 'synthetic' }).success).toBe(false);
    expect(credentialRecordSchema.safeParse({ ...credential, storage: { kind: 'local', value: 'synthetic' } }).success).toBe(false);
  });

  it('validates condition values and period order', () => {
    const condition = {
      metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10,
      units: 'count', period: { start: time, end: time }, aggregation: 'sum',
    };
    expect(conditionSchema.safeParse(condition).success).toBe(true);
    for (const field of ['metric', 'subject']) {
      expect(conditionSchema.safeParse({ ...condition, [field]: 'free prose' }).success).toBe(true);
      for (const invalid of ['', ' leading', 'trailing ', 'a\nb', 'a\u2039b', 'a\u200Db', 'a\u2028b', 'a\u2029b', 'a\u212Ab', 'a'.repeat(129)]) {
        expect(conditionSchema.safeParse({ ...condition, [field]: invalid }).success).toBe(false);
      }
      expect(conditionSchema.safeParse({ ...condition, [field]: 'a'.repeat(128) }).success).toBe(true);
    }
    for (const field of ['units', 'aggregation']) {
      expect(conditionSchema.safeParse({ ...condition, [field]: 'free prose' }).success).toBe(false);
      expect(conditionSchema.safeParse({ ...condition, [field]: 'a'.repeat(129) }).success).toBe(false);
    }
    expect(conditionSchema.safeParse({ ...condition, value: 'ten' }).success).toBe(false);
    expect(conditionSchema.safeParse({ ...condition, operator: 'between', value: [5, 10] }).success).toBe(true);
    expect(conditionSchema.safeParse({ ...condition, operator: 'between', value: [10, 5] }).success).toBe(false);
  });

  it('requires a review outcome only when resolved', () => {
    const review = { id: randomUUID(), scope, decisionId: randomUUID(), state: 'open', entries: [], owner: 'supervisor', escalationLevel: 0, deadline: time };
    expect(reviewSchema.safeParse(review).success).toBe(true);
    expect(reviewSchema.safeParse({ ...review, outcome: 'proceed' }).success).toBe(false);
    expect(reviewSchema.safeParse({ ...review, state: 'resolved' }).success).toBe(false);
    expect(reviewSchema.safeParse({ ...review, state: 'resolved', outcome: 'proceed' }).success).toBe(true);
    expect(reviewSchema.safeParse({ ...review, supersededReason: 'Premise returned within condition' }).success).toBe(false);
    expect(reviewSchema.safeParse({
      ...review,
      state: 'superseded',
      supersededBy: { id: randomUUID(), revision: 5 },
      supersededReason: 'Premise returned within condition',
    }).success).toBe(true);
  });

  it('requires exactly one source content representation', () => {
    const source = { id: randomUUID(), scope, revision: 1, recordedAt: time, hash: 'hash', author: { kind: 'agent', subject: 'worker', assignmentId: randomUUID() }, sourceKind: 'report' };
    expect(sourceRevisionSchema.safeParse(source).success).toBe(false);
    expect(sourceRevisionSchema.safeParse({ ...source, payload: { inquiries: 12 } }).success).toBe(true);
    expect(sourceRevisionSchema.safeParse({ ...source, payload: 12, tombstone: { reason: 'redacted', redactedBy: 'owner', redactedAt: time } }).success).toBe(false);
  });
});

describe('review regressions', () => {
  it('normalizes validated UUID record identities', () => {
    const id = randomUUID();
    expect(idSchema.parse(id.toUpperCase())).toBe(id);
    expect(recordRefSchema.parse({ id: id.toUpperCase(), revision: 1 }).id).toBe(id);
    expect(idSchema.safeParse('invalid').success).toBe(false);
  });

  it('validates the narrowest containing scope for wiki and handoff and matches work log project', () => {
    const team = { ...scope, level: 'team', teamId: randomUUID() };
    const project = { ...team, level: 'project', projectId: randomUUID() };
    const page = { id: randomUUID(), scope: project, version: 1, card: 'card', overview: 'overview', claimRefs: [], contributingScopes: [project], owner: 'owner' };
    for (const schema of [wikiPageSchema, handoffPageSchema]) {
      expect(schema.safeParse(page).success).toBe(true);
      expect(schema.safeParse({ ...page, scope: team }).success).toBe(false);
      expect(schema.safeParse({ ...page, contributingScopes: [{ ...project, companyId: randomUUID() }] }).success).toBe(false);
      expect(schema.safeParse({ ...page, contributingScopes: [{ ...project, projectId: randomUUID() }] }).success).toBe(false);
      expect(schema.safeParse({ ...page, scope: team, contributingScopes: [project, { ...project, projectId: randomUUID() }] }).success).toBe(true);
    }
    const entry = { id: randomUUID(), assignmentId: randomUUID(), scope: project, projectId: project.projectId, recordedAt: time, done: [], open: [], nextSessionNotes: [], referencedRecords: [] };
    expect(workLogEntrySchema.safeParse(entry).success).toBe(true);
    expect(workLogEntrySchema.safeParse({ ...entry, author: 'worker-alice' }).success).toBe(true);
    expect(workLogEntrySchema.safeParse({ ...entry, author: '' }).success).toBe(false);
    expect(workLogEntrySchema.safeParse({ ...entry, projectId: randomUUID() }).success).toBe(false);
    expect(workLogEntrySchema.safeParse({ ...entry, scope: team }).success).toBe(false);
  });

  it('defines typed learning and export records and sharing roles', () => {
    const outcomeId = randomUUID();
    const fields = { workflowType: 'campaign', actionCategory: 'repeat', metric: 'inquiries', value: 12, units: 'count', period: { start: time, end: time } };
    const record = { ...fields, outcomeId, revision: 1 };
    expect(exportRecordSchema.safeParse(record).success).toBe(true);
    expect(exportRecordSchema.safeParse({ ...record, secret: 'synthetic' }).success).toBe(false);
    const learning = { id: randomUUID(), store: { kind: 'platform' }, generalization: { ...fields, aggregation: 'median', sampleCount: 5 }, contributingOutcomes: [{ id: outcomeId, revision: 1 }], contributingCompanies: [scope.companyId], rebuildCheckpoint: 'checkpoint' };
    expect(learningRecordSchema.safeParse(learning).success).toBe(true);
    expect(learningRecordSchema.safeParse({ ...learning, contributingOutcomes: [] }).success).toBe(false);
    expect(providerRoleSchema.parse('sharingPolicy')).toBe('sharingPolicy');
    expect(providerRoleSchema.parse('learningExport')).toBe('learningExport');
    expectTypeOf<CredentialExecutor['useCredential']>().parameters.toEqualTypeOf<[Assignment, string, string, string]>();
    expectTypeOf<CredentialsProvider>().not.toHaveProperty('useCredential');
    expectTypeOf<ProviderMap>().not.toHaveProperty('credentialExecutor');
  });

  it('rejects duplicate triggering record revisions regardless of UUID case', () => {
    const id = randomUUID();
    const entry = { triggeringRevision: { id, revision: 1 }, reason: 'changed', recordedAt: time };
    const review = { id: randomUUID(), scope, decisionId: randomUUID(), state: 'open', entries: [entry], owner: 'supervisor', escalationLevel: 0, deadline: time };
    expect(reviewSchema.safeParse(review).success).toBe(true);
    expect(reviewSchema.safeParse({ ...review, entries: [entry, { ...entry, triggeringRevision: { id: id.toUpperCase(), revision: 1 } }] }).success).toBe(false);
    expect(reviewSchema.safeParse({ ...review, entries: [entry, { ...entry, triggeringRevision: { id, revision: 2 } }] }).success).toBe(true);
  });

  it('accepts value-free claim tombstones and requires contiguous source lineage', () => {
    const tombstone = { id: randomUUID(), scope, revision: 1, hash: 'hash', reason: 'redacted', redactedBy: 'owner', redactedAt: time };
    expect(claimSchema.safeParse(tombstone).success).toBe(true);
    expect(claimSchema.safeParse({ ...tombstone, value: 'synthetic' }).success).toBe(false);
    const source = { id: randomUUID(), scope, revision: 1, recordedAt: time, hash: 'hash', author: { kind: 'agent', subject: 'worker', assignmentId: randomUUID() }, sourceKind: 'report', payload: 12 };
    const predecessor = { id: source.id.toUpperCase(), revision: 1 };
    expect(sourceRevisionSchema.safeParse({ ...source, predecessor }).success).toBe(false);
    expect(sourceRevisionSchema.safeParse({ ...source, revision: 2 }).success).toBe(false);
    expect(sourceRevisionSchema.safeParse({ ...source, revision: 2, predecessor }).success).toBe(true);
    expect(sourceRevisionSchema.safeParse({ ...source, revision: 3, predecessor }).success).toBe(false);
    expect(sourceRevisionSchema.safeParse({ ...source, revision: 2, predecessor: { ...predecessor, id: randomUUID() } }).success).toBe(false);
  });

  it('orders sub-millisecond timestamps across +0530/+05:30/Z and rejects reversed sub-millisecond periods', () => {
    // 14:30:00+0530 === 09:00:00Z, so .000002+0530 is 1 microsecond AFTER .000001Z
    expect(compareTimestamps('2026-05-01T14:30:00.000002+0530', '2026-05-01T09:00:00.000001Z')).toBe(1);
    expect(compareTimestamps('2026-05-01T09:00:00.000001Z', '2026-05-01T14:30:00.000002+0530')).toBe(-1);
    expect(compareTimestamps('2026-05-01T14:30:00.000002+0530', '2026-05-01T14:30:00.000002+05:30')).toBe(0);
    // Same wall-clock 09:00:00: +0530 is 5h30m earlier than Z
    expect(compareTimestamps('2026-05-01T09:00:00.000002+0530', '2026-05-01T09:00:00.000001Z')).toBe(-1);
    expect(parseTimestampNanos('2026-05-01T14:30:00.000002+0530') > parseTimestampNanos('2026-05-01T09:00:00.000001Z')).toBe(true);

    // Inverted sub-millisecond period (.000002Z -> .000001Z) must be rejected by schema
    expect(validPeriodSchema.safeParse({
      start: '2026-05-01T00:00:00.000002Z',
      end: '2026-05-01T00:00:00.000001Z',
    }).success).toBe(false);
    expect(validPeriodSchema.safeParse({
      start: '2026-05-01T00:00:00.000001Z',
      end: '2026-05-01T00:00:00.000002Z',
    }).success).toBe(true);
  });

  it('canonicalizes equivalent condition period timestamps at full precision', () => {
    const zeroEquivalents = [
      '2026-11-01T00:00:00Z',
      '2026-11-01T00:00Z',
      '2026-11-01T00:00:00.000Z',
      '2026-11-01T05:30:00+05:30',
      '2026-11-01T05:30+05:30',
      '2026-11-01T05:30:00.000000+0530',
      '2026-10-31T20:00:00-04:00',
    ];
    for (const variant of zeroEquivalents) {
      expect(formatTimestampUtc(variant)).toBe('2026-11-01T00:00:00Z');
      expect(formatTimestampNanos(parseTimestampNanos(variant))).toBe('2026-11-01T00:00:00Z');
    }

    const subMsVariants = [
      '2026-11-01T00:00:00.000001234Z',
      '2026-11-01T00:00:00.000001234000Z',
      '2026-11-01T05:30:00.000001234+05:30',
      '2026-11-01T05:30:00.00000123400+0530',
    ];
    for (const variant of subMsVariants) {
      expect(formatTimestampUtc(variant)).toBe('2026-11-01T00:00:00.000001234Z');
      expect(formatTimestampNanos(parseTimestampNanos(variant))).toBe('2026-11-01T00:00:00.000001234Z');
    }

    const canonicalCond = normalizeCondition({
      metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count',
      period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' }, aggregation: 'latest',
    });
    for (const startVariant of zeroEquivalents) {
      expect(normalizeCondition({
        ...canonicalCond,
        period: { start: startVariant, end: '2026-12-01T05:30+0530' },
      })).toEqual(canonicalCond);
    }
  });
});

describe('compile-time contracts', () => {
  const eventReadonlyFixture = fileURLToPath(new URL('./fixtures/event-readonly.ts', import.meta.url));
  const storageClaimsFixture = fileURLToPath(new URL('./fixtures/storage-claims.ts', import.meta.url));
  let program: ts.Program;

  beforeAll(() => {
    program = ts.createProgram([eventReadonlyFixture, storageClaimsFixture], {
      strict: true, noEmit: true, skipLibCheck: true,
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext,
    });
  }, 60_000);

  function diagnosticsFor(fixturePath: string): string[] {
    const sourceFile = program.getSourceFile(fixturePath);
    if (!sourceFile) throw new Error(`Missing TypeScript source file: ${fixturePath}`);
    return ts.getPreEmitDiagnostics(program, sourceFile)
      .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  }

  it('rejects mutations of subscriber events and nested fields at compile time', () => {
    expect(diagnosticsFor(eventReadonlyFixture)).toEqual([]);
  }, 30_000);

  it('R15 requires explicit active claim arrays at compile time', () => {
    expect(diagnosticsFor(storageClaimsFixture)).toEqual([]);
  }, 30_000);
});
