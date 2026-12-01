import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { compareClaimRecency, normalizeCondition, redactedClaimSchema } from '@nmm/contracts';
import type { ActiveClaim, Assignment, Condition, Decision, Event, OperationContext, Review, SourceRevision, StorageProvider, WorkLogEntry } from '@nmm/contracts';
import { LibsqlStorage } from '../src/index.js';
import { Database, canonical, schemaVersion, sha256, tables } from '../src/database.js';
import { KeyStore } from '../src/keys.js';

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
  const claim: ActiveClaim = {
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
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    expect(existsSync(directory)).toBe(false);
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

  it('deduplicates storage writes across assignment renewal and changed extraction output', async () => {
    const first = record(ctx);
    await store.capture(ctx, first.source, first.event, 'stable-request', [first.claim]);
    const renewed = { ...ctx, assignment: { ...ctx.assignment, id: randomUUID() } };
    const replay = record(renewed);
    expect(await store.capture(renewed, replay.source, replay.event, 'stable-request', [])).toEqual(first.source);
    expect(await store.queryClaims(ctx)).toEqual([first.claim]);
    expect(await store.readOutbox(ctx, 'worker')).toEqual([first.event]);
  });

  it('binds receipts to exact persisted source and claim revisions, including supersession', async () => {
    const first = record(ctx);
    const correction = record(ctx, 9, first.source);
    await store.capture(ctx, first.source, first.event, 'first', [first.claim]);
    await store.correct(ctx, 1, correction.source, correction.event, [correction.claim], 'correction');
    const claims = await store.queryClaims(ctx, { history: true });
    const correctedClaim = claims.find(claim => claim.revision === 2)!;
    expect(correctedClaim).toMatchObject({
      id: first.claim.id, supersedes: { id: first.claim.id, revision: 1 }, value: 9,
    });
    const key = companyKey();
    const db = await Database.open(join(directory, ctx.assignment.companyId + '.db'), key, false, false);
    try {
      for (const [requestKey, source, claim] of [
        ['first', first.source, first.claim], ['correction', correction.source, correctedClaim],
      ] as const) {
        const sourceHash = sha256(canonical({
          sourceKind: source.sourceKind, payload: source.payload, previous: source.predecessor,
        }));
        const receipt = await db.get('capture_idempotency', canonical(ctx.scope),
          sha256(canonical([ctx.assignment.subject, requestKey])), 1);
        expect(receipt).toEqual({
          fingerprint: sourceHash, sourceHash, resultHash: sha256(canonical({ source, claims: [claim] })),
          ref: { id: source.id, revision: source.revision },
        });
      }
    } finally { await db.close(); key.fill(0); }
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
    const nextDecision: Decision = { ...decision, revision: 2, status: 'revision_required' };
    const originalPut = Database.prototype.put;
    const failing = vi.spyOn(Database.prototype, 'put').mockImplementation(async function (this: Database, ...args: Parameters<Database['put']>) {
      if (args[0] === 'decisions' && args[3] === 2) throw new Error('Injected decision write failure');
      return originalPut.apply(this, args);
    });
    try {
      await expect(store.resolveReview(ctx, { ...a, state: 'resolved', outcome: 'revise' }, 'open', nextDecision)).rejects.toBeDefined();
    } finally { failing.mockRestore(); }
    expect(await store.listReviews(ctx)).toEqual([a]);
    expect(await store.listDecisions(ctx)).toEqual([decision]);
    const resolved = await store.resolveReview(ctx, { ...a, state: 'resolved', outcome: 'revise' }, 'open', nextDecision);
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
    const result = await store.redact(ctx, first.event.recordRef, 'sensitive material');
    expect(result.physicalErasureStatus).toBe('completed');
    const redacted = result.record;
    expect(redacted).toMatchObject({ id: first.source.id, hash: first.source.hash, tombstone: { reason: 'sensitive material', redactedBy: ctx.assignment.subject } });
    expect(redacted).not.toHaveProperty('payload');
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
    const workers = [store.createConsumer('worker', ctx.scope), second.createConsumer('worker', ctx.scope)];
    const results = await Promise.all(workers.map(worker => worker.claimCheckpoint(100, 1000)));
    expect(results.map(result => result.state).sort()).toEqual(['blocked', 'claimed']);
    expect(await store.hasProcessed(ctx, 'worker', first.event.id)).toBe(false);
    const winner = results.findIndex(result => result.state === 'claimed');
    const result = results[winner]!;
    if (result.state !== 'claimed') throw new Error('Expected claim');
    expect(await workers[winner]!.markProcessed(result.lease, 101)).toBe(true);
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
  function rawClient(path = join(directory, ctx.assignment.companyId + '.db')) {
    const key = companyKey();
    try { return createClient({ url: pathToFileURL(path).href, encryptionKey: key.toString('hex') }); }
    finally { key.fill(0); }
  }
  async function decisionAndReview(first: ReturnType<typeof record>, text = 'premise changed') {
    const decision: Decision = { id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now,
      owner: 'owner', status: 'approved', action: text, alternatives: [text],
      evidenceRefs: [{ id: first.claim.id, revision: first.claim.revision }],
      condition: { metric: 'inquiries', subject: 'campaign', operator: '==', value: text, units: 'count', period, aggregation: 'sum' } };
    await store.recordDecision(ctx, decision);
    const review: Review = { id: randomUUID(), scope: ctx.scope, decisionId: decision.id,
      condition: decision.condition!, state: 'open', entries: [{ triggeringRevision: first.event.recordRef,
        reason: text, recordedAt: now }], owner: 'owner', escalationLevel: 0, deadline: now };
    await store.createReview(ctx, review);
    return { decision, review };
  }

  it('R01 sweeps independent and legacy hard-linked temporary key copies without damaging the retained key', async () => {
    const first = await capture();
    const id = ctx.assignment.companyId;
    const original = join(directory, id + '.key');
    const copy = original + '.' + randomUUID() + '.tmp';
    const alias = original + '.' + randomUUID() + '.tmp';
    copyFileSync(original, copy);
    linkSync(original, alias);
    const reopened = secondConnection();
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(alias)).toBe(false);
    expect(await reopened.getCurrent(ctx, first.source.id)).toEqual(first.source);
    await store.purgeCompany(admin(ctx), id);
    expect(readdirSync(directory).filter(name => name.startsWith(id + '.key'))).toEqual([]);
  });

  it('R02 resumes an interrupted purge on open and on repeat requests', async () => {
    const first = await capture();
    const id = ctx.assignment.companyId;
    const original = join(directory, id + '.key');
    const marker = join(directory, id + '.purged');
    const backup = join(directory, 'interrupted-purge.db');
    const manifest = await store.backup(admin(ctx), backup);
    copyFileSync(original, original + '.' + randomUUID() + '.tmp');
    writeFileSync(marker, 'purge pending\n');
    await expect(store.getCurrent(ctx, first.source.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(readFileSync(marker, 'utf8')).toBe('purged\n');
    expect(readdirSync(directory).filter(name => name.startsWith(id + '.key'))).toEqual([]);
    await expect(store.purgeCompany(admin(ctx), id)).resolves.toBeUndefined();
    await expect(store.purgeCompany(admin(ctx), id)).resolves.toBeUndefined();
    await expect(store.restore(admin(ctx), backup, manifest, join(directory, 'restored-purge.db'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const other = context();
    await store.initializeCompany(other.assignment.companyId);
    const otherKey = join(directory, other.assignment.companyId + '.key');
    copyFileSync(otherKey, otherKey + '.' + randomUUID() + '.tmp');
    writeFileSync(join(directory, other.assignment.companyId + '.purged'), 'purge pending\n');
    const reopened = secondConnection();
    expect(await reopened.isAvailable(other.scope)).toBe(false);
    expect(existsSync(otherKey)).toBe(false);
  });

  it('R03 read scopes cannot authorize redaction or other project writes', async () => {
    const first = await capture();
    const other = context(ctx.assignment.companyId);
    const caller = { scope: ctx.scope, assignment: { ...other.assignment, readScopes: [ctx.scope] } };
    expect(await store.getCurrent(caller, first.source.id)).toEqual(first.source);
    await expect(store.redact(caller, first.event.recordRef, 'forbidden')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const fixture = record(caller);
    await expect(store.capture(caller, fixture.source, fixture.event, 'foreign', [fixture.claim])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.getCurrent(ctx, first.source.id)).toEqual(first.source);
    await expect(store.redact({ ...ctx, assignment: { ...ctx.assignment, operations: ['admin'] } }, first.event.recordRef, 'forbidden')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('R04 removes dependent content from decisions, conditions, reviews, entries and work log in a new backup', async () => {
    const first = await capture();
    const secret = 'synthetic-campaign-marker';
    const { decision, review } = await decisionAndReview(first, secret);
    await store.recordWork(ctx, { id: randomUUID(), scope: ctx.scope, assignmentId: ctx.assignment.id,
      projectId: ctx.assignment.projectId, recordedAt: now, done: [secret], open: [secret], nextSessionNotes: [secret],
      referencedRecords: [first.event.recordRef] });
    const result = await store.redact(ctx, first.event.recordRef, 'privacy');
    expect(result.physicalErasureStatus).toBe('completed');
    const backup = join(directory, 'dependent-redaction.db');
    await store.backup(admin(ctx), backup);
    const key = companyKey();
    const db = await Database.open(backup, key, false, false);
    try {
      for (const table of ['source_revisions','claims','decisions','conditions','reviews','review_entries','work_log','outbox_events']) {
        expect(JSON.stringify(await db.sql('SELECT body FROM ' + table)), table).not.toContain(secret);
      }
      const [storedDecision] = await db.list<Decision>('decisions', canonical(ctx.scope));
      expect(storedDecision).toMatchObject({ id: decision.id, revision: decision.revision, evidenceRefs: decision.evidenceRefs });
      expect((await db.list<{ review: Review }>('reviews', canonical(ctx.scope)))[0]?.review).toMatchObject({
        id: review.id, decisionId: decision.id, entries: [{ triggeringRevision: first.event.recordRef }],
      });
      const lineage = await db.list<{ table: string; hash: string; tombstoneRef: unknown }>('redaction_lineage', canonical(ctx.scope));
      expect(lineage.map(row => row.table)).toEqual(expect.arrayContaining(['decisions','conditions','reviews','review_entries','work_log','outbox_events']));
      expect(lineage.every(row => row.hash.length === 64 && canonical(row.tombstoneRef) === canonical(first.event.recordRef))).toBe(true);
    } finally { key.fill(0); await db.close(); }
  });

  it('R05 reports pending physical erasure while a WAL reader holds the old snapshot and retries on write', async () => {
    const first = await capture();
    const reader = rawClient();
    try {
      await reader.execute('BEGIN');
      await reader.execute('SELECT body FROM source_revisions');
      const result = await store.redact(ctx, first.event.recordRef, 'privacy');
      expect(result.physicalErasureStatus).toBe('pending physical erasure');
      expect(await store.redactionStatus(ctx)).toBe('pending physical erasure');
      expect(await store.redactionStatus(ctx, first.event.recordRef)).toBe('pending physical erasure');
      const other = context(ctx.assignment.companyId);
      expect(await store.redactionStatus(other)).toBe('completed');
      await expect(store.redactionStatus(other, first.event.recordRef)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await store.listAudit(admin(ctx))).at(-1)?.result).toBe('pending physical erasure');
      await reader.execute('COMMIT');
      const next = record(ctx, 5);
      await store.capture(ctx, next.source, next.event, 'retry-erasure', [next.claim]);
      expect(await store.redactionStatus(ctx)).toBe('completed');
      const checker = rawClient();
      try { expect((await checker.execute('SELECT count(*) AS count FROM erasure_pending')).rows[0]?.count).toBe(0); }
      finally { checker.close(); }
    } finally { reader.close(); }
  });

  it.skipIf(process.platform !== 'win32')('R06 removes inherited Users access and explicit key ACLs and verifies SID-only permissions', async () => {
    const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const options = { encoding: 'utf8' as const, windowsHide: true };
    const icacls = (args: string[]) => execFileSync(join(system32, 'icacls.exe'), args, options);
    const sid = execFileSync(join(system32, 'whoami.exe'), ['/user','/fo','csv','/nh'], options).match(/S-1-[0-9-]+/)![0];
    const parent = join(directory, 'acl-parent');
    const child = join(parent, 'keys');
    mkdirSync(parent);
    icacls([parent, '/grant', '*S-1-5-32-545:(OI)(CI)R']);
    const keys = new KeyStore(child);
    const id = randomUUID();
    keys.get(id, true).fill(0);
    keys.close();
    const root = join(child, 'root.key');
    icacls([root, '/grant', '*S-1-5-32-545:R']);
    const reopened = new KeyStore(child);
    reopened.close();
    for (const [index, path] of [child, root, join(child,id + '.key')].entries()) {
      const aclFile = join(directory, 'acl-' + index + '.txt');
      icacls([path, '/save', aclFile]);
      const acl = readFileSync(aclFile, 'utf16le').split(/\r?\n/).find(line => line.startsWith('D:'))!;
      expect(acl).toMatch(/^D:P/);
      expect(acl.slice(acl.indexOf('('))).toBe('(A;' + (index === 0 ? 'OICI' : '') + ';FA;;;' + sid + ')');
    }
  });

  it('R07 rejects assignment-based checkpoints and restricts them to a bound internal consumer', async () => {
    const first = await capture();
    const readOnly: OperationContext = { ...ctx, assignment: { ...ctx.assignment, operations: ['read'] } };
    await expect(store.markProcessed(readOnly, 'worker', first.event.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.claimCheckpoint(ctx, 'worker', first.event.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.hasProcessed(ctx, 'worker', first.event.id)).toBe(false);
    const worker = store.createConsumer('worker', ctx.scope);
    const result = await worker.claimCheckpoint(100, 1000);
    if (result.state !== 'claimed') throw new Error('Expected claim');
    expect(await worker.markProcessed(result.lease, 101)).toBe(true);
    expect(await store.hasProcessed(ctx, 'worker', first.event.id)).toBe(true);
    expect(await store.hasProcessed(ctx, 'different', first.event.id)).toBe(false);
  });

  it('R08 validates claim authorship and restricts agent claims to proposed trust', async () => {
    const caller = { ...ctx, assignment: { ...ctx.assignment, role: 'worker' } };
    const first = record(caller);
    const author = { ...first.source.author, kind: 'agent' as const };
    const source = { ...first.source, author };
    await expect(store.capture(caller, source, first.event, 'forged-author', [{ ...first.claim, author: { ...author, subject: 'unrelated', assignmentId: randomUUID() } }])).rejects.toMatchObject({ code: 'INVALID' });
    const claim = { ...first.claim, author };
    await expect(store.capture(caller, source, first.event, 'confirmed-agent', [claim])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(store.capture(caller, source, first.event, 'proposed-agent', [{ ...claim, trustStatus: 'proposed' }])).resolves.toEqual(source);
  });

  it('R09 rejects a triggering revision already used in a resolved review at the database boundary', async () => {
    const first = await capture();
    const { review, decision } = await decisionAndReview(first);
    await store.resolveReview(ctx, { ...review, state: 'resolved', outcome: 'proceed' }, 'open', { ...decision, revision: 2 });
    const next = await capture(9);
    const open = await store.createReview(ctx, { ...review, id: randomUUID(), entries: [{ triggeringRevision: next.event.recordRef, reason: 'new', recordedAt: now }] });
    await expect(store.updateReview(ctx, { ...open, entries: [...open.entries, ...review.entries] }, 'open')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await store.listReviews(ctx, { state: 'open' })).toEqual([open]);
    const client = rawClient();
    try {
      const columns = (await client.execute('PRAGMA table_info(reviews)')).rows.map(row => row.name);
      expect(columns).toEqual(expect.arrayContaining(['superseded_by','superseded_reason']));
      const index = (await client.execute("SELECT sql FROM sqlite_master WHERE name='unique_review_trigger'")).rows[0]?.sql;
      expect(index).toContain('decision_id,condition_key');
    } finally { client.close(); }
  });

  it('R10 rejects a snapshot with a dropped required index despite unchanged row hashes', async () => {
    await capture();
    const backup = join(directory, 'schema-tampered.db');
    const manifest = await store.backup(admin(ctx), backup);
    const client = rawClient(backup);
    try { await client.execute('DROP INDEX one_open_review'); }
    finally { client.close(); }
    const destination = join(directory, 'schema-restored.db');
    await expect(store.restore(admin(ctx), backup, manifest, destination)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(existsSync(destination)).toBe(false);
  });

  it('R11 restores uncheckpointed WAL content and leaves no destination or temporary copy after failed verification', async () => {
    const first = await capture();
    const path = join(directory, ctx.assignment.companyId + '.db');
    const key = companyKey();
    const db = await Database.open(path, key, false, false);
    try {
      expect(readFileSync(path + '-wal').length).toBeGreaterThan(32);
      const manifest = { companyId: ctx.assignment.companyId, schemaVersion, digest: await db.digest() };
      const destination = join(directory, 'wal-restored.db');
      await expect(store.restore(admin(ctx), path, { ...manifest, digest: 'wrong' }, destination)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(readdirSync(directory).filter(name => name.startsWith('wal-restored.db'))).toEqual([]);
      await store.restore(admin(ctx), path, manifest, destination);
      const restored = await Database.open(destination, key, false, false);
      try {
        expect(await restored.digest()).toBe(manifest.digest);
        expect(await restored.list('source_revisions', canonical(ctx.scope))).toEqual([first.source]);
      } finally { await restored.close(); }
    } finally { key.fill(0); await db.close(); }
  });

  it('R12 directly redacts a claim revision with a contract-valid tombstone and preserves the source', async () => {
    const first = await capture();
    const ref = { id: first.claim.id, revision: first.claim.revision };
    const result = await store.redact(ctx, ref, 'claim privacy');
    expect(redactedClaimSchema.parse(result.record)).toMatchObject({ ...ref, hash: sha256(JSON.stringify(first.claim)), reason: 'claim privacy' });
    expect(await store.queryClaims(ctx)).toEqual([]);
    expect(await store.getCurrent(ctx, first.source.id)).toEqual(first.source);
    expect(await store.readOutbox(ctx, 'worker')).toContainEqual(expect.objectContaining({ type: 'claim.redacted', version: 1, recordRef: ref }));
  });

  it('R13 rejects event types and versions that disagree with capture, correction or redaction', async () => {
    const first = record(ctx);
    await expect(store.capture(ctx, first.source, { ...first.event, type: 'source.redacted' }, 'invalid-type', [first.claim])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(store.capture(ctx, first.source, { ...first.event, version: 2 }, 'invalid-version', [first.claim])).rejects.toMatchObject({ code: 'INVALID' });
    await store.capture(ctx, first.source, first.event, 'valid-event', [first.claim]);
    const next = record(ctx, 9, first.source);
    await expect(store.correct(ctx, 1, next.source, { ...next.event, type: 'source.captured' }, [next.claim])).rejects.toMatchObject({ code: 'INVALID' });
    await expect(store.redact(ctx, first.event.recordRef, 'privacy', first.event)).rejects.toMatchObject({ code: 'INVALID' });
    expect(await store.getCurrent(ctx, first.source.id)).toEqual(first.source);
  });

  it('R14 historical citations apply both valid period and claim recording cutoff', async () => {
    const first = record(ctx);
    const late = { ...first.claim, recordedAt: '2026-12-01T00:00:00Z' };
    await store.capture(ctx, first.source, first.event, 'late-claim', [late]);
    await expect(store.cite(ctx, first.claim.evidence, { validPeriod: period, recordedAt: now })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.cite(ctx, first.claim.evidence, { recordedAt: now })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await store.cite(ctx, first.claim.evidence, { validPeriod: period, recordedAt: late.recordedAt })).toEqual(first.source);
  });

  it('R15 requires active claims arrays for capture and correct, including an explicit empty array', async () => {
    expectTypeOf<Parameters<StorageProvider['capture']>[4]>().toEqualTypeOf<readonly ActiveClaim[]>();
    expectTypeOf<Parameters<StorageProvider['correct']>[4]>().toEqualTypeOf<readonly ActiveClaim[]>();
    const first = record(ctx);
    // @ts-expect-error Simulate a JavaScript caller omitting the required argument.
    await expect(store.capture(ctx, first.source, first.event, 'missing-claims')).rejects.toMatchObject({ code: 'INVALID' });
    await store.capture(ctx, first.source, first.event, 'empty-claims', []);
    const next = record(ctx, 9, first.source);
    // @ts-expect-error Simulate a JavaScript caller omitting the required argument.
    await expect(store.correct(ctx, 1, next.source, next.event)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(store.correct(ctx, 1, next.source, next.event, [])).resolves.toEqual(next.source);
    expect(await store.queryClaims(ctx)).toEqual([]);
  });

  it('F01 redacts transitive decision, review and cyclic work-log dependencies in live records and backups', async () => {
    const first = await capture();
    const marker = 'synthetic-campaign-marker';
    const { decision, review } = await decisionAndReview(first, marker);
    const a = randomUUID(), b = randomUUID(), c = randomUUID();
    const work = (id: string, referencedRecords: WorkLogEntry['referencedRecords']): WorkLogEntry => ({
      id, scope: ctx.scope, assignmentId: ctx.assignment.id, projectId: ctx.assignment.projectId,
      recordedAt: now, done: [marker], open: [marker], nextSessionNotes: [marker], referencedRecords,
    });
    await store.recordWork(ctx, work(b, [{ id: a, revision: 1 }]));
    await store.recordWork(ctx, work(a, [{ id: decision.id, revision: decision.revision }, { id: b, revision: 1 }]));
    await store.recordWork(ctx, work(c, [{ id: review.id, revision: 1 }]));
    await store.redact(ctx, first.event.recordRef, 'privacy');
    expect(JSON.stringify(await store.listWorkLog(ctx))).not.toContain(marker);
    const backup = join(directory, 'transitive.db');
    await store.backup(admin(ctx), backup);
    const key = companyKey();
    const db = await Database.open(backup, key, false, false);
    try {
      for (const table of tables) {
        expect(JSON.stringify(await db.sql('SELECT * FROM ' + table)), table).not.toContain(marker);
      }
      const lineage = await db.list<{ table: string; id: string }>('redaction_lineage', canonical(ctx.scope));
      expect(lineage.filter(row => row.table === 'work_log').map(row => row.id).sort()).toEqual([a,b,c].sort());
      expect(lineage).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: 'source_revisions', id: first.source.id, tombstoneRef: first.event.recordRef }),
        expect.objectContaining({ table: 'claims', id: first.claim.id, tombstoneRef: first.event.recordRef }),
      ]));
    } finally { key.fill(0); await db.close(); }
  });

  it('F02 reports every affected revision pending until the WAL reader releases its snapshot', async () => {
    const first = await capture();
    const { decision, review } = await decisionAndReview(first);
    const workId = randomUUID();
    await store.recordWork(ctx, { id: workId, scope: ctx.scope, assignmentId: ctx.assignment.id,
      projectId: ctx.assignment.projectId, recordedAt: now, done: ['work'], open: [], nextSessionNotes: [],
      referencedRecords: [{ id: decision.id, revision: 1 }] });
    const refs = [first.event.recordRef, { id: first.claim.id, revision: 1 }, { id: decision.id, revision: 1 },
      { id: review.id, revision: 1 }, { id: workId, revision: 1 }];
    const reader = rawClient();
    try {
      await reader.execute('BEGIN');
      await reader.execute('SELECT body FROM source_revisions');
      await store.redact(ctx, first.event.recordRef, 'privacy');
      for (const ref of refs) expect(await store.redactionStatus(ctx, ref)).toBe('pending physical erasure');
      await reader.execute('COMMIT');
      for (const ref of refs) expect(await store.redactionStatus(ctx, ref)).toBe('completed');
    } finally { reader.close(); }
  });

  it('F03 supersedes acknowledged reviews, preserves condition identity and rejects new or reopened reviews', async () => {
    const first = await capture();
    const { review } = await decisionAndReview(first);
    const { review: openReview } = await decisionAndReview(first, 'another condition');
    await store.updateReview({ ...ctx, assignment: { ...ctx.assignment, subject: 'owner' } }, { ...review, state: 'acknowledged' }, 'open');
    const client = rawClient();
    try {
      const before = (await client.execute("SELECT id,json_extract(body,'$.conditionKey') AS key FROM reviews ORDER BY id")).rows;
      await store.redact(ctx, first.event.recordRef, 'privacy');
      expect(await store.listReviews(ctx, { state: 'open' })).toEqual([]);
      expect(await store.listReviews(ctx, { state: 'acknowledged' })).toEqual([]);
      const reviews = await store.listReviews(ctx);
      expect(reviews.map(item => item.state)).toEqual(['superseded', 'superseded']);
      const after = reviews.find(item => item.id === review.id)!;
      const rows = (await client.execute("SELECT id,json_extract(body,'$.conditionKey') AS key,superseded_reason FROM reviews ORDER BY id")).rows;
      expect(rows).toEqual(before.map(row => ({ ...row, superseded_reason: 'redacted' })));
      expect(reviews.find(item => item.id === openReview.id)?.state).toBe('superseded');
      await expect(store.createReview(ctx, { ...review, id: randomUUID(), condition: undefined, entries: [] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(store.updateReview(ctx, { ...after!, state: 'open' }, 'superseded')).rejects.toBeDefined();
      expect(await store.listReviews(ctx, { state: 'open' })).toEqual([]);
    } finally { client.close(); }
  });

  it('N01 supersedes a review whose triggering evidence alone is redacted and allows a fresh review', async () => {
    const first = await capture();
    const trigger = await capture(13);
    const { decision } = await decisionAndReview(first);
    const review: Review = { id: randomUUID(), scope: ctx.scope, decisionId: decision.id,
      condition: decision.condition!, state: 'open', entries: [{ triggeringRevision: trigger.event.recordRef,
        reason: 'trigger', recordedAt: now }], owner: 'owner', escalationLevel: 0, deadline: now };
    // The single open review for this decision and condition absorbs the new trigger.
    const merged = await store.createReview(ctx, review);
    // Decision evidence comes from the first source; only one triggering source is redacted.
    await store.redact(ctx, trigger.event.recordRef, 'privacy');
    const retired = (await store.listReviews(ctx)).find(item => item.id === merged.id)!;
    expect(retired.state).toBe('superseded');
    const client = rawClient();
    try {
      const rows = (await client.execute({ sql: 'SELECT superseded_reason FROM reviews WHERE id = ?', args: [merged.id] })).rows;
      expect(rows).toEqual([{ superseded_reason: 'redacted' }]);
    } finally { client.close(); }
    const next = await capture(14);
    const fresh = await store.createReview(ctx, { ...review, id: randomUUID(),
      entries: [{ triggeringRevision: next.event.recordRef, reason: 'new trigger', recordedAt: now }] });
    expect(fresh.id).not.toBe(merged.id);
    expect(fresh.condition).toEqual(decision.condition);
    const acknowledged = await store.updateReview({ ...ctx, assignment: { ...ctx.assignment, subject: 'owner' } }, { ...fresh, state: 'acknowledged' }, 'open');
    expect(acknowledged.state).toBe('acknowledged');
  });

  it('F04 refuses unsupported database and manifest versions without rewriting the snapshot', async () => {
    await capture();
    const backup = join(directory, 'unknown-version.db');
    const manifest = await store.backup(admin(ctx), backup);
    const key = companyKey();
    try {
      const client = rawClient(backup);
      try { await client.execute('PRAGMA user_version = 3'); }
      finally { client.close(); }
      const original = readFileSync(backup);
      for (const initialize of [true, false]) {
        const result = await Database.open(backup, key, false, initialize).then(async db => {
          await db.close();
          return 'opened';
        }, error => error.code as string);
        expect(result).toBe('PROVIDER_UNAVAILABLE');
      }
      const target = join(directory, 'unknown-restored.db');
      await expect(store.restore(admin(ctx), backup, manifest, target)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      await expect(store.restore(admin(ctx), backup, { ...manifest, schemaVersion: 3 as typeof manifest.schemaVersion }, target)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(readFileSync(backup)).toEqual(original);
      expect(existsSync(target)).toBe(false);
      expect(manifest.schemaVersion).toBe(2);
    } finally { key.fill(0); }
  });

  it('F05 rejects a person author asserted by an unrecognized assignment role', async () => {
    const caller = { ...ctx, assignment: { ...ctx.assignment, role: 'unknown-role' } };
    const first = record(caller);
    await expect(store.capture(caller, first.source, first.event, 'misclassified-author', [first.claim])).rejects.toMatchObject({ code: 'INVALID' });
    expect(await store.listSources(ctx)).toEqual([]);
  });

  it('F05 rejects confirmed claims from agents even for a system-of-record source', async () => {
    const caller = { ...ctx, assignment: { ...ctx.assignment, role: 'worker' } };
    const first = record(caller);
    const author = { ...first.source.author, kind: 'agent' as const };
    const trusted = new LibsqlStorage(directory, { systemOfRecordKinds: () => ['report'] });
    connections.push(trusted);
    await expect(trusted.capture(caller, { ...first.source, author }, first.event, 'agent-confirmed',
      [{ ...first.claim, author }])).rejects.toMatchObject({ code: 'INVALID' });
    expect(await store.listSources(ctx)).toEqual([]);
  });

  it('requires company system-of-record policy and outcome type even with a valid host attestation', async () => {
    const caller = { ...ctx, assignment: { ...ctx.assignment, role: 'worker' } };
    const fixture = record(caller);
    const capability = Object.freeze(Object.create(null) as object);
    const trusted = new LibsqlStorage(directory, {
      systemOfRecordKinds: () => ['campaign-system'],
      ingestionRoles: () => ['ingestion'],
      systemCaptureCapability: capability,
    });
    connections.push(trusted);
    const author = { ...fixture.source.author, kind: 'agent' as const };
    const payload = { format: 'campaign-report', value: fixture.claim.value };
    const source = { ...fixture.source, author, payload, hash: sha256(JSON.stringify(payload)) };
    const claim = { ...fixture.claim, author: { ...author, kind: 'system' as const } };
    await expect(trusted.capture(caller, source, fixture.event, 'unlisted-source', [claim], capability))
      .rejects.toMatchObject({ code: 'INVALID' });
    await expect(trusted.capture(caller, { ...source, sourceKind: 'campaign-system' }, fixture.event,
      'unlisted-role', [claim], capability)).rejects.toMatchObject({ code: 'INVALID' });
    const ingestion = { ...caller, assignment: { ...caller.assignment, role: 'ingestion' } };
    await expect(trusted.capture(ingestion, { ...source, sourceKind: 'campaign-system' }, fixture.event,
      'interpretation', [{ ...claim, type: 'interpretation' }], capability)).rejects.toMatchObject({ code: 'INVALID' });
    expect(await store.listSources(ctx)).toEqual([]);
  });

  it('F06 times out a hanging restore verifier, waits for its exit and removes temporary files', async () => {
    await capture();
    const backup = join(directory, 'hanging-backup.db');
    const manifest = await store.backup(admin(ctx), backup);
    const pidFile = join(directory, 'verifier.pid');
    class HangingStorage extends LibsqlStorage {
      protected override restoreVerifierCommand(): string[] {
        return ['-e', 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); process.stdin.resume(); setTimeout(() => process.exit(1), 4000)', pidFile];
      }
    }
    const hanging = new HangingStorage(directory, { restoreVerificationTimeoutMs: 600 });
    connections.push(hanging);
    const target = join(directory, 'hanging-restored.db');
    const started = Date.now();
    await expect(hanging.restore(admin(ctx), backup, manifest, target)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(Date.now() - started).toBeLessThan(3500);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    expect(readdirSync(directory).filter(name => name.startsWith('hanging-restored.db'))).toEqual([]);
  }, 10000);

  it('canonicalizes equivalent period timestamps across offsets, fractions, trailing zeros, and omitted seconds', async () => {
    const first = await capture(9);
    const canonicalCondition: Condition = {
      metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count',
      period: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' }, aggregation: 'latest',
    };
    const decisionV1: Decision = {
      id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now,
      owner: 'owner', status: 'approved', action: 'repeat', alternatives: ['pause'],
      evidenceRefs: [{ id: first.claim.id, revision: first.claim.revision }],
      condition: canonicalCondition,
    };
    await store.recordDecision(ctx, decisionV1);

    const openReview: Review = {
      id: randomUUID(), scope: ctx.scope, decisionId: decisionV1.id,
      condition: canonicalCondition, state: 'open',
      entries: [{ triggeringRevision: first.event.recordRef, reason: 'violated', recordedAt: now }],
      owner: 'owner', escalationLevel: 0, deadline: now,
    };
    const created = await store.createReview(ctx, openReview);

    // Revise decision condition to equivalent instant 2026-11-01T05:30:00+05:30 and replay trigger
    const revisedCondition: Condition = {
      ...canonicalCondition,
      period: { start: '2026-11-01T05:30:00+05:30', end: '2026-12-01T00:00:00Z' },
    };
    await store.recordDecision(ctx, { ...decisionV1, revision: 2, condition: revisedCondition });

    const replayed = await store.createReview(ctx, {
      ...openReview,
      id: randomUUID(),
      condition: revisedCondition,
    });
    expect(replayed.id).toBe(created.id);
    expect(replayed.entries).toHaveLength(1);
    const openReviews = await store.listReviews(ctx, { state: 'open' });
    expect(openReviews).toHaveLength(1);
    expect(openReviews[0]?.id).toBe(created.id);

    // Existing canonical UTC condition retains its legacy key verbatim
    const expectedKey = sha256(canonical(canonicalCondition));
    const client = rawClient();
    try {
      const rows = (await client.execute({ sql: "SELECT json_extract(body,'$.conditionKey') AS key FROM reviews WHERE id = ?", args: [created.id] })).rows;
      expect(rows).toEqual([{ key: expectedKey }]);
    } finally { client.close(); }

    // Property-style matrix across offsets, with/without fractions, trailing zeros, and omitted seconds
    const equivalentStarts = [
      '2026-11-01T00:00:00Z',
      '2026-11-01T00:00Z',
      '2026-11-01T00:00:00.0Z',
      '2026-11-01T00:00:00.000000Z',
      '2026-11-01T05:30:00+05:30',
      '2026-11-01T05:30+05:30',
      '2026-11-01T05:30:00.000+0530',
      '2026-10-31T20:00:00-04:00',
    ];
    const equivalentEnds = [
      '2026-12-01T00:00:00Z',
      '2026-12-01T00:00Z',
      '2026-12-01T05:30:00.0000+0530',
      '2026-11-30T19:00:00.00-05:00',
    ];
    for (const start of equivalentStarts) {
      for (const end of equivalentEnds) {
        const key = sha256(canonical(normalizeCondition({ ...canonicalCondition, period: { start, end } })));
        expect(key).toBe(expectedKey);
      }
    }

    const fractionalCanonical: Condition = {
      ...canonicalCondition,
      period: { start: '2026-11-01T00:00:00.123Z', end: '2026-12-01T00:00:00.000005Z' },
    };
    const expectedFractionalKey = sha256(canonical(fractionalCanonical));
    for (const start of ['2026-11-01T00:00:00.123Z', '2026-11-01T00:00:00.123000Z', '2026-11-01T05:30:00.1230+05:30', '2026-11-01T05:30:00.123+0530']) {
      for (const end of ['2026-12-01T00:00:00.000005Z', '2026-12-01T00:00:00.00000500Z', '2026-12-01T05:30:00.000005+0530']) {
        const key = sha256(canonical(normalizeCondition({ ...fractionalCanonical, period: { start, end } })));
        expect(key).toBe(expectedFractionalKey);
      }
    }
  });

  it('persists supersession triggers in replay history and blocks replay from touching a later open review', async () => {
    const rev9 = await capture(9);
    const rev12 = record(ctx, 12, rev9.source);
    await store.correct(ctx, 1, rev12.source, rev12.event, [rev12.claim]);
    const rev8 = record(ctx, 8, rev12.source);
    await store.correct(ctx, 2, rev8.source, rev8.event, [rev8.claim]);

    const condition: Condition = {
      metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count',
      period, aggregation: 'latest',
    };
    const decision: Decision = {
      id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now,
      owner: 'owner', status: 'approved', action: 'repeat', alternatives: ['pause'],
      evidenceRefs: [{ id: rev9.claim.id, revision: 1 }],
      condition,
    };
    await store.recordDecision(ctx, decision);

    // 9 opens Review 1
    const r1 = await store.createReview(ctx, {
      id: randomUUID(), scope: ctx.scope, decisionId: decision.id, condition, state: 'open',
      entries: [{ triggeringRevision: rev9.event.recordRef, reason: 'violated (9)', recordedAt: now }],
      owner: 'owner', escalationLevel: 0, deadline: now,
    });

    // 12 supersedes Review 1 in the same transaction as recording its dedup identity
    const r1Superseded = await store.updateReview(ctx, {
      ...r1,
      state: 'superseded',
      supersededBy: rev12.event.recordRef,
      supersededReason: 'Premise returned within condition',
    }, 'open');
    expect(r1Superseded.entries).toEqual(r1.entries);

    // 8 opens Review 2
    const r2 = await store.createReview(ctx, {
      id: randomUUID(), scope: ctx.scope, decisionId: decision.id, condition, state: 'open',
      entries: [{ triggeringRevision: rev8.event.recordRef, reason: 'violated (8)', recordedAt: now }],
      owner: 'owner', escalationLevel: 0, deadline: now,
    });

    // Authoritative replay history includes 9, 12 (supersession trigger), and 8
    const history = await store.readReplayHistory(ctx, decision.id, condition);
    expect(history).toEqual(expect.arrayContaining([rev9.event.recordRef, rev12.event.recordRef, rev8.event.recordRef]));
    expect(history).toHaveLength(3);

    // DB unique index prevents reusing 12 to supersede Review 2 or append to Review 2
    await expect(store.updateReview(ctx, {
      ...r2,
      entries: [...r2.entries, { triggeringRevision: rev12.event.recordRef, reason: 'replayed', recordedAt: now }],
    }, 'open')).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(store.updateReview(ctx, {
      ...r2,
      state: 'superseded',
      supersededBy: rev12.event.recordRef,
      supersededReason: 'Premise returned within condition',
    }, 'open')).rejects.toMatchObject({ code: 'CONFLICT' });

    // Replaying 9, 12, and 8 twice each in shuffled order through createReview leaves final reviews identical
    const shuffledReplays = [
      rev12.event.recordRef,
      rev8.event.recordRef,
      rev9.event.recordRef,
      rev12.event.recordRef,
      rev9.event.recordRef,
      rev8.event.recordRef,
    ];
    for (const ref of shuffledReplays) {
      const replayResult = await store.createReview(ctx, {
        id: randomUUID(),
        scope: ctx.scope,
        decisionId: decision.id,
        condition,
        state: 'open',
        entries: [{ triggeringRevision: ref, reason: 'replayed trigger', recordedAt: now }],
        owner: 'owner',
        escalationLevel: 0,
        deadline: now,
      });
      expect(replayResult).toEqual(r2);
    }

    const finalReviews = await store.listReviews(ctx);
    expect(finalReviews).toEqual([r1Superseded, r2]);
    expect(await store.listReviews(ctx, { state: 'open' })).toEqual([r2]);
    expect(await store.readHandoffReviews(ctx)).toEqual([r1Superseded, r2]);
  });

  describe('review reassignment', () => {
    async function openReview() {
      const first = await capture(9);
      const condition: Condition = { metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count', period, aggregation: 'latest' };
      const decision: Decision = { id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now, owner: 'owner', status: 'approved',
        action: 'repeat', alternatives: [], evidenceRefs: [{ id: first.claim.id, revision: 1 }], condition };
      await store.recordDecision(ctx, decision);
      const review = await store.createReview(ctx, { id: randomUUID(), scope: ctx.scope, decisionId: decision.id, condition, state: 'open',
        entries: [{ triggeringRevision: first.event.recordRef, reason: 'violated (9)', recordedAt: now }], owner: 'owner', escalationLevel: 0, deadline: now });
      return { first, condition, decision, review };
    }
    async function acknowledgedReview() {
      const { first, condition, decision, review } = await openReview();
      const acknowledged = await store.updateReview(asOwner('owner'), { ...review, state: 'acknowledged' }, 'open');
      const reassignment = { from: 'owner', to: 'bob', by: 'owner' };
      const handover = { ...acknowledged, state: 'open' as const, owner: 'bob', entries: [...acknowledged.entries, {
        triggeringRevision: { id: review.id, revision: 1 }, reason: 'Reassigned from owner to bob by owner', recordedAt: now, reassignment }] };
      return { first, condition, decision, acknowledged, handover };
    }
    const asOwner = (subject: string): OperationContext => ({ ...ctx, assignment: { ...ctx.assignment, subject } });

    it('lets only the current owner reassign, resets acknowledged, records the handover and an event', async () => {
      const { acknowledged, handover, decision, condition, first } = await acknowledgedReview();
      // Anyone else, including a holder of `review`, gets the answer for a missing review and changes nothing.
      await expect(store.updateReview(asOwner('mallory'), handover, 'acknowledged')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await store.listReviews(ctx)).toEqual([acknowledged]);

      const reassigned = await store.updateReview(asOwner('owner'), handover, 'acknowledged');
      expect(reassigned).toMatchObject({ state: 'open', owner: 'bob' });
      expect(reassigned.entries.at(-1)).toMatchObject({ reassignment: { from: 'owner', to: 'bob', by: 'owner' } });
      expect(await store.listReviews(ctx, { state: 'open', owner: 'bob' })).toEqual([reassigned]);
      expect((await store.listDecisions(ctx)).map(item => [item.revision, item.status])).toEqual([[1, 'approved']]);
      expect(await store.readOutbox(ctx, 'worker')).toContainEqual(expect.objectContaining({
        type: 'review.reassigned', version: 1, recordRef: { id: acknowledged.id, revision: 1 } }));
      // The handover is not a trigger: replay history holds only the real triggering revision.
      expect(await store.readReplayHistory(ctx, decision.id, condition)).toEqual([first.event.recordRef]);
      // The former owner can no longer reassign or resolve it.
      await expect(store.updateReview(asOwner('owner'), { ...reassigned, owner: 'owner', entries: [...reassigned.entries, { ...handover.entries.at(-1)!,
        triggeringRevision: { id: acknowledged.id, revision: 2 }, reassignment: { from: 'bob', to: 'owner', by: 'owner' } }] }, 'open'))
        .rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('lets only the owner acknowledge, answers anyone else as for a missing review, and still lets reconciliation append as a non-owner', async () => {
      const { review } = await openReview();
      const missing = await store.updateReview(asOwner('owner'), { ...review, id: randomUUID(), state: 'acknowledged' }, 'open').catch(error => error);
      expect(missing).toMatchObject({ code: 'NOT_FOUND' });
      for (const subject of ['mallory', 'test actor']) {
        const denied = await store.updateReview(asOwner(subject), { ...review, state: 'acknowledged' }, 'open').catch(error => error);
        expect(denied).toMatchObject({ code: 'NOT_FOUND', message: missing.message });
      }
      expect(await store.listReviews(ctx)).toEqual([review]);
      // A stale expected state tells a non-owner nothing either: the same answer as a missing review, not a conflict.
      for (const expected of ['resolved', 'superseded'] as const) {
        const stale = await store.updateReview(asOwner('mallory'), { ...review, state: 'acknowledged' }, expected as 'open').catch(error => error);
        expect(stale).toMatchObject({ code: 'NOT_FOUND', message: missing.message });
      }

      // The reconcile path updates an open review as a non-owner. It appends and never acknowledges.
      const second = await capture(8);
      const appended = await store.updateReview(asOwner('mallory'), { ...review, entries: [...review.entries,
        { triggeringRevision: second.event.recordRef, reason: 'violated (8)', recordedAt: now }] }, 'open');
      expect(appended).toMatchObject({ state: 'open' });
      expect(appended.entries).toHaveLength(2);
      expect(await store.updateReview(asOwner('owner'), { ...appended, state: 'acknowledged' }, 'open')).toMatchObject({ state: 'acknowledged' });
    });

    it('tells the outbox consumers when a reassignment commits', async () => {
      const { handover } = await acknowledgedReview();
      const notified: unknown[] = [];
      const watched = new LibsqlStorage(directory, { onOutboxCommit: scope => notified.push(scope) });
      connections.push(watched);
      await expect(watched.updateReview(asOwner('mallory'), handover, 'acknowledged')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(notified).toEqual([]);
      await watched.updateReview(asOwner('owner'), handover, 'acknowledged');
      expect(notified).toEqual([ctx.scope]);
    });

    it('refuses an owner change that is not a recorded handover by the caller', async () => {
      const { handover, acknowledged } = await acknowledgedReview();
      const unrecorded = { ...handover, entries: acknowledged.entries };
      const forged = { ...handover, entries: [...acknowledged.entries, { ...handover.entries.at(-1)!, reassignment: { from: 'owner', to: 'bob', by: 'mallory' } }] };
      const stillAcknowledged = { ...handover, state: 'acknowledged' as const };
      for (const input of [unrecorded, forged, stillAcknowledged]) {
        await expect(store.updateReview(asOwner('owner'), input, 'acknowledged')).rejects.toMatchObject({ code: 'INVALID' });
      }
      // Without a new owner an acknowledged review still cannot go back to open.
      await expect(store.updateReview(asOwner('owner'), { ...acknowledged, state: 'open' }, 'acknowledged')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await store.listReviews(ctx)).toEqual([acknowledged]);
    });
  });

  describe('confirmClaim', () => {
    const confirmedAt = '2026-11-29T09:00:00Z';
    /** An agent in the same project, with a subject and assignment of its own. */
    const agentCtx = (): OperationContext => ({ ...ctx, assignment: { ...ctx.assignment, id: randomUUID(), subject: 'agent worker', role: 'worker' } });
    /** A person who is not the agent: the only kind of caller who may confirm. */
    const reviewerCtx = (subject = 'reviewing person'): OperationContext => ({ ...ctx, assignment: { ...ctx.assignment, id: randomUUID(), subject, role: 'person', operations: ['read', 'review'] } });
    async function propose(author: OperationContext, value = 9, previous?: { source: SourceRevision; requestKey: string }) {
      const draft = record(author, value, previous?.source);
      const identity = { kind: 'agent' as const, subject: author.assignment.subject, assignmentId: author.assignment.id };
      const claim: ActiveClaim = { ...draft.claim, author: identity, trustStatus: 'proposed' };
      const source: SourceRevision = { ...draft.source, author: identity, sourceKind: 'agent-note' };
      if (previous) await store.correct(author, previous.source.revision, source, draft.event, [claim], previous.requestKey);
      else await store.capture(author, source, draft.event, 'k-' + claim.id, [claim]);
      return { claim, source, event: draft.event };
    }
    /** What a caller sees when a claim is missing, to compare with every denial. */
    const denial = async (action: () => Promise<unknown>) => {
      try { await action(); } catch (error) { return error as { code: string; message: string }; }
      throw new Error('expected a denial');
    };

    it('answers an agent as for a missing claim before parsing its input', async () => {
      const missing = await denial(() => store.confirmClaim(reviewerCtx(), randomUUID(), 'confirm', confirmedAt));
      for (const [id, verdict, at] of [['not-an-id', 'bogus', 'not-a-time'], [randomUUID(), 'confirm', confirmedAt]] as const) {
        expect(await denial(() => store.confirmClaim(agentCtx(), id, verdict as 'confirm', at))).toMatchObject({ code: 'NOT_FOUND', message: missing.message });
      }
      expect(await denial(() => store.confirmClaim(reviewerCtx(), 'not-an-id', 'confirm', confirmedAt))).toMatchObject({ code: 'INVALID' });
    });

    it('writes an immutable superseding revision that keeps the observation time, and assigns a claim sequence', async () => {
      const agent = agentCtx();
      const { claim: proposed } = await propose(agent);
      const confirmed = await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt);
      expect(confirmed.revision).toBe(2);
      expect(confirmed.trustStatus).toBe('confirmed');
      expect(confirmed.supersedes).toEqual({ id: proposed.id, revision: 1 });
      expect(confirmed.author).toMatchObject({ kind: 'person', subject: 'reviewing person' });
      // Confirming does not change when memory learned the fact, and records when it was confirmed.
      expect(confirmed.recordedAt).toBe(proposed.recordedAt);
      expect(confirmed.validPeriod).toEqual(proposed.validPeriod);
      expect(confirmed.confirmedAt).toBe(confirmedAt);

      // Current queryClaims returns only revision 2, while readClaimLineage keeps both immutable revisions.
      expect(await store.queryClaims(ctx)).toEqual([confirmed]);
      expect(await store.readClaimLineage(ctx)).toHaveLength(2);
      expect(await store.readRevisionSequence(ctx, 'claim', { id: confirmed.id, revision: 2 })).toBeGreaterThan(0);
      expect(await store.readOutbox(ctx, 'worker')).toContainEqual(expect.objectContaining({ type: 'claim.confirmed', version: 1, recordRef: { id: confirmed.id, revision: 2 } }));

      // The opposite verdict conflicts; an unknown claim is not found.
      await expect(store.confirmClaim(reviewerCtx(), proposed.id, 'reject', confirmedAt)).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(store.confirmClaim(reviewerCtx(), randomUUID(), 'confirm', confirmedAt)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('a rejected claim never appears as current, and its rejection is final', async () => {
      const { claim: proposed } = await propose(agentCtx());
      const rejected = await store.confirmClaim(reviewerCtx(), proposed.id, 'reject', confirmedAt);
      expect(rejected).toMatchObject({ revision: 2, trustStatus: 'rejected', recordedAt: proposed.recordedAt, confirmedAt });
      expect(await store.queryClaims(ctx)).toEqual([]);
      expect(await store.queryClaims(ctx, { history: true })).toEqual([proposed, rejected].map(claim => expect.objectContaining({ id: claim.id, revision: claim.revision })));
      await expect(store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt)).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('repeating the same verdict as the same person returns the revision already written', async () => {
      const { claim: proposed } = await propose(agentCtx());
      const first = await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt);
      // A retry arrives on a fresh assignment for the same subject, and on the same assignment.
      expect(await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', '2026-11-29T10:00:00Z')).toEqual(first);
      const sameAssignment = { ...reviewerCtx('renamed person'), assignment: { ...reviewerCtx('renamed person').assignment, id: first.author.assignmentId } };
      expect(await store.confirmClaim(sameAssignment, proposed.id, 'confirm', '2026-11-29T10:00:00Z')).toEqual(first);
      expect(await store.readClaimLineage(ctx)).toHaveLength(2);
      expect((await store.readOutbox(ctx, 'worker')).filter(event => event.type === 'claim.confirmed')).toHaveLength(1);
    });

    it('a different person repeating a verdict gets CONFLICT, and nothing is written or announced', async () => {
      const { claim: proposed } = await propose(agentCtx());
      await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt);
      const notified: unknown[] = [];
      const watched = new LibsqlStorage(directory, { onOutboxCommit: scope => notified.push(scope) });
      connections.push(watched);
      await expect(watched.confirmClaim(reviewerCtx('another person'), proposed.id, 'confirm', '2026-11-29T10:00:00Z')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await store.readClaimLineage(ctx)).toHaveLength(2);
      expect((await store.readOutbox(ctx, 'worker')).filter(event => event.type === 'claim.confirmed')).toHaveLength(1);
      expect(notified).toEqual([]);
    });

    it('tells the outbox consumers when a confirmation commits, and not when it is only repeated', async () => {
      const { claim: proposed } = await propose(agentCtx());
      const notified: unknown[] = [];
      const watched = new LibsqlStorage(directory, { onOutboxCommit: scope => notified.push(scope) });
      connections.push(watched);
      await watched.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt);
      expect(notified).toEqual([ctx.scope]);
      await watched.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt);
      expect(notified).toEqual([ctx.scope]);
    });

    it('starts the clock of a superseding trigger at the confirmation, not at the proposal', async () => {
      const first = await capture(9);
      const condition: Condition = { metric: 'inquiries', subject: 'campaign', operator: '>=', value: 10, units: 'count', period, aggregation: 'latest' };
      const decision: Decision = { id: randomUUID(), revision: 1, scope: ctx.scope, recordedAt: now, owner: 'owner', status: 'approved',
        action: 'repeat', alternatives: [], evidenceRefs: [{ id: first.claim.id, revision: 1 }], condition };
      await store.recordDecision(ctx, decision);
      const review = await store.createReview(ctx, { id: randomUUID(), scope: ctx.scope, decisionId: decision.id, condition, state: 'open',
        entries: [{ triggeringRevision: first.event.recordRef, reason: 'violated (9)', recordedAt: now }], owner: 'owner', escalationLevel: 0, deadline: now });
      const { claim: proposed } = await propose(agentCtx(), 12);
      const lateConfirmation = '2026-12-17T08:00:00Z';
      const confirmed = await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', lateConfirmation);
      const superseded = await store.updateReview({ ...ctx, assignment: { ...ctx.assignment, subject: 'owner' } },
        { ...review, state: 'superseded', supersededBy: { id: confirmed.id, revision: confirmed.revision }, supersededReason: 'Premise returned within condition' }, 'open');
      expect(superseded.supersededAt).toBe(lateConfirmation);
      expect((await store.listReviews(ctx, { state: 'superseded' }))[0]!.supersededAt).toBe(lateConfirmation);
    });

    it('only a person who did not write the claim may confirm it', async () => {
      const agent = agentCtx();
      const { claim: proposed } = await propose(agent);
      const missing = await denial(() => store.confirmClaim(reviewerCtx(), randomUUID(), 'confirm', confirmedAt));
      const attempts: [string, OperationContext][] = [
        // An agent never confirms, even with the review grant and even for another agent's claim.
        ['the author agent', { ...agent, assignment: { ...agent.assignment, operations: ['read', 'review'] } }],
        ['another agent', { ...agentCtx(), assignment: { ...agentCtx().assignment, operations: ['read', 'review'] } }],
        ['a system role', { ...ctx, assignment: { ...ctx.assignment, id: randomUUID(), subject: 'system', role: 'ingestion' } }],
        // A person who is the author (same subject, or the same assignment) never confirms their own claim.
        ['a person with the author subject', reviewerCtx('agent worker')],
        ['a person on the author assignment', { ...reviewerCtx(), assignment: { ...reviewerCtx().assignment, id: agent.assignment.id } }],
        // Without the review grant there is nothing to try.
        ['a person without review', { ...reviewerCtx(), assignment: { ...reviewerCtx().assignment, operations: ['read'] } }],
      ];
      for (const [name, caller] of attempts) {
        const result = await denial(() => store.confirmClaim(caller, proposed.id, 'confirm', confirmedAt));
        expect({ name, code: result.code, message: result.message }).toEqual({ name, code: 'NOT_FOUND', message: missing.message });
      }
      expect(await store.readClaimLineage(ctx)).toEqual([proposed]);
      expect(await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt)).toMatchObject({ revision: 2, trustStatus: 'confirmed' });
    });

    it('a person who wrote the claim cannot confirm it on a repeat either', async () => {
      const base = reviewerCtx('person author');
      const person: OperationContext = { ...base, assignment: { ...base.assignment, operations: ['read', 'capture', 'review'] } };
      const draft = record(person, 9);
      const claim: ActiveClaim = { ...draft.claim, trustStatus: 'proposed' };
      await store.capture(person, draft.source, draft.event, 'k-person', [claim]);
      await expect(store.confirmClaim(person, claim.id, 'confirm', confirmedAt)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await store.confirmClaim(reviewerCtx(), claim.id, 'confirm', confirmedAt);
      await expect(store.confirmClaim(person, claim.id, 'confirm', confirmedAt)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('rejects a confirmation dated before the revision it supersedes', async () => {
      const { claim: proposed } = await propose(agentCtx());
      await expect(store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', '2026-11-28T08:00:00Z')).rejects.toMatchObject({ code: 'INVALID' });
      expect(await store.readClaimLineage(ctx)).toEqual([proposed]);
    });

    it('is not found for a redacted claim, or one with a redacted ancestor or descendant', async () => {
      const agent = agentCtx();
      const missing = await denial(() => store.confirmClaim(reviewerCtx(), randomUUID(), 'confirm', confirmedAt));
      // The claim itself is redacted.
      const direct = await propose(agent, 9);
      await store.redact(ctx, { id: direct.claim.id, revision: 1 }, 'privacy');
      expect(await denial(() => store.confirmClaim(reviewerCtx(), direct.claim.id, 'confirm', confirmedAt))).toEqual(missing);

      // A proposed revision 2 whose ancestor (revision 1) is redacted, and one whose descendant (revision 2) is redacted.
      for (const redacted of [1, 2]) {
        const first = await propose(agent, 7 + redacted);
        const second = await propose(agent, 20 + redacted, { source: first.source, requestKey: 'fix-' + redacted });
        const [, latest] = (await store.readClaimLineage(ctx)).filter(claim => claim.id === first.claim.id);
        expect(latest).toMatchObject({ revision: 2, trustStatus: 'proposed' });
        await store.redact(ctx, { id: first.claim.id, revision: redacted }, 'privacy');
        expect(second.source.revision).toBe(2);
        expect(await denial(() => store.confirmClaim(reviewerCtx(), first.claim.id, 'confirm', confirmedAt))).toEqual(missing);
      }
    });

    it('is not found when the claim source is tombstoned, whatever the claim itself still says', async () => {
      const { claim: proposed, source } = await propose(agentCtx());
      const missing = await denial(() => store.confirmClaim(reviewerCtx(), randomUUID(), 'confirm', confirmedAt));
      // Simulate a source erased without its claims being retired, so only the source guard can refuse.
      const key = companyKey();
      const db = await Database.open(join(directory, ctx.assignment.companyId + '.db'), key, false, false);
      try {
        const { payload, ...metadata } = source;
        await db.put('source_revisions', canonical(ctx.scope), source.id, 1,
          { ...metadata, tombstone: { reason: 'privacy', redactedBy: 'admin', redactedAt: now } }, true);
      } finally { key.fill(0); await db.close(); }
      expect(await denial(() => store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', confirmedAt))).toEqual(missing);
      expect(await store.readClaimLineage(ctx)).toEqual([proposed]);
    });

    it('answers a confirmer from another scope exactly as it answers a missing claim', async () => {
      const { claim: proposed } = await propose(agentCtx());
      const foreign = context();
      await store.initializeCompany(foreign.assignment.companyId);
      const sameCompany = context(ctx.assignment.companyId);
      const outsiders = [foreign, sameCompany].map(caller => ({ ...caller, assignment: { ...caller.assignment, role: 'person', subject: 'outside person' } }));
      const missing = await denial(() => store.confirmClaim(reviewerCtx(), randomUUID(), 'confirm', confirmedAt));
      for (const outsider of outsiders) {
        expect(await denial(() => store.confirmClaim(outsider, proposed.id, 'confirm', confirmedAt))).toEqual(missing);
      }
      expect(await store.readClaimLineage(ctx)).toEqual([proposed]);
    });

    it('keeps the original observation time, so a late confirmation does not outrank a newer observation', async () => {
      // An older proposal from one source is confirmed after a newer confirmed value arrives from another.
      const { claim: proposed } = await propose(agentCtx(), 9);
      const newer = record(ctx, 14);
      const newerClaim: ActiveClaim = { ...newer.claim, recordedAt: '2026-11-29T08:30:00Z' };
      await store.capture(ctx, { ...newer.source, recordedAt: '2026-11-29T08:30:00Z' }, newer.event, 'k-newer', [newerClaim]);
      const confirmed = await store.confirmClaim(reviewerCtx(), proposed.id, 'confirm', '2026-11-29T12:00:00Z');
      const current = (await store.queryClaims(ctx)).filter(claim => claim.type === 'outcome');
      expect(current).toHaveLength(2);
      expect(current.every(claim => claim.conflicted && claim.trustStatus === 'confirmed')).toBe(true);
      // Trust ties, so recency decides, and the confirmation time is not an observation time.
      expect([...current].sort(compareClaimRecency)[0]).toMatchObject({ id: newerClaim.id });
      expect(confirmed.recordedAt).toBe(proposed.recordedAt);
      // An as-of read before the confirmation still sees the claim as proposed.
      expect(await store.queryClaims(ctx, { recordedAt: '2026-11-29T11:00:00Z' })).toContainEqual(expect.objectContaining({ id: proposed.id, revision: 1, trustStatus: 'proposed' }));
    });
  });

});
