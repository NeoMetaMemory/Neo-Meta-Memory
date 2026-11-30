import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Event, OperationContext, Scope, SourceRevision } from '@nmm/contracts';
import { Database, canonical, sha256 } from '../src/database.js';
import { LibsqlStorage } from '../src/storage.js';
import { KeyStore } from '../src/keys.js';
import { openV1 } from './fixtures/v1.mjs';

function context(): OperationContext {
  const companyId = randomUUID(), teamId = randomUUID(), projectId = randomUUID();
  return {
    scope: { level: 'project', companyId, teamId, projectId },
    assignment: { id: randomUUID(), issuerId: randomUUID(), subject: 'fixture', companyId, teamId, projectId,
      role: 'person', operations: ['read', 'capture', 'admin'], tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z' },
  };
}

function event(scope: Scope): Event {
  return { id: randomUUID(), scope, type: 'source.captured', version: 1, recordRef: { id: randomUUID(), revision: 1 } };
}

function cleanup(directory: string) {
  try { rmSync(directory, { recursive: true, force: true }); }
  catch (error) {
    if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

it('claims in commit order, fences expired owners and persists retry delays per consumer and scope', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-outbox-'));
  const storage = new LibsqlStorage(directory);
  const ctx = context();
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const events = [event(ctx.scope), event(ctx.scope)];
    for (const entry of events) {
      const payload = { value: 1 };
      const source: SourceRevision = { ...entry.recordRef, scope: ctx.scope, payload, hash: sha256(JSON.stringify(payload)),
        sourceKind: 'report', recordedAt: '2026-11-30T00:00:00Z',
        author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
      await storage.capture(ctx, source, entry, randomUUID(), []);
    }
    const a = storage.createConsumer('subscriber', ctx.scope);
    const b = storage.createConsumer('subscriber', ctx.scope);
    const other = storage.createConsumer('other', ctx.scope);
    const first = await a.claimCheckpoint(100, 10);
    if (first.state !== 'claimed') throw new Error('Expected claim');
    expect(first.lease.event).toEqual(events[0]);
    expect(await b.claimCheckpoint(109, 10)).toEqual({ state: 'blocked', retryAt: 110 });
    expect(await storage.hasProcessed(ctx, 'subscriber', events[0]!.id)).toBe(false);
    expect(await other.claimCheckpoint(109, 10)).toMatchObject({ state: 'claimed', lease: { event: events[0] } });
    const reclaimed = await b.claimCheckpoint(110, 10);
    if (reclaimed.state !== 'claimed') throw new Error('Expected reclaimed lease');
    expect(reclaimed.lease.event).toEqual(events[0]);
    expect(await a.markProcessed(first.lease, 111)).toBe(false);
    expect(await b.release(reclaimed.lease, 111, 125)).toBe(true);
    expect(await b.markProcessed(reclaimed.lease, 112)).toBe(false);
    expect(await a.claimCheckpoint(124, 10)).toEqual({ state: 'blocked', retryAt: 125 });
    const retry = await a.claimCheckpoint(125, 10);
    if (retry.state !== 'claimed') throw new Error('Expected retry');
    expect(await a.markProcessed(retry.lease, 126)).toBe(true);
    const second = await b.claimCheckpoint(127, 10);
    if (second.state !== 'claimed') throw new Error('Expected second event');
    expect(second.lease.event).toEqual(events[1]);
    expect(await b.markProcessed(second.lease, 128)).toBe(true);
    expect(await a.claimCheckpoint(1000, 10)).toEqual({ state: 'empty' });
    expect(await storage.readOutbox(ctx, 'subscriber')).toEqual([]);
    expect(await storage.readOutbox(ctx, 'other')).toEqual(events);
    const foreignScope: Scope = { ...ctx.scope, level: 'project', teamId: randomUUID(), projectId: randomUUID() };
    const foreign = storage.createConsumer('subscriber', foreignScope);
    expect(await foreign.claimCheckpoint(1000, 10)).toEqual({ state: 'empty' });
    await expect(foreign.markProcessed(retry.lease, 126)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  } finally { await storage.close(); cleanup(directory); }
});

it('migrates a v1 database and retains a verified rollback snapshot readable by the v1 implementation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-v1-'));
  const key = randomBytes(32);
  const path = join(directory, 'company.db');
  try {
    const old = await openV1(path, key);
    const entry = event(context().scope);
    const scope = canonical(entry.scope);
    const checkpointId = sha256(canonical(['worker', entry.id]));
    let digest: string;
    try {
      await old.put('outbox_events', scope, entry.id, 1, entry);
      await old.put('consumer_checkpoints', scope, checkpointId, 1, { consumer: 'worker', eventId: entry.id });
      digest = await old.digest();
    } finally { await old.close(); }
    const migrated = await Database.open(path, key);
    try {
      expect(await migrated.sql('PRAGMA user_version')).toEqual([{ user_version: 2 }]);
      expect(await migrated.get('outbox_events', scope, entry.id, 1)).toEqual(entry);
      expect(await migrated.get('consumer_checkpoints', scope, checkpointId, 1)).toBeUndefined();
    } finally { await migrated.close(); }
    const backups = readdirSync(directory).filter(file => file.endsWith('.backup'));
    expect(backups).toHaveLength(1);
    const rollback = await openV1(join(directory, backups[0]!), key, { initialize: false });
    try {
      expect(await rollback.digest()).toBe(digest);
      expect(await rollback.get('consumer_checkpoints', scope, checkpointId, 1)).toEqual({ consumer: 'worker', eventId: entry.id });
    } finally { await rollback.close(); }
  } finally { key.fill(0); cleanup(directory); }
});

