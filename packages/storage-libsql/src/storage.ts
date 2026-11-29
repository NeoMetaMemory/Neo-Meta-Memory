import { randomUUID } from 'node:crypto';
import { copyFileSync, constants, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  activeClaimSchema, auditEventSchema, recordRefSchema, decisionSchema, eventSchema, idSchema, MemoryError,
  reviewSchema, scopeSchema, sourceRevisionSchema, workLogEntrySchema,
} from '@nmm/contracts';
import type {
  AsOf, AuditEvent, Claim, Decision, Event, EvidenceRef, OperationContext, RecordRef,
  Review, ReviewEntry, ReviewFilter, Scope, SourceRevision, StorageProvider, ValidPeriod, WorkLogEntry,
} from '@nmm/contracts';
import { Database, canonical, sha256 } from './database.js';
import { KeyStore, companyId } from './keys.js';

interface ParsedSchema<T> { safeParse(input: unknown): { success: true; data: T } | { success: false } }
function parse<T>(schema: ParsedSchema<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new MemoryError('INVALID', 'Invalid storage input');
  return result.data;
}
function scopeKey(scope: Scope): string { return canonical(parse(scopeSchema, scope)); }
function sameScope(left: Scope, right: Scope): void {
  if (scopeKey(left) !== scopeKey(right)) throw new MemoryError('NOT_FOUND');
}
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new MemoryError('NOT_FOUND');
  return value;
}
function conflict(): never { throw new MemoryError('CONFLICT'); }
function invalid(): never { throw new MemoryError('INVALID', 'Invalid storage input'); }
function overlaps(a: ValidPeriod, b: ValidPeriod): boolean {
  return Date.parse(a.start) < Date.parse(b.end) && Date.parse(b.start) < Date.parse(a.end);
}
function auditScope(id: string): Scope { return { level: 'company', companyId: companyId(id) }; }

interface Head { revision: number }
interface CaptureReceipt { fingerprint: string; ref: RecordRef }
interface StoredReview { decisionId: string; conditionKey: string; review: Review }
interface Checkpoint { consumer: string; eventId: string }
export interface ClaimQuery {
  metric?: string;
  subject?: string;
  validPeriod?: ValidPeriod;
  recordedAt?: string;
}
export interface BackupManifest { companyId: string; schemaVersion: 1; digest: string }
export interface Redaction { reason: string; redactedBy: string; redactedAt: string }
type ActiveClaim = Extract<Claim, { type: string }>;
type ClaimTombstone = Exclude<Claim, ActiveClaim>;
type StoredClaim = Claim;
const isRedacted = (claim: StoredClaim): claim is ClaimTombstone => !('type' in claim);

export class LibsqlStorage implements StorageProvider {
  private readonly keys: KeyStore;
  private readonly stores = new Map<string, Promise<Database>>();
  private closed = false;

  constructor(directory: string) { this.keys = new KeyStore(directory); }

  private async open(name: string, create = false): Promise<Database> {
    if (this.closed) throw new MemoryError('PROVIDER_UNAVAILABLE');
    if (name !== 'audit') name = companyId(name);
    if (!this.keys.has(name)) {
      const cached = this.stores.get(name);
      if (cached) { await (await cached).close(); this.stores.delete(name); }
      if (!create) throw new MemoryError('NOT_FOUND');
    }
    let pending = this.stores.get(name);
    if (!pending) {
      if (!create && !existsSync(this.keys.database(name))) throw new MemoryError('NOT_FOUND');
      const key = this.keys.get(name, create);
      pending = Database.open(this.keys.database(name), key, name === 'audit').finally(() => key.fill(0));
      this.stores.set(name, pending);
      pending.catch(() => { if (this.stores.get(name) === pending) this.stores.delete(name); });
    }
    return pending;
  }

  async initializeCompany(id: string): Promise<void> {
    await this.open(companyId(id), true);
    await this.open('audit', true);
  }

