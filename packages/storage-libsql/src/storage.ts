import { randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import {
  activeClaimSchema, captureInputSchema, claimVerdictSchema, redactedClaimSchema, auditEventSchema, recordRefSchema, decisionSchema, eventSchema, idSchema, MemoryError,
  reviewSchema, scopeSchema, sourceRevisionSchema, workLogEntrySchema, normalizeCondition,
  compareTimestamps, isValidTimestamp, validPeriodSchema, claimCellKey, claimMeasurementKey, compareClaimRecency, compareClaimTrust,
} from '@nmm/contracts';
import type {
  AsOf, AuditEvent, CaptureInput, Claim, ClaimQuery, ClaimVerdict, Condition, Decision, Event, EvidenceRef, OperationContext, RecordRef,
  Review, ReviewEntry, ReviewFilter, Scope, SourceRevision, StorageProvider, ValidPeriod, WorkLogEntry,
  DurableOutboxConsumer, OutboxClaim, OutboxLease, StuckOutboxEvent,
} from '@nmm/contracts';
import { Database, canonical, releaseNativeHandles, sha256, schemaVersion } from './database.js';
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
  return compareTimestamps(a.start, b.end) < 0 && compareTimestamps(b.start, a.end) < 0;
}
function validateAsOf(query: AsOf): void {
  if (query.recordedAt !== undefined && !isValidTimestamp(query.recordedAt)) invalid();
  if (query.validPeriod !== undefined) parse(validPeriodSchema, query.validPeriod);
}
function auditScope(id: string): Scope { return { level: 'company', companyId: companyId(id) }; }
function assignmentAuthor(assignment: OperationContext['assignment']): SourceRevision['author'] {
  // Roles are signed but open-ended. Only explicit human roles confer person authorship.
  const kind = ['human', 'person'].includes(assignment.role) ? 'person' : 'agent';
  return { kind, subject: assignment.subject, assignmentId: parse(idSchema, assignment.id) };
}
function refKey(ref: RecordRef): string { return canonical([ref.id, ref.revision]); }
function conditionIdentity(condition: Condition | undefined): string {
  return canonical(condition ? normalizeCondition(condition) : null);
}

interface Head { revision: number }
interface CaptureReceipt { fingerprint: string; sourceHash: string; resultHash: string; ref: RecordRef }
interface StoredReview { decisionId: string; conditionKey: string; review: Review; supersededReason?: 'redacted' }
interface RedactionLineage { table: string; id: string; revision: number }
interface PendingErasure { refs: RecordRef[] }
/** `attempts` counts claims. `lastError` is a short code, never message text. */
type Checkpoint = { consumer: string; eventId: string; attempts?: number; lastError?: string } & (
  | { state: 'processed' }
  | { state: 'claimed'; ownerId: string; token: string; expiresAt: number }
  | { state: 'waiting'; expiresAt: number }
);
interface StoredEntry { reviewId: string; decisionId: string; conditionKey: string; entry: ReviewEntry; supersession?: true }
export type ConsumerCapability = DurableOutboxConsumer;
export interface StorageOptions {
  /** Company policy supplied by the trusted composition root. */
  systemOfRecordKinds?: (companyId: string) => readonly string[];
  ingestionRoles?: (companyId: string) => readonly string[];
  /** Identity is injected by the trusted host at composition time. */
  systemCaptureCapability?: object;
  restoreVerificationTimeoutMs?: number;
  /** Trusted composition hook; notification failure never changes a committed write. */
  onOutboxCommit?: (scope: Scope) => void;
}
export interface RedactionResult { record: SourceRevision | ClaimTombstone; physicalErasureStatus: PhysicalErasureStatus }
export type PhysicalErasureStatus = 'completed' | 'pending physical erasure';
export type { ClaimQuery } from '@nmm/contracts';
export interface BackupManifest { companyId: string; schemaVersion: 1 | typeof schemaVersion; digest: string }
export interface Redaction { reason: string; redactedBy: string; redactedAt: string }
type ActiveClaim = Extract<Claim, { type: string }>;
type ClaimTombstone = Exclude<Claim, ActiveClaim>;
type StoredClaim = Claim;
const isRedacted = (claim: StoredClaim): claim is ClaimTombstone => !('type' in claim);

export class LibsqlStorage implements StorageProvider {
  private readonly keys: KeyStore;
  private readonly stores = new Map<string, Promise<Database>>();
  private closed = false;
  readonly #systemCaptureCapability: object | undefined;
  private readonly options: Omit<StorageOptions, 'systemCaptureCapability'>;