it('allows late completion without reclaim and fences stale tokens and owners independently', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-fence-'));
  const storage = new LibsqlStorage(directory);
  const ctx = context();
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    for (let i = 0; i < 2; i++) {
      const entry = event(ctx.scope);
      const payload = { value: i };
      const source: SourceRevision = { ...entry.recordRef, scope: ctx.scope, payload, hash: sha256(JSON.stringify(payload)),
        sourceKind: 'report', recordedAt: '2026-11-30T00:00:00Z',
        author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
      await storage.capture(ctx, source, entry, randomUUID(), []);
    }
    const a = storage.createConsumer('subscriber', ctx.scope);
    const b = storage.createConsumer('subscriber', ctx.scope);
    const first = await a.claimCheckpoint(100, 10);
    if (first.state !== 'claimed') throw new Error('Expected claim');
    expect(await a.markProcessed(first.lease, 110)).toBe(true);
    const old = await a.claimCheckpoint(120, 10);
    const current = await a.claimCheckpoint(130, 10);
    if (old.state !== 'claimed' || current.state !== 'claimed') throw new Error('Expected claims');
    expect(await a.markProcessed(old.lease, 131)).toBe(false);
    expect(await a.release(old.lease, 131, 140)).toBe(false);
    // Same token presented by the wrong owner must independently fail.
    expect(await b.markProcessed(current.lease, 131)).toBe(false);
    expect(await b.release(current.lease, 131, 140)).toBe(false);
    const wrongScope = { ...current.lease, event: { ...current.lease.event,
      scope: { ...ctx.scope, level: 'project' as const, teamId: randomUUID(), projectId: randomUUID() } } };
    // Keep the correct owner and token, but change the scope carried by the lease.
    await expect(a.markProcessed(wrongScope, 131)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(a.release(wrongScope, 131, 140)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(a.renew(wrongScope, 131, 10)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await a.markProcessed(current.lease, 141)).toBe(true);
    expect(await a.markProcessed(current.lease, 142)).toBe(false);
  } finally { await storage.close(); cleanup(directory); }
});

it('renews only the current owner and token and extends the claim', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-renew-'));
  const storage = new LibsqlStorage(directory);
  const ctx = context();
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const entry = event(ctx.scope);
    const payload = { value: 1 };
    const source: SourceRevision = { ...entry.recordRef, scope: ctx.scope, payload, hash: sha256(JSON.stringify(payload)),
      sourceKind: 'report', recordedAt: '2026-11-30T00:00:00Z',
      author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
    await storage.capture(ctx, source, entry, randomUUID(), []);
    const a = storage.createConsumer('subscriber', ctx.scope);
    const b = storage.createConsumer('subscriber', ctx.scope);
    const first = await a.claimCheckpoint(100, 10);
    if (first.state !== 'claimed') throw new Error('Expected claim');
    expect(await a.renew(first.lease, 105, 10)).toBe(true);
    // A shorter renewal never pulls the expiry earlier.
    expect(await a.renew(first.lease, 106, 1)).toBe(true);
    expect(await b.claimCheckpoint(110, 10)).toEqual({ state: 'blocked', retryAt: 115 });
    expect(await b.renew(first.lease, 110, 10)).toBe(false);
    const next = await a.claimCheckpoint(115, 10);
    if (next.state !== 'claimed') throw new Error('Expected reclaim');
    expect(await a.renew(first.lease, 116, 10)).toBe(false);
    expect(await a.markProcessed(first.lease, 116)).toBe(false);
    expect(await a.markProcessed(next.lease, 116)).toBe(true);
  } finally { await storage.close(); cleanup(directory); }
});
it('keeps physical erasure pending while a migration snapshot exists', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-snapshot-redaction-'));
  const ctx = context();
  ctx.assignment.operations.push('redact');
  const keys = new KeyStore(directory);
  const key = keys.get(ctx.scope.companyId, true);
  const path = keys.database(ctx.scope.companyId);
  const entry = event(ctx.scope);
  const payload = { value: 'synthetic redaction target' };
  const source: SourceRevision = { ...entry.recordRef, scope: ctx.scope, payload, hash: sha256(JSON.stringify(payload)),
    sourceKind: 'report', recordedAt: '2026-11-30T00:00:00Z',
    author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
  const old = await openV1(path, key);
  await old.put('source_revisions', canonical(ctx.scope), source.id, 1, source);
  await old.put('source_heads', canonical(ctx.scope), source.id, 1, { revision: 1 });
  old.close();
  keys.close();
  key.fill(0);
  const storage = new LibsqlStorage(directory);
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    expect((await storage.redact(ctx, entry.recordRef, 'fixture')).physicalErasureStatus).toBe('pending physical erasure');
    expect(await storage.redactionStatus(ctx, entry.recordRef)).toBe('pending physical erasure');
    expect(readdirSync(directory)).toContain(ctx.scope.companyId + '.db.v1-manifest.json');
    const admin = { ...ctx, scope: { level: 'company' as const, companyId: ctx.scope.companyId } };
    await storage.deleteMigrationSnapshots(admin);
    expect(await storage.redactionStatus(ctx, entry.recordRef)).toBe('completed');
    expect(readdirSync(directory).filter(file => file.endsWith('.backup'))).toHaveLength(0);
  } finally { await storage.close(); cleanup(directory); }
});
it('empty durable polls return at most one row and take no write transaction', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-empty-poll-'));
  const ctx = context();
  const keys = new KeyStore(directory);
  const key = keys.get(ctx.scope.companyId, true);
  const db = await Database.open(keys.database(ctx.scope.companyId), key);
  const scope = canonical(ctx.scope);
  await db.transaction(async () => {
    for (let i = 0; i < 2000; i++) {
      const entry = event(ctx.scope);
      await db.put('outbox_events', scope, entry.id, 1, entry);
      await db.put('consumer_checkpoints', scope, sha256(canonical(['worker', entry.id])), 1,
        { consumer: 'worker', eventId: entry.id, state: 'processed' });
    }
  });
  await db.close();
  keys.close();
  key.fill(0);
  const storage = new LibsqlStorage(directory);
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const original = Database.prototype.sql;
    let rows = 0;
    let antiJoin: { db: Database; sql: string; args: unknown } | undefined;
    const spy = vi.spyOn(Database.prototype, 'sql').mockImplementation(async function (this: Database, sql, args) {
      if (sql.includes('NOT EXISTS')) antiJoin = { db: this, sql, args };
      const result = await original.call(this, sql, args);
      rows += result.length;
      return result;
    });
    try {
      const started = performance.now();
      expect(await storage.createConsumer('worker', ctx.scope).claimCheckpoint(100, 10)).toEqual({ state: 'empty' });
      const elapsed = performance.now() - started;
      expect(spy.mock.calls.some(([sql]) => sql === 'BEGIN IMMEDIATE')).toBe(false);
      expect(rows).toBeLessThanOrEqual(1);
      // The checkpoint lookup must use all three index columns (scope, consumer, eventId);
      // with only two it scans every checkpoint per event, which is quadratic.
      expect(antiJoin).toBeDefined();
      const plan = await original.call(antiJoin!.db, 'EXPLAIN QUERY PLAN ' + antiJoin!.sql, antiJoin!.args as never);
      const lookup = plan.map(row => String((row as { detail?: unknown }).detail)).find(detail => detail.includes('processed_checkpoint'));
      expect(lookup).toMatch(/scope=\? AND <expr>=\? AND <expr>=\?/);
      expect(elapsed).toBeLessThan(1000);
    } finally { spy.mockRestore(); }
  } finally { await storage.close(); cleanup(directory); }
}, 30000);
it('counts attempts and keeps only an error code on the checkpoint', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-attempts-'));
  const ctx = context();
  const keys = new KeyStore(directory);
  const key = keys.get(ctx.scope.companyId, true);
  const storage = new LibsqlStorage(directory);
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const entry = event(ctx.scope);
    const payload = { value: 1 };
    const source: SourceRevision = { ...entry.recordRef, scope: ctx.scope, payload, hash: sha256(JSON.stringify(payload)),
      sourceKind: 'report', recordedAt: '2026-11-30T00:00:00Z',
      author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
    await storage.capture(ctx, source, entry, randomUUID(), []);
    const consumer = storage.createConsumer('poison', ctx.scope);
    expect(await consumer.stuck!(1)).toEqual([]);
    let now = 100;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const claim = await consumer.claimCheckpoint(now, 10);
      if (claim.state !== 'claimed') throw new Error('Expected claim');
      // Message-like text must never be stored. A valid code is.
      const code = attempt === 2 ? 'secret-token abc: raw source text' : 'HANDLER_ERROR';
      expect(await consumer.release(claim.lease, now + 1, now + 5, code)).toBe(true);
      now += 5;
      expect(await consumer.stuck!(attempt)).toEqual([{ eventId: entry.id, attempts: attempt, state: 'waiting',
        retryAt: now, lastError: attempt === 2 ? 'UNKNOWN' : 'HANDLER_ERROR' }]);
      expect(await consumer.stuck!(attempt + 1)).toEqual([]);
    }
    // An expired claim also counts as an attempt.
    const crashed = await consumer.claimCheckpoint(now, 10);
    if (crashed.state !== 'claimed') throw new Error('Expected claim');
    expect(await consumer.stuck!(5)).toMatchObject([{ attempts: 5, state: 'claimed', lastError: 'HANDLER_ERROR' }]);
    expect(await storage.createConsumer('other', ctx.scope).stuck!(1)).toEqual([]);
    expect(await storage.createConsumer('poison', { ...ctx.scope, projectId: randomUUID() }).stuck!(1)).toEqual([]);
    const raw = await Database.open(keys.database(ctx.scope.companyId), key, false, false);
    try {
      const rows = await raw.sql('SELECT body FROM consumer_checkpoints');
      expect(rows).toHaveLength(1);
      expect(String(rows[0]!.body)).not.toMatch(/secret|source text/);
    } finally { await raw.close(); }
    expect(await consumer.markProcessed(crashed.lease, now + 1)).toBe(true);
    expect(await consumer.stuck!(1)).toEqual([]);
  } finally { await storage.close(); keys.close(); key.fill(0); cleanup(directory); }
});