  async isAvailable(scope: Scope): Promise<boolean> {
    try { await this.open(parse(scopeSchema, scope).companyId); return true; }
    catch { return false; }
  }

  /** Contexts are produced by the verified host. Storage enforces the exact selected scope. */
  private async scoped(context: OperationContext, operation: OperationContext["assignment"]["operations"][number] = "read"): Promise<{ db: Database; scope: string }> {
    const selected = parse(scopeSchema, context.scope);
    if (companyId(selected.companyId) !== companyId(context.assignment.companyId)) throw new MemoryError('NOT_FOUND');
    const project: Scope = { level: 'project', companyId: context.assignment.companyId, teamId: context.assignment.teamId, projectId: context.assignment.projectId };
    const granted = context.assignment.operations.includes(operation) ||
      (operation === 'redact' && context.assignment.operations.includes('admin'));
    const scopes = operation === 'read' || operation === 'redact'
      ? [project, ...(context.assignment.readScopes ?? [])] : [project];
    if (!granted || !scopes.some(grant => scopeKey(grant) === scopeKey(selected))) throw new MemoryError('NOT_FOUND');
    return { db: await this.open(selected.companyId), scope: scopeKey(selected) };
  }

  private validateSource(context: OperationContext, input: SourceRevision, inputEvent: Event, inputs: readonly Claim[]) {
    const source = parse(sourceRevisionSchema, input);
    const event = parse(eventSchema, inputEvent);
    sameScope(context.scope, source.scope);
    sameScope(context.scope, event.scope);
    if (source.tombstone || event.recordRef.id !== source.id || event.recordRef.revision !== source.revision) invalid();
    if (source.payload !== undefined && sha256(JSON.stringify(source.payload)) !== source.hash) invalid();
    if (source.attachment && source.attachment.hash !== source.hash) invalid();
    const claims = inputs.map(inputClaim => {
      const claim = parse(activeClaimSchema, inputClaim);
      sameScope(context.scope, claim.scope);
      if (claim.evidence.id !== source.id || claim.evidence.revision !== source.revision) invalid();
      return claim;
    });
    return { source, event, claims };
  }

