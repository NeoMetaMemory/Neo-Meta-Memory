import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Assignment, Claim, Decision, Event, OperationContext, Review, SourceRevision, WorkLogEntry } from '@nmm/contracts';
import { LibsqlStorage } from '../src/index.js';
import { Database, sha256 } from '../src/database.js';
import { KeyStore } from '../src/keys.js';

const now = '2026-11-29T08:00:00Z';
const period = { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' };

function context(companyId = randomUUID()): OperationContext {
  const assignment: Assignment = {
    id: randomUUID(), issuerId: randomUUID(), subject: 'test actor', companyId,
    teamId: randomUUID(), projectId: randomUUID(), role: 'test',
    operations: ['read', 'capture', 'correct', 'record_work', 'decide', 'review', 'redact', 'admin'],
    tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z',
  };
  return { assignment, scope: { level: 'project', companyId, teamId: assignment.teamId, projectId: assignment.projectId } };
}
function admin(ctx: OperationContext): OperationContext {
  return { assignment: ctx.assignment, scope: { level: 'company', companyId: ctx.assignment.companyId } };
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
  const claim: Claim = {
    id: randomUUID(), scope: ctx.scope, revision: 1, type: 'outcome', metric: 'inquiries',
    subject: 'campaign', value, units: 'count', validPeriod: period, recordedAt: now,
    author: source.author, trustStatus: 'confirmed', conflicted: false,
    evidence: { ...event.recordRef, locator: '$.value' },
  };
  return { source, event, claim };
}

describe('encrypted libSQL storage', () => {
  let directory: string;
  let store: LibsqlStorage;
  let connections: LibsqlStorage[];
  let ctx: OperationContext;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'nmm-storage-test-'));
    connections = [];
    store = new LibsqlStorage(directory);
    connections.push(store);
    ctx = context();
    await store.initializeCompany(ctx.assignment.companyId);
  });
  afterEach(async () => {
    await Promise.all(connections.map(connection => connection.close()));
    // Native prepared statement handles may live until the Windows worker exits.
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  });
  function secondConnection(): LibsqlStorage {
    const connection = new LibsqlStorage(directory);
    connections.push(connection);
    return connection;
  }
  async function capture(value = 12) {
    const fixture = record(ctx, value);
    await store.capture(ctx, fixture.source, fixture.event, randomUUID(), [fixture.claim]);
    return fixture;
  }
  function companyKey(): Buffer {
    const keys = new KeyStore(directory);
    try { return keys.get(ctx.assignment.companyId); }
    finally { keys.close(); }
  }

  it('initializes two isolated encrypted company stores and reopens offline', async () => {
    const other = context();
    await store.initializeCompany(other.assignment.companyId);
    const fixture = await capture();
    const second = record(other, 7);
    await store.capture(other, second.source, second.event, 'other', [second.claim]);
    const reopened = secondConnection();
    expect(await reopened.getCurrent(ctx, fixture.source.id)).toEqual(fixture.source);
    expect(await reopened.cite(ctx, { ...fixture.event.recordRef, locator: '$.value' })).toEqual(fixture.source);
    expect(await reopened.listSources(other)).toEqual([second.source]);
    expect(await reopened.queryClaims(ctx, { metric: 'inquiries', subject: 'campaign', validPeriod: period })).toEqual([fixture.claim]);
    expect(await reopened.queryClaims(ctx, { metric: 'other' })).toEqual([]);
    const bytes = readFileSync(join(directory, ctx.assignment.companyId + '.db'));
    expect(bytes.subarray(0, 16).toString()).not.toBe('SQLite format 3\0');
    expect(bytes.includes(Buffer.from('synthetic-campaign-marker'))).toBe(false);
    expect(existsSync(join(directory, 'audit.db'))).toBe(true);
  });

  it('rejects a wrong company key on open', async () => {
    const other = context();
    await store.initializeCompany(other.assignment.companyId);
    const keys = new KeyStore(directory);
    const key = keys.get(other.assignment.companyId);
    try {
      await expect(Database.open(join(directory, ctx.assignment.companyId + '.db'), key)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    } finally { key.fill(0); keys.close(); }
  });

  it('rolls back source, claims, head and receipt when the outbox insert conflicts', async () => {
    const existing = await capture();
    const next = record(ctx, 9);
    const duplicateEvent = { ...next.event, id: existing.event.id };
    await expect(store.capture(ctx, next.source, duplicateEvent, 'rollback', [next.claim])).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(store.getCurrent(ctx, next.source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.queryClaims(ctx)).toEqual([existing.claim]);
    expect(await store.readOutbox(ctx, 'worker')).toEqual([existing.event]);
    await expect(store.capture(ctx, next.source, next.event, 'rollback', [next.claim])).resolves.toEqual(next.source);
  });

  it('deduplicates capture by request key and rejects changed content', async () => {
    const first = record(ctx);
    const replay = record(ctx);
    await store.capture(ctx, first.source, first.event, 'same', [first.claim]);
    expect(await store.capture(ctx, replay.source, replay.event, 'same', [replay.claim])).toEqual(first.source);
    const changed = record(ctx, 9);
    await expect(store.capture(ctx, changed.source, changed.event, 'same', [changed.claim])).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await store.listSources(ctx)).toHaveLength(1);
    expect(await store.queryClaims(ctx)).toHaveLength(1);
    expect(await store.readOutbox(ctx, 'worker')).toHaveLength(1);
  });

  it('allows exactly one concurrent correction across two connections', async () => {
    const first = await capture();
    const a = record(ctx, 11, first.source);
    const b = record(ctx, 9, first.source);
    const second = secondConnection();
    expect(await second.isAvailable(ctx.scope)).toBe(true);
    const results = await Promise.allSettled([
      store.correct(ctx, 1, a.source, a.event, [a.claim]),
      second.correct(ctx, 1, b.source, b.event, [b.claim]),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT' } });
    expect((await store.getCurrent(ctx, first.source.id)).revision).toBe(2);
    expect(await store.getRevision(ctx, first.event.recordRef)).toEqual(first.source);
    expect(await store.readOutbox(ctx, 'worker')).toHaveLength(2);
  });

  it('keeps a single open review and unique entries under concurrent replay', async () => {
    const first = await capture();
    const decision: Decision = { id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now,
      owner: 'owner', status: 'approved', action: 'repeat', alternatives: ['stop'],
      evidenceRefs: [{ id: first.claim.id, revision: 1 }],
      condition: { metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10,
        units: 'count', period, aggregation: 'sum' } };
    await store.recordDecision(ctx, decision);
    const review: Review = { id: randomUUID(), scope: ctx.scope, decisionId: decision.id,
      condition: decision.condition!, state: 'open', entries: [{ triggeringRevision: first.event.recordRef,
        reason: 'premise changed', recordedAt: now }], owner: 'owner', escalationLevel: 0, deadline: now };
    const second = secondConnection();
    await second.isAvailable(ctx.scope);
    const [a, b] = await Promise.all([store.createReview(ctx, review), second.createReview(ctx, { ...review, id: randomUUID() })]);
    expect(a).toEqual(b);
    expect(a.entries).toHaveLength(1);
    expect(await store.listReviews(ctx, { state: 'open' })).toEqual([a]);
    const resolved = await store.updateReview(ctx, { ...a, state: 'resolved', outcome: 'revise' }, 'open');
    expect(resolved.state).toBe('resolved');
    expect(await store.listReviews(ctx, { state: 'open' })).toEqual([]);
    expect(await second.createReview(ctx, { ...review, id: randomUUID() })).toEqual(resolved);
    expect(await store.listReviews(ctx)).toEqual([resolved]);
  });

  it('backs up and restores an encrypted snapshot with matching integrity digest', async () => {
    const first = await capture();
    const backup = join(directory, 'backup.db');
    const restored = join(directory, 'restored.db');
    const manifest = await store.backup(admin(ctx), backup);
    await expect(store.restore(admin(ctx), backup, { ...manifest, digest: 'invalid' }, restored)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(existsSync(restored)).toBe(false);
    await store.restore(admin(ctx), backup, manifest, restored);
    const key = companyKey();
    const db = await Database.open(restored, key, false, false);
    try {
      expect(await db.digest()).toBe(manifest.digest);
      expect(await db.list<SourceRevision>('source_revisions', JSON.stringify(Object.fromEntries(Object.entries(ctx.scope).sort())))).toEqual([first.source]);
      expect(readFileSync(restored).subarray(0, 16).toString()).not.toBe('SQLite format 3\0');
    } finally { key.fill(0); await db.close(); }
  });

  it('redacts source and dependent claim content while retaining a tombstone and audit trail', async () => {
    const first = await capture();
    const redacted = await store.redact(ctx, first.event.recordRef, 'sensitive material');
    expect(redacted).toMatchObject({ id: first.source.id, hash: first.source.hash, tombstone: { reason: 'sensitive material', redactedBy: ctx.assignment.subject } });
    expect(redacted.payload).toBeUndefined();
    expect(await store.getCurrent(ctx, first.source.id)).toEqual(redacted);
    expect(await store.queryClaims(ctx)).toEqual([]);
    expect(await store.readOutbox(ctx, 'worker')).toHaveLength(2);
    expect((await store.listAudit(admin(ctx))).map(event => event.result)).toEqual(['requested', 'completed']);
    const backup = join(directory, 'redacted.db');
    await store.backup(admin(ctx), backup);
    const key = companyKey();
    const db = await Database.open(backup, key, false, false);
    try {
      const rows = await db.sql('SELECT body FROM claims UNION ALL SELECT body FROM source_revisions');
      expect(JSON.stringify(rows)).not.toContain('synthetic-campaign-marker');
      expect(JSON.stringify(rows)).not.toContain('inquiries');
    } finally { key.fill(0); await db.close(); }
  });

  it('purges the wrapped key and prevents opening both live store and backup', async () => {
    const first = await capture();
    const backup = join(directory, 'purge-backup.db');
    const manifest = await store.backup(admin(ctx), backup);
    const second = secondConnection();
    await second.isAvailable(ctx.scope);
    await store.purgeCompany(admin(ctx), ctx.assignment.companyId);
    expect(existsSync(join(directory, ctx.assignment.companyId + '.key'))).toBe(false);
    await expect(second.getCurrent(ctx, first.source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.restore(admin(ctx), backup, manifest, join(directory, 'restored.db'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.initializeCompany(ctx.assignment.companyId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const replacement = randomBytes(32);
    try {
      for (const path of [backup, join(directory, ctx.assignment.companyId + '.db')]) {
        await expect(Database.open(path, replacement, false, false)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      }
    } finally { replacement.fill(0); }
  });

  it('detects a tampered row through its authenticated content hash', async () => {
    const first = await capture();
    const key = companyKey();
    const client = createClient({ url: pathToFileURL(join(directory, ctx.assignment.companyId + '.db')).href, encryptionKey: key.toString('hex') });
    try {
      await client.execute({ sql: "UPDATE source_revisions SET body=json_set(body,'$.payload.value',99) WHERE id=?", args: [first.source.id] });
    } finally { key.fill(0); client.close(); }
    await expect(store.getCurrent(ctx, first.source.id)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('returns identical NOT_FOUND for cross-scope and missing records', async () => {
    const first = await capture();
    const other = context(ctx.assignment.companyId);
    const foreign = context();
    await store.initializeCompany(foreign.assignment.companyId);
    for (const caller of [other, foreign]) {
      await expect(store.getCurrent(caller, first.source.id)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
      await expect(store.getCurrent(caller, randomUUID())).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Not found' });
      expect(await store.listSources(caller)).toEqual([]);
    }
    await expect(store.getCurrent({ ...other, scope: ctx.scope }, first.source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.getCurrent({ ...ctx, assignment: { ...ctx.assignment, operations: ['admin'] } }, first.source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('claims an outbox checkpoint atomically across two connections', async () => {
    const first = await capture();
    const second = secondConnection();
    await second.isAvailable(ctx.scope);
    const results = await Promise.all([
      store.claimCheckpoint(ctx, 'worker', first.event.id),
      second.claimCheckpoint(ctx, 'worker', first.event.id.toUpperCase()),
    ]);
    expect(results.sort()).toEqual([false, true]);
    expect(await store.hasProcessed(ctx, 'worker', first.event.id)).toBe(true);
    expect(await store.readOutbox(ctx, 'worker')).toEqual([]);
    expect(await store.readOutbox(ctx, 'another')).toEqual([first.event]);
  });

  it('appends scoped work log entries and rejects read-only writes', async () => {
    const entry: WorkLogEntry = { id: randomUUID(), assignmentId: ctx.assignment.id, scope: ctx.scope,
      projectId: ctx.assignment.projectId, recordedAt: now, done: ['captured'], open: [], nextSessionNotes: [], referencedRecords: [] };
    await expect(store.recordWork({ ...ctx, assignment: { ...ctx.assignment, operations: ['read'] } }, entry)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.recordWork(ctx, entry)).toEqual(entry);
    expect(await store.listWorkLog(ctx)).toEqual([entry]);
  });
});