it('migrates a v1 company file with checkpoints together with a non-empty v1 audit store', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-v1-audit-'));
  const ctx = context();
  ctx.assignment.operations.push('admin');
  const scope = canonical(ctx.scope);
  const keys = new KeyStore(directory);
  const companyKey = keys.get(ctx.scope.companyId, true);
  const auditKey = keys.get('audit', true);
  const events = [event(ctx.scope), event(ctx.scope)];
  const auditScope = { level: 'company' as const, companyId: ctx.scope.companyId };
  const entries = [0, 1].map(index => ({ id: randomUUID(), time: '2026-11-30T00:00:0' + index + 'Z', actor: 'fixture',
    assignmentId: ctx.assignment.id, operation: 'capture', result: 'completed' }));
  const old = await openV1(keys.database(ctx.scope.companyId), companyKey);
  const oldAudit = await openV1(keys.database('audit'), auditKey, { audit: true });
  try {
    for (const entry of events) {
      await old.put('outbox_events', scope, entry.id, 1, entry);
      await old.put('consumer_checkpoints', scope, sha256(canonical(['worker', entry.id])), 1, { consumer: 'worker', eventId: entry.id });
    }
    for (const entry of entries) await oldAudit.put('audit_events', canonical(auditScope), entry.id, 1, entry);
  } finally { old.close(); oldAudit.close(); keys.close(); companyKey.fill(0); auditKey.fill(0); }
  const storage = new LibsqlStorage(directory);
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const admin = { ...ctx, scope: auditScope };
    expect(await storage.listAudit(admin)).toEqual(entries);
    const consumer = storage.createConsumer('worker', ctx.scope);
    for (const entry of events) {
      const claim = await consumer.claimCheckpoint(100, 10);
      if (claim.state !== 'claimed') throw new Error('Expected replay of ' + entry.id);
      expect(claim.lease.event).toEqual(entry);
      expect(await consumer.markProcessed(claim.lease, 101)).toBe(true);
    }
    expect(await consumer.claimCheckpoint(102, 10)).toEqual({ state: 'empty' });
    // The audit store and the company file each keep their own rollback snapshot.
    expect(readdirSync(directory).filter(file => file.startsWith('audit.db.v1-') && file.endsWith('.backup'))).toHaveLength(1);
    expect(readdirSync(directory).filter(file => file.startsWith(ctx.scope.companyId + '.db.v1-') && file.endsWith('.backup'))).toHaveLength(1);
  } finally { await storage.close(); cleanup(directory); }
});