  constructor(directory: string, options: StorageOptions = {}) {
    this.keys = new KeyStore(directory);
    const { systemCaptureCapability, ...rest } = options;
    this.#systemCaptureCapability = systemCaptureCapability;
    this.options = rest;
  }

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
    const granted = context.assignment.operations.includes(operation);
    const scopes = operation === 'read' ? [project, ...(context.assignment.readScopes ?? [])] : [project];
    if (!granted || !scopes.some(grant => scopeKey(grant) === scopeKey(selected))) throw new MemoryError('NOT_FOUND');
    return { db: await this.open(selected.companyId), scope: scopeKey(selected) };
  }

  private validateSource(context: OperationContext, input: SourceRevision, inputEvent: Event, inputs: readonly ActiveClaim[], type: string, attestation?: object) {
    const source = parse(sourceRevisionSchema, input);
    const event = parse(eventSchema, inputEvent);
    sameScope(context.scope, source.scope);
    sameScope(context.scope, event.scope);
    const author = assignmentAuthor(context.assignment);
    if (attestation !== undefined && attestation !== this.#systemCaptureCapability) invalid();
    const systemAllowed = attestation !== undefined && attestation === this.#systemCaptureCapability &&
      context.assignment.operations.includes('capture') &&
      this.options.systemOfRecordKinds?.(context.scope.companyId).includes(source.sourceKind) &&
      this.options.ingestionRoles?.(context.scope.companyId).includes(context.assignment.role) &&
      source.sourceKind !== 'agent-note' && source.payload !== null && typeof source.payload === 'object' &&
      !Array.isArray(source.payload) && source.payload.format === 'campaign-report';
    if (canonical(source.author) !== canonical(author)) invalid();
    if (event.type !== type || event.version !== 1 || source.tombstone || event.recordRef.id !== source.id || event.recordRef.revision !== source.revision) invalid();
    if (source.payload !== undefined && sha256(JSON.stringify(source.payload)) !== source.hash) invalid();
    if (source.attachment && source.attachment.hash !== source.hash) invalid();
    if (!Array.isArray(inputs)) invalid();
    const claims = inputs.map(inputClaim => {
      const claim = parse(activeClaimSchema, inputClaim);
      sameScope(context.scope, claim.scope);
      const systemAuthor = { ...author, kind: 'system' as const };
      if (claim.author.kind === 'system') {
        if (!systemAllowed || canonical(claim.author) !== canonical(systemAuthor) ||
          claim.type !== 'outcome' || claim.trustStatus !== 'confirmed') invalid();
      } else {
        if (canonical(claim.author) !== canonical(author)) invalid();
        if (author.kind === 'agent' && claim.trustStatus !== 'proposed') invalid();
      }
      if (claim.evidence.id !== source.id || claim.evidence.revision !== source.revision) invalid();
      return { ...claim, author: claim.author.kind === 'system' ? systemAuthor : author };
    });
    return { source: { ...source, author }, event, claims };
  }

  private captureKey(context: OperationContext, requestKey: string): string {
    return sha256(canonical([context.assignment.subject, requestKey]));
  }

  private captureFingerprint(request: Pick<CaptureInput, 'sourceKind' | 'previous'> & { payload?: SourceRevision['payload']; attachment?: SourceRevision['attachment'] }): string {
    return sha256(canonical({
      sourceKind: request.sourceKind, payload: request.payload, previous: request.previous, attachment: request.attachment,
    }));
  }

  private writeFingerprint(source: SourceRevision, requestKey: string | undefined, originalRequest?: CaptureInput): string {
    if (originalRequest !== undefined) {
      const request = parse(captureInputSchema, originalRequest);
      if (request.requestKey !== requestKey || canonical(request.previous ?? null) !== canonical(source.predecessor ?? null)) invalid();
      return this.captureFingerprint(request);
    }
    return this.captureFingerprint({ sourceKind: source.sourceKind, payload: source.payload,
      attachment: source.attachment, previous: source.predecessor });
  }

  private sourceFingerprint(source: SourceRevision): string {
    // Generated IDs, timestamps and assignment IDs can differ across honest retries.
    return this.captureFingerprint({ sourceKind: source.sourceKind, payload: source.payload,
      attachment: source.attachment, previous: source.predecessor });
  }

  private captureReceipt(fingerprint: string, source: SourceRevision, claims: readonly ActiveClaim[]): CaptureReceipt {
    return { fingerprint, sourceHash: this.sourceFingerprint(source),
      resultHash: sha256(canonical({ source, claims })), ref: { id: source.id, revision: source.revision } };
  }

  private checkReceipt(receipt: CaptureReceipt, fingerprint: string, source: SourceRevision): void {
    // Extraction and trust policy can change: the receipt identifies the original stored claims.
    // Compare only the deterministic sanitized source on replay, together with the original request.
    if (receipt.fingerprint !== fingerprint || receipt.sourceHash !== this.sourceFingerprint(source)) conflict();
  }

  async findCaptureReceipt(context: OperationContext, input: CaptureInput, inputSource: SourceRevision): Promise<RecordRef | undefined> {
    const request = parse(captureInputSchema, input);
    // A correction is authorized by `correct` alone; a first capture by `capture` alone.
    const { db, scope } = await this.scoped(context, request.previous ? 'correct' : 'capture');
    const key = this.captureKey(context, request.requestKey);
    const source = parse(sourceRevisionSchema, inputSource);
    sameScope(context.scope, source.scope);
    if (source.tombstone || canonical(source.predecessor ?? null) !== canonical(request.previous ?? null)) invalid();
    const fingerprint = this.captureFingerprint(request);
    return db.run(async () => {
      const receipt = await db.get<CaptureReceipt>('capture_idempotency', scope, key, 1);
      if (receipt) this.checkReceipt(receipt, fingerprint, source);
      return receipt?.ref;
    });
  }

  async capture(context: OperationContext, input: SourceRevision, inputEvent: Event, requestKey: string, inputs: readonly ActiveClaim[], attestation?: object, originalRequest?: CaptureInput): Promise<SourceRevision> {
    const { db, scope } = await this.scoped(context, 'capture');
    const { source, event, claims } = this.validateSource(context, input, inputEvent, inputs, 'source.captured', attestation);
    if (!requestKey || source.revision !== 1 || source.predecessor) invalid();
    const key = this.captureKey(context, requestKey);
    const fingerprint = this.writeFingerprint(source, requestKey, originalRequest);
    const saved = await db.transaction(async () => {
      const receipt = await db.get<CaptureReceipt>('capture_idempotency', scope, key, 1);
      if (receipt) {
        this.checkReceipt(receipt, fingerprint, source);
        return required(await db.get<SourceRevision>('source_revisions', scope, receipt.ref.id, receipt.ref.revision));
      }
      await db.put('source_heads', scope, source.id, 1, { revision: 1 });
      await db.put('source_revisions', scope, source.id, 1, source);
      await this.assignRevisionSequence(db, scope, 'source', source);
      for (const claim of claims) await db.put('claims', scope, claim.id, claim.revision, claim);
      await db.put('outbox_events', scope, event.id, 1, event);
      await db.put('capture_idempotency', scope, key, 1, this.captureReceipt(fingerprint, source, claims));
      return source;
    });
    this.notifyOutbox(event.scope);
    return saved;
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
    if (asOf) validateAsOf(asOf);
    if (asOf?.recordedAt !== undefined && compareTimestamps(source.recordedAt, asOf.recordedAt) > 0) throw new MemoryError('NOT_FOUND');
    if (asOf?.validPeriod || asOf?.recordedAt !== undefined) {
      const refersToEvidence = (claim: ActiveClaim) => claim.evidence.id === source.id &&
        claim.evidence.revision === source.revision && claim.evidence.locator === evidenceRef.locator;
      const claims = await this.queryClaims(context, { ...asOf, history: true });
      const requiresClaim = asOf.validPeriod || (await this.queryClaims(context, { history: true })).some(refersToEvidence);
      if (requiresClaim && !claims.some(refersToEvidence)) throw new MemoryError('NOT_FOUND');
    }
    return source;
  }

  async correct(context: OperationContext, expectedRevision: number, input: SourceRevision, inputEvent: Event, inputs: readonly ActiveClaim[], requestKey?: string, attestation?: object, originalRequest?: CaptureInput): Promise<SourceRevision> {
    const { db, scope } = await this.scoped(context, 'correct');
    if (attestation !== undefined && !context.assignment.operations.includes('capture')) throw new MemoryError('NOT_FOUND');
    const { source, event, claims } = this.validateSource(context, input, inputEvent, inputs, 'source.corrected', attestation);
    if (source.revision !== expectedRevision + 1 || source.predecessor?.id !== source.id || source.predecessor.revision !== expectedRevision) invalid();
    if (requestKey !== undefined && !requestKey) invalid();
    const key = requestKey === undefined ? undefined : this.captureKey(context, requestKey);
    const fingerprint = this.writeFingerprint(source, requestKey, originalRequest);
    const saved = await db.transaction(async () => {
      if (key !== undefined) {
        const receipt = await db.get<CaptureReceipt>('capture_idempotency', scope, key, 1);
        if (receipt) {
          this.checkReceipt(receipt, fingerprint, source);
          return required(await db.get<SourceRevision>('source_revisions', scope, receipt.ref.id, receipt.ref.revision));
        }
      }
      const head = required(await db.get<Head>('source_heads', scope, source.id, 1));
      required(await db.get<SourceRevision>('source_revisions', scope, source.id, expectedRevision));
      if (head.revision !== expectedRevision) conflict();
      await db.put('source_revisions', scope, source.id, source.revision, source);
      await this.assignRevisionSequence(db, scope, 'source', source);
      const prior = key === undefined ? [] : (await db.list<StoredClaim>('claims', scope))
        .filter((claim): claim is ActiveClaim => !isRedacted(claim) &&
          claim.evidence.id === source.id && claim.evidence.revision === expectedRevision)
        .sort((a, b) => b.revision - a.revision);
      const persistedClaims: ActiveClaim[] = [];
      for (const claim of claims) {
        const previous = prior.find(candidate => candidate.evidence.locator === claim.evidence.locator &&
          candidate.type === claim.type && candidate.metric === claim.metric && candidate.subject === claim.subject &&
          canonical(candidate.validPeriod) === canonical(claim.validPeriod));
        const next = previous ? { ...claim, id: previous.id, revision: previous.revision + 1,
          supersedes: { id: previous.id, revision: previous.revision } } : claim;
        await db.put('claims', scope, next.id, next.revision, next);
        persistedClaims.push(next);
      }
      await db.put('source_heads', scope, source.id, 1, { revision: source.revision }, true);
      await db.put('outbox_events', scope, event.id, 1, event);
      if (key !== undefined) await db.put('capture_idempotency', scope, key, 1,
        this.captureReceipt(fingerprint, source, persistedClaims));
      return source;
    });
    this.notifyOutbox(event.scope);
    return saved;
  }

  private notifyOutbox(scope: Scope): void {
    try { this.options.onOutboxCommit?.(structuredClone(scope)); }
    catch { /* Durable polling recovers missed notifications. */ }
  }

  // One company database and BEGIN IMMEDIATE serialize allocation across scopes and writers.
  private async assignRevisionSequence(db: Database, scope: string, kind: 'source' | 'decision' | 'claim', ref: RecordRef): Promise<void> {
    const [row] = await db.sql('SELECT * FROM revision_order ORDER BY rev DESC LIMIT 1');
    const sequence = row ? db.decode<{ sequence: number }>('revision_order', row).sequence + 1 : 1;
    await db.put('revision_order', scope, kind + ':' + ref.id + ':' + ref.revision, sequence, { sequence });
  }

  async readRevisionSequence(context: OperationContext, kind: 'source' | 'decision' | 'claim', input: RecordRef): Promise<number> {
    const { db, scope } = await this.scoped(context);
    const ref = parse(recordRefSchema, input);
    if (kind !== 'source' && kind !== 'decision' && kind !== 'claim') invalid();
    return db.run(async () => {
      const rows = await db.list<{ sequence: number }>('revision_order', scope, kind + ':' + ref.id + ':' + ref.revision);
      return required(rows[0]).sequence;
    });
  }

  async listSources(context: OperationContext): Promise<SourceRevision[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(() => db.list<SourceRevision>('source_revisions', scope));
  }

  /** Current claims by default; history includes all non-redacted revisions matching the filters. */
  async queryClaims(context: OperationContext, query: ClaimQuery = {}): Promise<ActiveClaim[]> {
    const { db, scope } = await this.scoped(context);
    validateAsOf(query);
    return db.run(async () => {
      const current = new Map<string, number>();
      const knownSources = await db.list<SourceRevision>('source_revisions', scope);
      const knownRefs = new Set<string>();
      for (const source of knownSources) {
        if (query.recordedAt !== undefined && compareTimestamps(source.recordedAt, query.recordedAt) > 0) continue;
        current.set(source.id, Math.max(current.get(source.id) ?? 0, source.revision));
        if (!source.tombstone) knownRefs.add(refKey(source));
      }
      const known = (await db.list<StoredClaim>('claims', scope))
        .filter((claim): claim is ActiveClaim => !isRedacted(claim))
        .filter(claim => knownRefs.has(refKey(claim.evidence)) &&
          // A confirmation is known only from when it was made, though the observation keeps its original time.
          (query.recordedAt === undefined || compareTimestamps(claim.confirmedAt ?? claim.recordedAt, query.recordedAt) <= 0));
      const superseded = new Set(known.flatMap(claim => claim.supersedes ? [refKey(claim.supersedes)] : []));
      const active = known.filter(claim => current.get(claim.evidence.id) === claim.evidence.revision &&
        claim.trustStatus !== 'rejected' && !superseded.has(refKey(claim)));
      const cells = new Map<string, Map<string, ActiveClaim>>();
      for (const claim of active) {
        const key = claimCellKey(claim);
        const sources = cells.get(key) ?? new Map<string, ActiveClaim>();
        const previous = sources.get(claim.evidence.id);
        if (!previous || (compareClaimTrust(claim, previous) || compareClaimRecency(claim, previous)) < 0) sources.set(claim.evidence.id, claim);
        cells.set(key, sources);
      }
      const conflicts = new Set([...cells].filter(([, sources]) =>
        new Set([...sources.values()].map(claimMeasurementKey)).size > 1).map(([key]) => key));
      const activeRefs = new Set([...cells.values()].flatMap(sources => [...sources.values()].map(refKey)));
      return (query.history ? known : active.filter(claim => activeRefs.has(refKey(claim))))
        .filter(claim => (query.metric === undefined || query.metric === claim.metric)
          && (query.subject === undefined || query.subject === claim.subject)
          && (query.validPeriod === undefined || overlaps(claim.validPeriod, query.validPeriod)))
        .map(claim => ({ ...claim, conflicted: activeRefs.has(refKey(claim)) && conflicts.has(claimCellKey(claim)) }));
    });
  }

  /** Read all scoped revisions, including value-free tombstones, for lineage-aware evaluation. */
  async readClaimLineage(context: OperationContext): Promise<Claim[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(() => db.list<StoredClaim>('claims', scope));
  }

  async recordWork(context: OperationContext, input: WorkLogEntry, requestKey?: string): Promise<WorkLogEntry> {
    const entry = parse(workLogEntrySchema, input);
    sameScope(context.scope, entry.scope);
    if (entry.scope.level !== 'project' || entry.projectId !== entry.scope.projectId || entry.assignmentId !== context.assignment.id) invalid();
    const { db, scope } = await this.scoped(context, 'record_work');
    if (requestKey !== undefined && (typeof requestKey !== 'string' || requestKey.length === 0)) invalid();
    // Reuse the durable receipt table with a separate key domain. Record IDs stay
    // random, and only a digest of the request key is persisted.
    const key = requestKey === undefined ? undefined : sha256(canonical(['record_work', context.assignment.subject, requestKey]));
    const fingerprint = sha256(canonical({ done: entry.done, open: entry.open,
      nextSessionNotes: entry.nextSessionNotes, referencedRecords: entry.referencedRecords }));
    return db.transaction(async () => {
      if (key !== undefined) {
        const receipt = await db.get<{ fingerprint: string; ref: RecordRef }>('capture_idempotency', scope, key, 1);
        if (receipt) {
          if (receipt.fingerprint !== fingerprint) conflict();
          return required(await db.get<WorkLogEntry>('work_log', scope, receipt.ref.id, receipt.ref.revision));
        }
      }
      await db.put('work_log', scope, entry.id, 1, entry);
      if (key !== undefined) await db.put('capture_idempotency', scope, key, 1,
        { fingerprint, ref: { id: entry.id, revision: 1 } });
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
      await this.assignRevisionSequence(db, scope, 'decision', decision);
      if (decision.condition) await db.put('conditions', scope, decision.id, decision.revision, decision.condition);
      return decision;
    });
  }

  async listDecisions(context: OperationContext): Promise<Decision[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(() => db.list<Decision>('decisions', scope));
  }

  private conditionKey(review: Review): string { return sha256(conditionIdentity(review.condition)); }

  private async assertTriggerExists(db: Database, scope: string, ref: RecordRef): Promise<{ recordedAt: string }> {
    const claim = await db.get<StoredClaim>('claims', scope, ref.id, ref.revision);
    const source = await db.get<SourceRevision>('source_revisions', scope, ref.id, ref.revision);
    if ((!claim || isRedacted(claim)) && (!source || source.tombstone)) throw new MemoryError('NOT_FOUND');
    // A confirmed or rejected claim is a trigger from the moment a person decided, not from when it was proposed.
    return { recordedAt: claim && !isRedacted(claim) ? claim.confirmedAt ?? claim.recordedAt : (source as SourceRevision).recordedAt };
  }

  private async appendEntries(db: Database, scope: string, reviewId: string, decisionId: string, conditionKey: string, entries: readonly ReviewEntry[]): Promise<ReviewEntry[]> {
    for (const entry of entries) {
      const ref = entry.triggeringRevision;
      const key = reviewId + ':' + ref.id;
      if (!await db.get('review_entries', scope, key, ref.revision)) {
        // A reassign entry points at its own review, not at a claim or source.
        if (entry.reassignment ? ref.id !== reviewId : false) invalid();
        if (!entry.reassignment) await this.assertTriggerExists(db, scope, ref);
        await db.put('review_entries', scope, key, ref.revision, { reviewId, decisionId, conditionKey, entry });
      }
    }
    return (await db.list<StoredEntry>('review_entries', scope))
      .filter(row => row.reviewId === reviewId && !row.supersession).map(row => row.entry);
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
      const lineage = await db.list<RedactionLineage>('redaction_lineage', scope);
      if (lineage.some(row => row.table === 'decisions' && row.id === latest.id && row.revision === latest.revision)) {
        throw new MemoryError('NOT_FOUND');
      }
      if (conditionIdentity(latest.condition) !== conditionIdentity(review.condition)) invalid();
      const conditionKey = this.conditionKey(review);
      const matching = (await db.list<StoredReview>('reviews', scope)).filter(row =>
        row.decisionId === review.decisionId && row.conditionKey === conditionKey);
      const existing = matching.find(row => ['open', 'acknowledged'].includes(row.review.state));
      const allTriggerRows = (await db.list<StoredEntry>('review_entries', scope))
        .filter(row => row.decisionId === review.decisionId && row.conditionKey === conditionKey);
      const recorded = (entry: ReviewEntry) =>
        allTriggerRows.some(row => refKey(row.entry.triggeringRevision) === refKey(entry.triggeringRevision))
        || matching.some(row =>
          (row.review.supersededBy !== undefined && refKey(row.review.supersededBy) === refKey(entry.triggeringRevision))
          || row.review.entries.some(previous => refKey(previous.triggeringRevision) === refKey(entry.triggeringRevision)));
      const fresh = review.entries.filter(entry => !recorded(entry));
      if (!existing && review.entries.length && !fresh.length) {
        return matching.find(row =>
          (row.review.supersededBy !== undefined && review.entries.some(candidate =>
            refKey(candidate.triggeringRevision) === refKey(row.review.supersededBy!)))
          || row.review.entries.some(entry =>
            review.entries.some(candidate => refKey(candidate.triggeringRevision) === refKey(entry.triggeringRevision))))!.review;
      }
      const target = existing?.review ?? review;
      const entries = await this.appendEntries(db, scope, target.id, target.decisionId, conditionKey, fresh);
      const updated = { ...target, entries };
      await db.put('reviews', scope, target.id, 1, { decisionId: target.decisionId, conditionKey, review: updated }, !!existing);
      return updated;
    });
  }

  async listReviews(context: OperationContext, filter: ReviewFilter = {}): Promise<Review[]> {
    const { db, scope } = await this.scoped(context, 'review');
    return db.run(async () => (await db.list<StoredReview>('reviews', scope)).map(row => row.review)
      .filter(review => (filter.state === undefined || review.state === filter.state)
        && (filter.owner === undefined || review.owner === filter.owner)
        && (filter.escalationLevel === undefined || review.escalationLevel === filter.escalationLevel)));
  }

  async readHandoffReviews(context: OperationContext): Promise<Review[]> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => (await db.list<StoredReview>('reviews', scope)).map(row => row.review)
      .filter(review => review.state === 'open' || review.state === 'acknowledged' || review.state === 'superseded'));
  }

  /** Return the authoritative replay history (entries and supersession triggers) for a decision and condition. */
  async readReplayHistory(context: OperationContext, decisionId: string, condition?: Condition): Promise<RecordRef[]> {
    const { db, scope } = await this.scoped(context);
    const normalizedDecisionId = parse(idSchema, decisionId);
    const key = sha256(conditionIdentity(condition));
    return db.run(async () => {
      const seen = new Map<string, RecordRef>();
      const add = (ref: RecordRef) => { seen.set(refKey(ref), ref); };
      for (const row of await db.list<StoredEntry>('review_entries', scope)) {
        if (row.decisionId === normalizedDecisionId && row.conditionKey === key && !row.entry.reassignment) {
          add(row.entry.triggeringRevision);
        }
      }
      for (const row of await db.list<StoredReview>('reviews', scope)) {
        if (row.decisionId !== normalizedDecisionId || row.conditionKey !== key) continue;
        for (const entry of row.review.entries) if (!entry.reassignment) add(entry.triggeringRevision);
        if (row.review.supersededBy) add(row.review.supersededBy);
      }
      return [...seen.values()];
    });
  }

  async readDecisionForReview(context: OperationContext, reviewId: string): Promise<Decision> {
    const { db, scope } = await this.scoped(context, 'review');
    return db.run(async () => {
      const review = required(await db.get<StoredReview>('reviews', scope, parse(idSchema, reviewId), 1));
      if (review.review.owner !== context.assignment.subject) throw new MemoryError('NOT_FOUND');
      return required((await db.list<Decision>('decisions', scope, review.decisionId)).sort((a, b) => b.revision - a.revision)[0]);
    });
  }

  async updateReview(context: OperationContext, input: Review, expectedState: Review['state']): Promise<Review> {
    return this.persistReview(context, input, expectedState);
  }

  async resolveReview(context: OperationContext, input: Review, expectedState: Review['state'], nextDecision: Decision): Promise<Review> {
    return this.persistReview(context, input, expectedState, parse(decisionSchema, nextDecision));
  }

  async confirmClaim(context: OperationContext, claimId: string, verdict: ClaimVerdict, recordedAt: string): Promise<ActiveClaim> {
    const { db, scope } = await this.scoped(context, 'review');
    // Only a person confirms or rejects. Agents and system roles get the same answer as a missing claim, before any input is parsed.
    const reviewer = assignmentAuthor(context.assignment);
    if (reviewer.kind !== 'person') throw new MemoryError('NOT_FOUND');
    const normalizedId = parse(idSchema, claimId);
    const parsedVerdict = parse(claimVerdictSchema, verdict);
    if (!isValidTimestamp(recordedAt)) invalid();
    const trustStatus = parsedVerdict === 'confirm' ? 'confirmed' : 'rejected';
    let written: Event | undefined;
    const confirmed = await db.transaction(async () => {
      const revisions = await db.list<StoredClaim>('claims', scope, normalizedId);
      if (!revisions.length) throw new MemoryError('NOT_FOUND');
      const allClaims = await db.list<StoredClaim>('claims', scope);
      const redactedIds = new Set<string>();
      const neighbors = new Map<string, Set<string>>();
      const connect = (from: string, to: string) => {
        let linked = neighbors.get(from);
        if (!linked) { linked = new Set(); neighbors.set(from, linked); }
        linked.add(to);
      };
      for (const claim of allClaims) {
        if (isRedacted(claim)) redactedIds.add(claim.id);
        if (claim.supersedes) {
          connect(claim.id, claim.supersedes.id);
          connect(claim.supersedes.id, claim.id);
        }
      }
      const queue = [...redactedIds];
      for (let i = 0; i < queue.length; i++) {
        for (const linked of neighbors.get(queue[i]!) ?? []) {
          if (redactedIds.has(linked)) continue;
          redactedIds.add(linked);
          queue.push(linked);
        }
      }
      if (redactedIds.has(normalizedId)) throw new MemoryError('NOT_FOUND');
      const active = revisions.filter((claim): claim is ActiveClaim => !isRedacted(claim));
      if (!active.length) throw new MemoryError('NOT_FOUND');
      const latest = active.reduce((a, b) => (a.revision > b.revision ? a : b));
      const source = await db.get<SourceRevision>('source_revisions', scope, latest.evidence.id, latest.evidence.revision);
      if (!source || source.tombstone) throw new MemoryError('NOT_FOUND');
      // The claim's own author (not the author of a later confirmation) cannot review it.
      if (active.some(claim => claim.confirmedAt === undefined && (claim.author.assignmentId === context.assignment.id
        || claim.author.subject === context.assignment.subject))) {
        throw new MemoryError('NOT_FOUND');
      }
      if (latest.trustStatus !== 'proposed') {
        // A retry of the same verdict by the person who gave it returns the revision already written.
        // Another person repeating it, or any other verdict, is a conflict and triggers nothing.
        if (latest.trustStatus === trustStatus && latest.confirmedAt !== undefined
          && (latest.author.subject === context.assignment.subject || latest.author.assignmentId === context.assignment.id)) return latest;
        conflict();
      }
      if (compareTimestamps(recordedAt, latest.confirmedAt ?? latest.recordedAt) < 0) invalid();
      // Confirming does not change when memory learned the fact: recordedAt and validPeriod carry over.
      const next = parse(activeClaimSchema, {
        ...latest,
        revision: latest.revision + 1,
        confirmedAt: recordedAt,
        author: reviewer,
        trustStatus,
        supersedes: { id: latest.id, revision: latest.revision },
      });
      const event = parse(eventSchema, {
        id: randomUUID(),
        scope: context.scope,
        type: parsedVerdict === 'confirm' ? 'claim.confirmed' : 'claim.rejected',
        version: 1,
        recordRef: { id: next.id, revision: next.revision },
      });
      await db.put('claims', scope, next.id, next.revision, next);
      await this.assignRevisionSequence(db, scope, 'claim', next);
      await db.put('outbox_events', scope, event.id, 1, event);
      written = event;
      return next;
    });
    if (written) this.notifyOutbox(written.scope);
    return confirmed;
  }

  private async persistReview(context: OperationContext, input: Review, expectedState: Review['state'], nextDecision?: Decision): Promise<Review> {
    const review = parse(reviewSchema, input);
    if ((review.state === 'resolved') !== (nextDecision !== undefined)) invalid();
    sameScope(context.scope, review.scope);
    const { db, scope } = await this.scoped(context, 'review');
    let written: Event | undefined;
    const persisted = await db.transaction(async () => {
      const existing = required(await db.get<StoredReview>('reviews', scope, review.id, 1));
      // Only the owner acknowledges. The reconcile path updates reviews as a non-owner, but never moves one to acknowledged.
      // Checked before the state, so a non-owner learns nothing about the review's current state.
      if (review.state === 'acknowledged' && expectedState !== 'acknowledged' && existing.review.owner !== context.assignment.subject) {
        throw new MemoryError('NOT_FOUND');
      }
      if (existing.review.state !== expectedState) conflict();
      if (existing.decisionId !== review.decisionId || conditionIdentity(existing.review.condition) !== conditionIdentity(review.condition)) invalid();
      if (['resolved','superseded'].includes(expectedState)) conflict();
      // Only a reassignment may reset an acknowledged review, and only the current owner may reassign.
      const reassigned = review.owner !== existing.review.owner;
      if (reassigned) {
        if (existing.review.owner !== context.assignment.subject) throw new MemoryError('NOT_FOUND');
        const previous = new Set(existing.review.entries.map(entry => refKey(entry.triggeringRevision)));
        const added = review.entries.filter(entry => !previous.has(refKey(entry.triggeringRevision)));
        const [entry, ...extra] = added;
        if (review.state !== 'open' || !entry || extra.length || entry.reassignment?.from !== existing.review.owner
          || entry.reassignment.to !== review.owner || entry.reassignment.by !== context.assignment.subject) invalid();
      } else if (expectedState === 'acknowledged' && review.state === 'open') conflict();
      const entries = await this.appendEntries(db, scope, review.id, existing.decisionId, existing.conditionKey, review.entries);
      let supersededAt: string | undefined;
      if (review.state === 'superseded' && review.supersededBy) {
        const ref = review.supersededBy;
        const { recordedAt } = await this.assertTriggerExists(db, scope, ref);
        supersededAt = recordedAt;
        const key = review.id + ':superseded:' + ref.id;
        if (!await db.get('review_entries', scope, key, ref.revision)) {
          const entry: ReviewEntry = {
            triggeringRevision: ref,
            reason: review.supersededReason ?? 'Premise returned within condition',
            recordedAt,
          };
          await db.put('review_entries', scope, key, ref.revision, {
            reviewId: review.id, decisionId: existing.decisionId, conditionKey: existing.conditionKey, entry, supersession: true,
          });
        }
      }
      const updated = { ...review, entries, ...(supersededAt !== undefined ? { supersededAt } : {}) };
      await db.put('reviews', scope, review.id, 1, { ...existing, review: updated }, true);
      if (reassigned) {
        const ref = review.entries.filter(entry => entry.reassignment).at(-1)!.triggeringRevision;
        const event = parse(eventSchema, { id: randomUUID(), scope: context.scope, type: 'review.reassigned', version: 1, recordRef: ref });
        await db.put('outbox_events', scope, event.id, 1, event);
        written = event;
      }
      if (nextDecision) {
        sameScope(context.scope, nextDecision.scope);
        const revisions = await db.list<Decision>('decisions', scope, updated.decisionId);
        const decision = required(revisions.sort((a, b) => b.revision - a.revision)[0]);
        if (nextDecision.revision !== decision.revision + 1) conflict();
        const expected = { ...decision, revision: nextDecision.revision, recordedAt: nextDecision.recordedAt, status: nextDecision.status };
        if (canonical(expected) !== canonical(nextDecision) || compareTimestamps(nextDecision.recordedAt, decision.recordedAt) < 0) invalid();
        await db.put('decisions', scope, nextDecision.id, nextDecision.revision, nextDecision);
        await this.assignRevisionSequence(db, scope, 'decision', nextDecision);
        if (nextDecision.condition) await db.put('conditions', scope, nextDecision.id, nextDecision.revision, nextDecision.condition);
      }
      return updated;
    });
    if (written) this.notifyOutbox(written.scope);
    return persisted;
  }

  async readOutbox(context: OperationContext, consumer: string, limit = 100): Promise<Event[]> {
    if (!consumer || !Number.isSafeInteger(limit) || limit < 1) invalid();
    const { db, scope } = await this.scoped(context);
    return db.run(async () => {
      const processed = new Set((await db.list<Checkpoint>('consumer_checkpoints', scope)).filter(row => row.consumer === consumer && row.state === 'processed').map(row => row.eventId));
      return (await db.list<Event>('outbox_events', scope)).filter(event => !processed.has(event.id)).slice(0, limit);
    });
  }

  async hasProcessed(context: OperationContext, consumer: string, eventId: string): Promise<boolean> {
    const { db, scope } = await this.scoped(context);
    return db.run(async () => (await db.get<Checkpoint>('consumer_checkpoints', scope, sha256(canonical([consumer,parse(idSchema, eventId)])), 1))?.state === 'processed');
  }

  /** Called by the trusted host, never exposed through StorageProvider or assignment RPCs. */
  createConsumer(consumer: string, selected: Scope): ConsumerCapability {
    if (!consumer) invalid();
    const scope = scopeKey(selected);
    const company = parse(scopeSchema, selected).companyId;
    const ownerId = randomUUID();
    const checkpointKey = (eventId: string) => sha256(canonical([consumer, parse(idSchema, eventId)]));
    const validateTime = (value: number) => {
      if (!Number.isSafeInteger(value) || value < 0) invalid();
    };
    // Local libSQL processes share the host wall clock. Keep caller-provided
    // time for deterministic lease tests; SQL time uses the same OS clock.
    const claimCheckpoint = async (now: number, leaseMs: number): Promise<OutboxClaim> => {
      validateTime(now);
      validateTime(now + leaseMs);
      if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) invalid();
      const db = await this.open(company);
      const first = async () => {
        // `e.id||''` drops TEXT column affinity so SQLite can match the eventId expression
        // in processed_checkpoint; comparing to `e.id` directly uses only two index columns.
        const [row] = await db.sql(`SELECT e.* FROM outbox_events e WHERE e.scope=?
          AND NOT EXISTS (SELECT 1 FROM consumer_checkpoints c WHERE c.scope=e.scope
            AND json_extract(c.body,'$.consumer')=? AND json_extract(c.body,'$.eventId')=(e.id||'')
            AND json_extract(c.body,'$.state')='processed') ORDER BY e.rowid LIMIT 1`, [scope, consumer]);
        return row ? parse(eventSchema, db.decode<Event>('outbox_events', row)) : undefined;
      };
      if (!await db.run(first)) return { state: 'empty' };
      return db.transaction(async () => {
        const event = await first();
        if (!event) return { state: 'empty' };
        const key = checkpointKey(event.id);
        const previous = await db.get<Checkpoint>('consumer_checkpoints', scope, key, 1);
        if (previous && previous.state !== 'processed' && previous.expiresAt > now) {
          return { state: 'blocked', retryAt: previous.expiresAt };
        }
        const token = randomUUID();
        const expiresAt = now + leaseMs;
        const checkpoint: Checkpoint = { consumer, eventId: event.id, state: 'claimed', ownerId, token, expiresAt,
          attempts: (previous?.state === 'processed' ? 0 : previous?.attempts ?? 0) + 1,
          ...(previous?.state !== 'processed' && previous?.lastError ? { lastError: previous.lastError } : {}) };
        await db.put('consumer_checkpoints', scope, key, 1, checkpoint, previous !== undefined);
        return { state: 'claimed', lease: { event, token, expiresAt } };
      });
    };
    // Keep only a short upper-case code. Anything else could carry content.
    const safeCode = (code?: string) => code === undefined ? undefined
      : /^[A-Z][A-Z0-9_]{0,47}$/.test(code) ? code : 'UNKNOWN';
    const finish = async (lease: OutboxLease, now: number, retryAt?: number, errorCode?: string): Promise<boolean> => {
      validateTime(now);
      if (retryAt !== undefined) {
        validateTime(retryAt);
        if (retryAt < now) invalid();
      }
      if (scopeKey(lease.event.scope) !== scope) throw new MemoryError('NOT_FOUND');
      const eventId = parse(idSchema, lease.event.id);
      const key = checkpointKey(eventId);
      const db = await this.open(company);
      return db.transaction(async () => {
        const previous = await db.get<Checkpoint>('consumer_checkpoints', scope, key, 1);
        if (previous?.state !== 'claimed' || previous.ownerId !== ownerId ||
          previous.token !== lease.token) return false;
        const lastError = safeCode(errorCode) ?? previous.lastError;
        const next: Checkpoint = retryAt === undefined
          ? { consumer, eventId, state: 'processed' }
          : { consumer, eventId, state: 'waiting', expiresAt: retryAt, attempts: previous.attempts ?? 1,
            ...(lastError ? { lastError } : {}) };
        await db.put('consumer_checkpoints', scope, key, 1, next, true);
        return true;
      });
    };
    const renew = async (lease: OutboxLease, now: number, leaseMs: number): Promise<boolean> => {
      validateTime(now);
      validateTime(now + leaseMs);
      if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) invalid();
      if (scopeKey(lease.event.scope) !== scope) throw new MemoryError('NOT_FOUND');
      const key = checkpointKey(lease.event.id);
      const db = await this.open(company);
      return db.transaction(async () => {
        const previous = await db.get<Checkpoint>('consumer_checkpoints', scope, key, 1);
        if (previous?.state !== 'claimed' || previous.ownerId !== ownerId || previous.token !== lease.token) return false;
        await db.put('consumer_checkpoints', scope, key, 1,
          { ...previous, expiresAt: Math.max(previous.expiresAt, now + leaseMs) }, true);
        return true;
      });
    };
    const stuck = async (minAttempts: number): Promise<StuckOutboxEvent[]> => {
      if (!Number.isSafeInteger(minAttempts) || minAttempts < 1) invalid();
      const db = await this.open(company);
      return db.run(async () => {
        const rows = await db.sql(`SELECT * FROM consumer_checkpoints WHERE scope=?
          AND json_extract(body,'$.consumer')=? AND json_extract(body,'$.state')!='processed'
          AND json_extract(body,'$.attempts')>=? ORDER BY rowid`, [scope, consumer, minAttempts]);
        return rows.map(row => {
          const checkpoint = db.decode<Checkpoint>('consumer_checkpoints', row);
          if (checkpoint.state === 'processed') throw new MemoryError('PROVIDER_UNAVAILABLE');
          return { eventId: checkpoint.eventId, attempts: checkpoint.attempts ?? 0, state: checkpoint.state,
            retryAt: checkpoint.expiresAt, ...(checkpoint.lastError ? { lastError: checkpoint.lastError } : {}) };
        });
      });
    };
    return Object.freeze({
      claimCheckpoint,
      renew,
      stuck,
      markProcessed: (lease: OutboxLease, now: number) => finish(lease, now),
      release: (lease: OutboxLease, now: number, retryAt: number, errorCode?: string) => finish(lease, now, retryAt, errorCode),
    });
  }

  // Legacy assignment-based checkpoint mutations fail closed.
  async claimCheckpoint(_context: OperationContext, _consumer: string, _eventId: string): Promise<boolean> {
    throw new MemoryError('NOT_FOUND');
  }

  async markProcessed(_context: OperationContext, _consumer: string, _eventId: string): Promise<void> {
    throw new MemoryError('NOT_FOUND');
  }

  async redact(context: OperationContext, ref: RecordRef, reason: string, eventInput?: Event): Promise<RedactionResult> {
    if (!reason.trim()) invalid();
    ref = parse(recordRefSchema, ref);
    const { db, scope } = await this.scoped(context, 'redact');
    const tombstone: Redaction = { reason, redactedBy: context.assignment.subject, redactedAt: new Date().toISOString() };
    const matches = (candidate: RecordRef, target: RecordRef) => candidate.id === target.id && candidate.revision === target.revision;
    const claimTombstone = (claim: ActiveClaim) => parse(redactedClaimSchema, {
      id: claim.id, revision: claim.revision, scope: claim.scope, hash: sha256(JSON.stringify(claim)), ...tombstone,
      ...(claim.supersedes ? { supersedes: claim.supersedes } : {}),
    });
    await db.run(async () => {
      if (!await db.get('source_revisions', scope, ref.id, ref.revision)
        && !await db.get('claims', scope, ref.id, ref.revision)) throw new MemoryError('NOT_FOUND');
    });
    await this.audit(context, 'redact', 'requested', ref);
    const redacted = await db.transaction(async () => {
      const source = await db.get<SourceRevision>('source_revisions', scope, ref.id, ref.revision);
      const directClaim = source ? undefined : required(await db.get<StoredClaim>('claims', scope, ref.id, ref.revision));
      const event = parse(eventSchema, eventInput ?? { id: randomUUID(), scope: context.scope, type: source ? 'source.redacted' : 'claim.redacted', version: 1, recordRef: ref });
      sameScope(event.scope, context.scope);
      if (!matches(event.recordRef, ref) || event.type !== (source ? 'source.redacted' : 'claim.redacted') || event.version !== 1) invalid();
      if (source?.tombstone) return source;
      if (directClaim && isRedacted(directClaim)) return directClaim;
      let replacement: SourceRevision | ClaimTombstone;
      const affected = new Map<string, RecordRef>();
      const markAffected = (target: RecordRef) => affected.set(refKey(target), target);
      const depends = (candidate: RecordRef) => affected.has(refKey(candidate));
      markAffected(ref);
      const retainLineage = async (table: import('./database.js').Table, id: string, revision: number, before: unknown, after: unknown) => {
        const hash = sha256(JSON.stringify(before));
        const lineageId = sha256(canonical([table,id,revision,hash]));
        if (!await db.get('redaction_lineage', scope, lineageId, 1)) {
          await db.put('redaction_lineage', scope, lineageId, 1, { table, id, revision, hash, tombstoneRef: ref });
        }
        await db.put(table, scope, id, revision, after, true);
      };
      if (source) {
        const { payload, attachment, ...metadata } = source;
        replacement = parse(sourceRevisionSchema, { ...metadata, tombstone });
        await retainLineage('source_revisions', ref.id, ref.revision, source, replacement);
        for (const claim of await db.list<StoredClaim>('claims', scope)) {
          if (isRedacted(claim) || !matches(claim.evidence, ref)) continue;
          await retainLineage('claims', claim.id, claim.revision, claim, claimTombstone(claim));
          markAffected({ id: claim.id, revision: claim.revision });
        }
      } else {
        replacement = claimTombstone(directClaim as ActiveClaim);
        await retainLineage('claims', ref.id, ref.revision, directClaim, replacement);
      }
      const notice = '[redacted ' + ref.id + '@' + ref.revision + ']';

      const affectedDecisions = new Set<string>();
      for (const decision of await db.list<Decision>('decisions', scope)) {
        if (!decision.evidenceRefs.some(depends)) continue;
        affectedDecisions.add(decision.id);
        markAffected({ id: decision.id, revision: decision.revision });
        const { condition, ...rest } = decision;
        await retainLineage('decisions', decision.id, decision.revision, decision,
          { ...rest, owner: notice, status: notice, action: notice, alternatives: [notice] });
        if (condition) await retainLineage('conditions', decision.id, decision.revision, condition, { tombstoneRef: ref });
      }
      for (const row of await db.list<StoredReview>('reviews', scope)) {
        const review = row.review;
        if (!affectedDecisions.has(row.decisionId) && !review.entries.some(entry => depends(entry.triggeringRevision))
          && !(review.supersededBy && depends(review.supersededBy))) continue;
        markAffected({ id: review.id, revision: 1 });
        const { condition, ...rest } = review;
        const entries = review.entries.map(entry => ({ ...entry, reason: notice,
          ...(entry.reassignment ? { reassignment: { from: notice, to: notice, by: notice } } : {}) }));
        // Redaction strips the condition from every affected review, whether the decision or only the
        // triggering evidence was redacted. A review without its condition can't be acted on, so retire it.
        const supersede = ['open', 'acknowledged'].includes(review.state);
        const updated: StoredReview = {
          ...row, ...(supersede ? { supersededReason: 'redacted' as const } : {}),
          review: {
            ...rest,
            ...(review.supersededReason !== undefined ? { supersededReason: notice } : {}),
            owner: notice,
            entries,
            state: supersede ? 'superseded' : review.state,
          },
        };
        await retainLineage('reviews', review.id, 1, row, updated);

        for (const entry of entries) {
          const key = review.id + ':' + entry.triggeringRevision.id;
          const prior = required(await db.get<StoredEntry>('review_entries', scope, key, entry.triggeringRevision.revision));
          await retainLineage('review_entries', key, entry.triggeringRevision.revision, prior, { ...prior, entry });
        }
        if (review.supersededBy) {
          const supKey = review.id + ':superseded:' + review.supersededBy.id;
          const priorSup = await db.get<StoredEntry>('review_entries', scope, supKey, review.supersededBy.revision);
          if (priorSup) {
            await retainLineage('review_entries', supKey, review.supersededBy.revision, priorSup, {
              ...priorSup,
              entry: { ...priorSup.entry, reason: notice },
            });
          }
        }
      }
      // Work logs can reference other work logs, in either insertion order and even in cycles.
      const work = await db.list<WorkLogEntry>('work_log', scope);
      const visitedWork = new Set<string>();
      let changed: boolean;
      do {
        changed = false;
        for (const entry of work) {
          if (visitedWork.has(entry.id) || !entry.referencedRecords.some(depends)) continue;
          visitedWork.add(entry.id);
          markAffected({ id: entry.id, revision: 1 });
          await retainLineage('work_log', entry.id, 1, entry, { ...entry, done: [notice], open: [notice], nextSessionNotes: [notice] });
          changed = true;
        }
      } while (changed);
      // Events carry only an exact revision reference; reconstruct dependent payloads from the allowlisted fields.
      for (const previous of await db.list<Event>('outbox_events', scope)) {
        if (!depends(previous.recordRef)) continue;
        const { id, scope: eventScope, type, version, recordRef } = previous;
        await retainLineage('outbox_events', id, 1, previous, { id, scope: eventScope, type, version, recordRef });
      }
      await db.put('outbox_events', scope, event.id, 1, event);
      await db.put('erasure_pending', scope, event.id, 1, { refs: [...affected.values()] } satisfies PendingErasure);
      return replacement;
    });
    this.notifyOutbox(context.scope);
    const status = await this.redactionStatus(context, ref);
    await this.audit(context, 'redact', status, ref);
    return { record: redacted, physicalErasureStatus: status };
  }

  async redactionStatus(context: OperationContext, ref?: RecordRef): Promise<PhysicalErasureStatus> {
    const { db, scope } = await this.scoped(context, 'redact');
    return db.run(async () => {
      if (ref) {
        ref = parse(recordRefSchema, ref);
        const source = await db.get<SourceRevision>('source_revisions', scope, ref.id, ref.revision);
        const claim = await db.get<StoredClaim>('claims', scope, ref.id, ref.revision);
        if (!source?.tombstone && !(claim && isRedacted(claim))) {
          const lineage = await db.list<RedactionLineage>('redaction_lineage', scope);
          const target = ref;
          if (!lineage.some(row => ['decisions', 'reviews', 'work_log'].includes(row.table)
            && row.id === target.id && row.revision === target.revision)) throw new MemoryError('NOT_FOUND');
        }
      }
      await db.retryErasure();
      const pending = await db.list<PendingErasure>('erasure_pending', scope);
      const target = ref;
      return db.hasMigrationSnapshots() || pending.some(row => !target || row.refs.some(candidate => refKey(candidate) === refKey(target)))
        ? 'pending physical erasure' : 'completed';
    });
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

  /** Trusted administrative operation; removes only this company's migration snapshots. */
  async deleteMigrationSnapshots(context: OperationContext): Promise<void> {
    this.requireAdmin(context);
    const db = await this.open(context.scope.companyId);
    await db.transaction(() => db.removeMigrationSnapshots());
  }

  async backup(context: OperationContext, destination: string): Promise<BackupManifest> {
    this.requireAdmin(context);
    const id = companyId(context.scope.companyId);
    const db = await this.open(id);
    const path = resolve(destination);
    if (existsSync(path)) conflict();
    await db.run(() => db.sql('VACUUM INTO ?', [path]));
    const digest = await this.verifySnapshot(id, path);
    return { companyId: id, schemaVersion, digest };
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
    if (manifest.companyId !== id) invalid();
    if (manifest.schemaVersion === 1) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Version 1 backup requires migration before restore');
    if (manifest.schemaVersion !== schemaVersion) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Unsupported backup schema version');
    const target = resolve(destination);
    if (existsSync(target)) conflict();
    if (!existsSync(backupPath)) throw new MemoryError('NOT_FOUND');
    const temporary = target + '.' + randomUUID() + '.tmp';
    const key = this.keys.get(id);
    let source: Database | undefined;
    try {
      source = await Database.open(resolve(backupPath), key, false, false);
      await source.run(() => source!.sql('VACUUM INTO ?', [temporary]));
      await source.close();
      // Verify in a separate process so Windows native statement handles are released before rename.
      const digest = await this.verifyRestoreFile(temporary, key);
      if (digest !== manifest.digest) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Restored database integrity mismatch');
      if (existsSync(target)) conflict();
      renameSync(temporary, target);
    } catch (error) {
      if (error instanceof MemoryError) throw error;
      throw new MemoryError('PROVIDER_UNAVAILABLE', 'Restore failed');
    } finally {
      key.fill(0);
      await source?.close();
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(temporary + suffix, { force: true });
    }
  }

  protected restoreVerifierCommand(path: string): string[] {
    const module = new URL('../dist/database.js', import.meta.url).href;
    const code = "import { Database } from " + JSON.stringify(module) + "; " +
      "const chunks=[]; for await (const chunk of process.stdin) chunks.push(chunk); " +
      "const key=Buffer.concat(chunks); const db=await Database.open(process.argv[1],key,false,false); " +
      "try { console.log(await db.digest()); } finally { key.fill(0); await db.close(); }";
    return ['--input-type=module', '-e', code, path];
  }

  private async verifyRestoreFile(path: string, key: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, this.restoreVerifierCommand(path), { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
      let output = '';
      let failure: MemoryError | undefined;
      const fail = (message: string) => {
        if (failure) return;
        failure = new MemoryError('PROVIDER_UNAVAILABLE', message);
        child.kill('SIGKILL');
      };
      const requested = this.options.restoreVerificationTimeoutMs ?? 30_000;
      const deadline = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 30_000) : 30_000;
      const timer = setTimeout(() => fail('Restore verification timed out'), deadline);
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.on('error', () => fail('Restore verification failed'));
      child.stdin.on('error', () => fail('Restore verification failed'));
      child.on('close', exit => {
        clearTimeout(timer);
        if (failure) reject(failure);
        else if (exit !== 0) reject(new MemoryError('PROVIDER_UNAVAILABLE', 'Restore verification failed'));
        else resolve(output.trim());
      });
      try { child.stdin.end(key); }
      catch { fail('Restore verification failed'); }
    });
  }

  async purgeCompany(context: OperationContext, confirmation: string): Promise<void> {
    this.requireAdmin(context);
    const id = companyId(context.scope.companyId);
    if (confirmation !== id) invalid();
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

  /**
   * Close every open database, including the audit store, and release the native handles of all of them
   * together. One failing store does not stop the others from closing or the keys from being wiped.
   */
  async close(): Promise<void> {
    this.closed = true;
    const pending = [...this.stores.values()];
    this.stores.clear();
    try {
      await Promise.allSettled(pending.map(async open => (await open).close(false)));
    } finally {
      this.keys.close();
      await releaseNativeHandles();
    }
  }
}

