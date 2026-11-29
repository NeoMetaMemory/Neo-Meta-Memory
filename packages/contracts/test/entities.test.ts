import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { conditionSchema, credentialRecordSchema, MemoryError, reviewSchema, sourceRevisionSchema } from '../src/index.js';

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
  });

  it('requires exactly one source content representation', () => {
    const source = { id: randomUUID(), scope, revision: 1, recordedAt: time, hash: 'hash', author: { kind: 'agent', subject: 'worker', assignmentId: randomUUID() }, sourceKind: 'report' };
    expect(sourceRevisionSchema.safeParse(source).success).toBe(false);
    expect(sourceRevisionSchema.safeParse({ ...source, payload: { inquiries: 12 } }).success).toBe(true);
    expect(sourceRevisionSchema.safeParse({ ...source, payload: 12, tombstone: { reason: 'redacted', redactedBy: 'owner', redactedAt: time } }).success).toBe(false);
  });
});