function snapshots(directory: string, database: string) {
  const files = readdirSync(directory).filter(file => file.startsWith(database + '.v1-') && file.endsWith('.backup'));
  const manifest = join(directory, database + '.v1-manifest.json');
  const listed: string[] = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).snapshots : [];
  return { files, listed };
}

for (const failure of ['snapshot verification', 'version commit'] as const) {
  it('an interrupted migration (' + failure + ') leaves an openable v1 file and a consistent snapshot manifest', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'nmm-v1-interrupt-'));
    const ctx = context();
    const keys = new KeyStore(directory);
    const key = keys.get(ctx.scope.companyId, true);
    const path = keys.database(ctx.scope.companyId);
    const database = ctx.scope.companyId + '.db';
    const scope = canonical(ctx.scope);
    const entry = event(ctx.scope);
    const old = await openV1(path, key);
    let digest: string;
    try {
      await old.put('outbox_events', scope, entry.id, 1, entry);
      await old.put('consumer_checkpoints', scope, sha256(canonical(['worker', entry.id])), 1, { consumer: 'worker', eventId: entry.id });
      digest = await old.digest();
    } finally { old.close(); keys.close(); }
    const storage = new LibsqlStorage(directory);
    const check = async () => {
      const reread = await openV1(path, key, { initialize: false });
      try { expect(await reread.digest()).toBe(digest); } finally { reread.close(); }
    };
    try {
      let attempted = 0;
      for (let round = 0; round < 2; round++) {
        const sql = Database.prototype.sql;
        const digestOf = Database.prototype.digest;
        const spies = [
          failure === 'snapshot verification'
            ? vi.spyOn(Database.prototype, 'digest').mockImplementation(async function (this: Database, version) {
              // First call fingerprints the live v1 file. The second reads the snapshot.
              if (++attempted % 2 === 0) throw new Error('injected');
              return digestOf.call(this, version);
            })
            : vi.spyOn(Database.prototype, 'sql').mockImplementation(async function (this: Database, statement, args) {
              if (statement === 'PRAGMA user_version = 2') throw new Error('injected');
              return sql.call(this, statement, args);
            }),
        ];
        try { await expect(storage.initializeCompany(ctx.scope.companyId)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' }); }
        finally { for (const spy of spies) spy.mockRestore(); }
        await check();
        const state = snapshots(directory, database);
        expect(state.files.length).toBeLessThanOrEqual(1);
        // Every snapshot on disk is named by the manifest, which names nothing else.
        expect(state.listed.slice().sort()).toEqual(state.files.slice().sort());
      }
      const orphan = snapshots(directory, database).files;
      await storage.initializeCompany(ctx.scope.companyId);
      const consumer = storage.createConsumer('worker', ctx.scope);
      const claim = await consumer.claimCheckpoint(100, 10);
      expect(claim).toMatchObject({ state: 'claimed', lease: { event: entry } });
      const done = snapshots(directory, database);
      expect(done.files).toHaveLength(1);
      expect(done.files).not.toEqual(orphan);
      expect(done.listed).toEqual(done.files);
      const rollback = await openV1(join(directory, done.files[0]!), key, { initialize: false });
      try { expect(await rollback.digest()).toBe(digest); } finally { rollback.close(); }
    } finally { key.fill(0); await storage.close(); cleanup(directory); }
  });
}