  async capture(context: OperationContext, input: SourceRevision, inputEvent: Event, requestKey: string, inputs: readonly Claim[] = []): Promise<SourceRevision> {
    const { source, event, claims } = this.validateSource(context, input, inputEvent, inputs);
    if (!requestKey || source.revision !== 1 || source.predecessor) invalid();
    const { db, scope } = await this.scoped(context, 'capture');
    const key = sha256(requestKey);
    // Request identity excludes server-generated IDs and arrival time.
    const fingerprint = sha256(canonical({
      sourceKind: source.sourceKind, payload: source.payload, attachment: source.attachment, author: source.author,
      claims: claims.map(({ id, recordedAt, evidence, ...claim }) => ({ ...claim, locator: evidence.locator })),
      eventType: event.type, eventVersion: event.version,
    }));
    return db.transaction(async () => {
      const receipt = await db.get<CaptureReceipt>('capture_idempotency', scope, key, 1);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) conflict();
        return required(await db.get<SourceRevision>('source_revisions', scope, receipt.ref.id, receipt.ref.revision));
      }
      await db.put('source_heads', scope, source.id, 1, { revision: 1 });
      await db.put('source_revisions', scope, source.id, 1, source);
      for (const claim of claims) await db.put('claims', scope, claim.id, claim.revision, claim);
      await db.put('outbox_events', scope, event.id, 1, event);
      await db.put('capture_idempotency', scope, key, 1, { fingerprint, ref: { id: source.id, revision: 1 } });
      return source;
    });
  }

  async getRevision(context: OperationContext, ref: RecordRef): Promise<SourceRevision> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => required(await db.get<SourceRevision>('source_revisions', scope, parse(idSchema, ref.id), parse(recordRefSchema, { id: ref.id, revision: ref.revision }).revision)));
  }

  async getCurrent(context: OperationContext, id: string): Promise<SourceRevision> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => {
      const normalized = parse(idSchema, id);
      const head = required(await db.get<Head>('source_heads', scope, normalized, 1));
      return required(await db.get<SourceRevision>('source_revisions', scope, normalized, head.revision));
    });
  }

  async cite(context: OperationContext, evidenceRef: EvidenceRef, asOf?: AsOf): Promise<SourceRevision> {
    const source = await this.getRevision(context, evidenceRef);
    if (asOf?.recordedAt && Date.parse(source.recordedAt) > Date.parse(asOf.recordedAt)) throw new MemoryError('NOT_FOUND');
    if (asOf?.validPeriod) {
      const claims = await this.queryClaims(context, { validPeriod: asOf.validPeriod });
      if (!claims.some(claim => claim.evidence.id === source.id && claim.evidence.revision === source.revision)) throw new MemoryError('NOT_FOUND');
    }
    return source;
  }

  async correct(context: OperationContext, expectedRevision: number, input: SourceRevision, inputEvent: Event, inputs: readonly Claim[] = []): Promise<SourceRevision> {
    const { source, event, claims } = this.validateSource(context, input, inputEvent, inputs);
    if (source.revision !== expectedRevision + 1 || source.predecessor?.id !== source.id || source.predecessor.revision !== expectedRevision) invalid();
    const { db, scope } = await this.scoped(context, 'correct');
    return db.transaction(async () => {
      const head = required(await db.get<Head>('source_heads', scope, source.id, 1));
      if (head.revision !== expectedRevision) conflict();
      required(await db.get<SourceRevision>('source_revisions', scope, source.id, expectedRevision));
      await db.put('source_revisions', scope, source.id, source.revision, source);
      for (const claim of claims) await db.put('claims', scope, claim.id, claim.revision, claim);
      await db.put('source_heads', scope, source.id, 1, { revision: source.revision }, true);
      await db.put('outbox_events', scope, event.id, 1, event);
      return source;
    });
  }

  async listSources(context: OperationContext): Promise<SourceRevision[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(() => db.list<SourceRevision>('source_revisions', scope));
  }

  async queryClaims(context: OperationContext, query: ClaimQuery = {}): Promise<ActiveClaim[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => (await db.list<StoredClaim>('claims', scope))
      .filter((claim): claim is ActiveClaim => !isRedacted(claim))
      .filter(claim => (query.metric === undefined || query.metric === claim.metric)
        && (query.subject === undefined || query.subject === claim.subject)
        && (query.validPeriod === undefined || overlaps(claim.validPeriod, query.validPeriod))
        && (query.recordedAt === undefined || Date.parse(claim.recordedAt) <= Date.parse(query.recordedAt))));
  }

  async recordWork(context: OperationContext, input: WorkLogEntry): Promise<WorkLogEntry> {
    const entry = parse(workLogEntrySchema, input);
    sameScope(context.scope, entry.scope);
    if (entry.scope.level !== 'project' || entry.projectId !== entry.scope.projectId || entry.assignmentId !== context.assignment.id) invalid();
    const { db, scope } = await this.scoped(context, 'record_work');
    return db.transaction(async () => {
      await db.put('work_log', scope, entry.id, 1, entry);
      return entry;
    });
  }

  async listWorkLog(context: OperationContext): Promise<WorkLogEntry[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(() => db.list<WorkLogEntry>('work_log', scope));
  }

  async recordDecision(context: OperationContext, input: Decision): Promise<Decision> {
    const decision = parse(decisionSchema, input);
    sameScope(context.scope, decision.scope);
    const { db, scope } = await this.scoped(context, 'decide');
    return db.transaction(async () => {
      for (const ref of decision.evidenceRefs) {
        const claim = required(await db.get<StoredClaim>('claims', scope, ref.id, ref.revision));
        if (isRedacted(claim)) throw new MemoryError('NOT_FOUND');
      }
      const revisions = await db.list<Decision>('decisions', scope, decision.id);
      if (decision.revision !== Math.max(0, ...revisions.map(item => item.revision)) + 1) conflict();
      await db.put('decisions', scope, decision.id, decision.revision, decision);
      if (decision.condition) await db.put('conditions', scope, decision.id, decision.revision, decision.condition);
      return decision;
    });
  }

  async listDecisions(context: OperationContext): Promise<Decision[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(() => db.list<Decision>('decisions', scope));
  }

  private conditionKey(review: Review): string { return sha256(canonical(review.condition ?? null)); }

  private async appendEntries(db: Database, scope: string, reviewId: string, entries: readonly ReviewEntry[]): Promise<ReviewEntry[]> {
    for (const entry of entries) {
      const ref = entry.triggeringRevision;
      const key = reviewId + ':' + ref.id;
      if (!await db.get('review_entries', scope, key, ref.revision)) {
        const claim = await db.get<StoredClaim>('claims', scope, ref.id, ref.revision);
        const source = await db.get<SourceRevision>('source_revisions', scope, ref.id, ref.revision);
        if ((!claim || isRedacted(claim)) && (!source || source.tombstone)) throw new MemoryError('NOT_FOUND');
        await db.put('review_entries', scope, key, ref.revision, { reviewId, entry });
      }
    }
    return (await db.list<{ reviewId: string; entry: ReviewEntry }>('review_entries', scope))
      .filter(row => row.reviewId === reviewId).map(row => row.entry);
  }

  async createReview(context: OperationContext, input: Review): Promise<Review> {
    const review = parse(reviewSchema, input);
    sameScope(context.scope, review.scope);
    if (review.state !== 'open') invalid();
    const { db, scope } = await this.scoped(context, 'review');
    return db.transaction(async () => {
      const decisions = await db.list<Decision>('decisions', scope, review.decisionId);
      if (!decisions.length) throw new MemoryError('NOT_FOUND');
      const latest = decisions.reduce((a,b) => a.revision > b.revision ? a : b);
      if (canonical(latest.condition ?? null) !== canonical(review.condition ?? null)) invalid();
      const conditionKey = this.conditionKey(review);
      const matching = (await db.list<StoredReview>('reviews', scope)).filter(row =>
        row.decisionId === review.decisionId && row.conditionKey === conditionKey);
      const existing = matching.find(row => ['open', 'acknowledged'].includes(row.review.state));
      const recorded = (entry: ReviewEntry) => matching.some(row => row.review.entries.some(previous =>
        previous.triggeringRevision.id === entry.triggeringRevision.id &&
        previous.triggeringRevision.revision === entry.triggeringRevision.revision));
      const fresh = review.entries.filter(entry => !recorded(entry));
      if (!existing && review.entries.length && !fresh.length) {
        return matching.find(row => row.review.entries.some(entry =>
          review.entries.some(candidate => canonical(candidate.triggeringRevision) === canonical(entry.triggeringRevision))))!.review;
      }
      const target = existing?.review ?? review;
      const entries = await this.appendEntries(db, scope, target.id, fresh);
      const updated = { ...target, entries };
      await db.put('reviews', scope, target.id, 1, { decisionId: target.decisionId, conditionKey, review: updated }, !!existing);
      return updated;
    });
  }

  async listReviews(context: OperationContext, filter: ReviewFilter = {}): Promise<Review[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => (await db.list<StoredReview>('reviews', scope)).map(row => row.review)
      .filter(review => (filter.state === undefined || review.state === filter.state)
        && (filter.owner === undefined || review.owner === filter.owner)
        && (filter.escalationLevel === undefined || review.escalationLevel === filter.escalationLevel)));
  }

  async updateReview(context: OperationContext, input: Review, expectedState: Review['state']): Promise<Review> {
    const review = parse(reviewSchema, input);
    sameScope(context.scope, review.scope);
    const { db, scope } = await this.scoped(context, 'review');
    return db.transaction(async () => {
      const existing = required(await db.get<StoredReview>('reviews', scope, review.id, 1));
      if (existing.review.state !== expectedState) conflict();
      if (existing.decisionId !== review.decisionId || existing.conditionKey !== this.conditionKey(review)) invalid();
      if (['resolved','superseded'].includes(expectedState)) conflict();
      if (expectedState === 'acknowledged' && review.state === 'open') conflict();
      const entries = await this.appendEntries(db, scope, review.id, review.entries);
      const updated = { ...review, entries };
      await db.put('reviews', scope, review.id, 1, { ...existing, review: updated }, true);
      return updated;
    });
  }

  async readOutbox(context: OperationContext, consumer: string, limit = 100): Promise<Event[]> {
    if (!consumer || !Number.isSafeInteger(limit) || limit < 1) invalid();
    const { db, scope } = await this.scoped(context);
    return db.run(async () => {
      const processed = new Set((await db.list<Checkpoint>('consumer_checkpoints', scope)).filter(row => row.consumer === consumer).map(row => row.eventId));
      return (await db.list<Event>('outbox_events', scope)).filter(event => !processed.has(event.id)).slice(0, limit);
    });
  }

  async hasProcessed(context: OperationContext, consumer: string, eventId: string): Promise<boolean> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => !!await db.get('consumer_checkpoints', scope, sha256(canonical([consumer,parse(idSchema, eventId)])), 1));
  }

  async claimCheckpoint(context: OperationContext, consumer: string, eventId: string): Promise<boolean> {
    if (!consumer) invalid();
    const { db, scope } = await this.scoped(context);
    return db.transaction(async () => {
      eventId = parse(idSchema, eventId);
      required(await db.get<Event>('outbox_events', scope, eventId, 1));
      const key = sha256(canonical([consumer,eventId]));
      if (await db.get('consumer_checkpoints', scope, key, 1)) return false;
      await db.put('consumer_checkpoints', scope, key, 1, { consumer, eventId });
      return true;
    });
  }

  async markProcessed(context: OperationContext, consumer: string, eventId: string): Promise<void> {
    await this.claimCheckpoint(context, consumer, eventId);
  }

  async redact(context: OperationContext, ref: RecordRef, reason: string, eventInput?: Event): Promise<SourceRevision> {
    if (!reason.trim()) invalid();
    ref = parse(recordRefSchema, ref);
    if (!context.assignment.operations.includes('redact') && !context.assignment.operations.includes('admin')) throw new MemoryError('NOT_FOUND');
    const { db, scope } = await this.scoped(context, 'redact');
    await db.run(async () => required(await db.get('source_revisions', scope, ref.id, ref.revision)));
    const tombstone: Redaction = { reason, redactedBy: context.assignment.subject, redactedAt: new Date().toISOString() };
    await this.audit(context, 'redact', 'requested', ref);
    const redacted = await db.transaction(async () => {
      const source = required(await db.get<SourceRevision>('source_revisions', scope, ref.id, ref.revision));
      if (source.tombstone) return source;
      const { payload, attachment, ...metadata } = source;
      const replacement = parse(sourceRevisionSchema, { ...metadata, tombstone });
      await db.put('source_revisions', scope, ref.id, ref.revision, replacement, true);
      for (const claim of await db.list<StoredClaim>('claims', scope)) {
        if (isRedacted(claim) || claim.evidence.id !== ref.id || claim.evidence.revision !== ref.revision) continue;
        await db.put('claims', scope, claim.id, claim.revision, {
          id: claim.id, revision: claim.revision, scope: claim.scope,
          hash: sha256(JSON.stringify(claim)), ...tombstone,
        } satisfies ClaimTombstone, true);
      }
      const event = parse(eventSchema, eventInput ?? { id: randomUUID(), scope: context.scope, type: 'source.redacted', version: 1, recordRef: ref });
      sameScope(event.scope, context.scope);
      if (event.recordRef.id !== ref.id || event.recordRef.revision !== ref.revision) invalid();
      await db.put('outbox_events', scope, event.id, 1, event);
      return replacement;
    });
    await db.run(() => db.sql('PRAGMA wal_checkpoint(TRUNCATE)'));
    await this.audit(context, 'redact', 'completed', ref);
    return redacted;
  }

  private async audit(context: OperationContext, operation: string, result: string, targetRef?: RecordRef): Promise<void> {
    const entry = parse(auditEventSchema, { id: randomUUID(), time: new Date().toISOString(), actor: context.assignment.subject,
      assignmentId: context.assignment.id, operation, result, ...(targetRef ? { targetRef } : {}) });
    const db = await this.open('audit', true);
    await db.transaction(() => db.put('audit_events', scopeKey(auditScope(context.scope.companyId)), entry.id, 1, entry));
  }

  async listAudit(context: OperationContext): Promise<AuditEvent[]> {
    this.requireAdmin(context);
    const db = await this.open('audit');
    return db.run(() => db.list<AuditEvent>('audit_events', scopeKey(auditScope(context.scope.companyId))));
  }

  private requireAdmin(context: OperationContext): void {
    if (context.scope.level !== 'company' || companyId(context.scope.companyId) !== companyId(context.assignment.companyId)
      || !context.assignment.operations.includes('admin')) throw new MemoryError('NOT_FOUND');
  }

  async backup(context: OperationContext, destination: string): Promise<BackupManifest> {
    this.requireAdmin(context);
    const id = companyId(context.scope.companyId);
    const db = await this.open(id);
    const path = resolve(destination);
    if (existsSync(path)) conflict();
    await db.run(() => db.sql('VACUUM INTO ?', [path]));
    const digest = await this.verifySnapshot(id, path);
    return { companyId: id, schemaVersion: 1, digest };
  }

  private async verifySnapshot(id: string, path: string): Promise<string> {
    if (!existsSync(path)) throw new MemoryError('NOT_FOUND');
    const key = this.keys.get(id);
    let db: Database | undefined;
    try {
      db = await Database.open(path, key, false, false);
      return await db.run(() => db!.digest());
    } finally { key.fill(0); await db?.close(); }
  }

  /** Restore into a new path; replacing a live database requires an offline administrative cutover. */
  async restore(context: OperationContext, backupPath: string, manifest: BackupManifest, destination = this.keys.database(companyId(context.scope.companyId))): Promise<void> {
    this.requireAdmin(context);
    const id = companyId(context.scope.companyId);
    if (manifest.companyId !== id || manifest.schemaVersion !== 1) invalid();
    if (await this.verifySnapshot(id, resolve(backupPath)) !== manifest.digest) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Backup integrity mismatch');
    if (existsSync(destination)) conflict();
    try { copyFileSync(backupPath, destination, constants.COPYFILE_EXCL); }
    catch { throw new MemoryError('PROVIDER_UNAVAILABLE', 'Restore copy failed'); }
    if (await this.verifySnapshot(id, resolve(destination)) !== manifest.digest) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Restored database integrity mismatch');
  }

  async purgeCompany(context: OperationContext, confirmation: string): Promise<void> {
    this.requireAdmin(context);
    const id = companyId(context.scope.companyId);
    if (confirmation !== id) invalid();
    if (!this.keys.has(id)) throw new MemoryError('NOT_FOUND');
    await this.audit(context, 'purge', 'requested');
    this.keys.purge(id);
    await this.closeCompany(id);
    await this.audit(context, 'purge', 'completed');
  }

  async closeCompany(id: string): Promise<void> {
    const name = companyId(id);
    const pending = this.stores.get(name);
    if (pending) { await (await pending).close(); this.stores.delete(name); }
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.stores.values()].map(async pending => (await pending).close()));
    this.stores.clear();
    this.keys.close();
  }
}

