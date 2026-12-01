import {
  claimSchema, compareTimestamps, decisionSchema, handoffResultSchema, idSchema, isValidTimestamp, MemoryError,
  recordRefSchema, reviewSchema, scopeSchema, workLogEntrySchema,
} from '@nmm/contracts';
import type {
  Claim, Decision, EvidenceRef, HandoffResult, JsonValue, RecordRef, Review, Scope, WorkLogEntry,
} from '@nmm/contracts';
import {
  compareStringsLex, containsScope, normalizeAndSortRecordRefs,
  parseProjectScope, resolveNarrowestScope,
} from './scope.js';

export type ActiveClaim = Extract<Claim, { type: string }>;

export type HandoffDecisionInput = Decision & {
  readonly updatedAt?: string;
};

export interface PendingPremiseInput {
  readonly scope: Scope;
  readonly decisionId?: string;
  readonly claimRef: RecordRef;
  readonly evidenceRef: RecordRef;
  readonly value: JsonValue;
  readonly units: string;
  readonly reason: string;
  readonly recordedAt: string;
}

export interface HandoffTextItemInput {
  readonly scope: Scope;
  readonly text: string;
  readonly ref: RecordRef;
  readonly recordedAt?: string;
  readonly author?: string;
}

export interface PendingUpdateInput {
  readonly pending?: boolean;
  readonly staleRecordRefs?: readonly RecordRef[];
  readonly reason?: string;
}

/**
 * Caller must scope-filter all input records before invoking `buildHandoff`.
 * At runtime, `buildHandoff` verifies every item's scope against `projectScope`
 * and `allowedScopes`, rejecting foreign or ungrantable mixed-scope inputs.
 */
export interface ScopeFilteredHandoffInput {
  readonly scopeFiltered: true;
  readonly projectScope: Scope;
  readonly allowedScopes?: readonly Scope[];
  readonly decisions?: readonly HandoffDecisionInput[];
  readonly reviews?: readonly Review[];
  readonly claims?: readonly Claim[];
  readonly pendingPremises?: readonly PendingPremiseInput[];
  readonly openQuestions?: readonly HandoffTextItemInput[];
  readonly openWork?: readonly HandoffTextItemInput[];
  readonly workLog?: readonly WorkLogEntry[];
  readonly pendingUpdate?: boolean | PendingUpdateInput;
  readonly recentWorkLimit?: number;
}

export interface BuildHandoffOptions {
  readonly recentWorkLimit?: number;
}

export interface HandoffDecisionItem {
  readonly ref: RecordRef;
  readonly updatedAt: string;
  readonly decision: Decision;
}

export interface HandoffPremiseChange {
  readonly source: 'open_review' | 'pending_premise';
  /** Scope of the source review or pending premise (not the whole view scope). */
  readonly scope: Scope;
  readonly ref: RecordRef;
  readonly recordedAt: string;
  readonly reason: string;
  readonly decisionId?: string;
  readonly reviewId?: string;
  readonly evidenceRef?: RecordRef;
  readonly value?: JsonValue;
  readonly units?: string;
}

export interface HandoffCanonicalClaim {
  readonly ref: RecordRef;
  readonly claim: ActiveClaim;
}

export interface HandoffTextItem {
  readonly text: string;
  readonly ref?: RecordRef;
  readonly workLogEntryId?: string;
  readonly scope: Scope;
  readonly recordedAt?: string;
  readonly author?: string;
}

export interface HandoffView {
  readonly scope: Scope;
  readonly contributingScopes: readonly Scope[];
  readonly decisions: readonly HandoffDecisionItem[];
  readonly currentClaims: readonly HandoffCanonicalClaim[];
  readonly openReviews: readonly Review[];
  readonly recentChanges: readonly Review[];
  readonly stalePremises: readonly HandoffPremiseChange[];
  readonly openQuestions: readonly HandoffTextItem[];
  readonly openWork: readonly HandoffTextItem[];
  readonly workLog: readonly WorkLogEntry[];
  readonly pendingUpdate: boolean;
  readonly staleRecordRefs: readonly RecordRef[];
  readonly pendingUpdateReason?: string;
}

export interface UntrustedSourceProvenance {
  readonly id: string;
  readonly revision?: number;
  readonly scope: Scope;
  readonly sourceKind: string;
  readonly author?: {
    readonly kind: 'agent' | 'person' | 'system';
    readonly subject: string;
    readonly assignmentId: string;
  };
  readonly recordedAt?: string;
}

export type UntrustedContentWrapper = (text: string, provenance: UntrustedSourceProvenance) => string;

const DEFAULT_RECENT_WORK_LIMIT = 20;
/** Superseded reviews shown under recentChanges, newest first. */
export const RECENT_CHANGES_LIMIT = 20;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PENDING_UPDATE_KEYS = new Set(['pending', 'staleRecordRefs', 'reason']);
const PENDING_PREMISE_KEYS = new Set([
  'scope', 'decisionId', 'claimRef', 'evidenceRef', 'value', 'units', 'reason', 'recordedAt',
]);
const TEXT_ITEM_KEYS = new Set(['scope', 'text', 'ref', 'recordedAt', 'author']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      return false;
    }
  }
  return true;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new MemoryError('INVALID', `Unknown property "${key}" in ${label}`);
    }
  }
}

function expectArray(value: unknown, label: string): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new MemoryError('INVALID', `${label} must be an array`);
  }
  return value;
}

function cloneAndValidateJsonValue(value: unknown, seen = new WeakSet<object>()): JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new MemoryError('INVALID', 'Non-finite number is not valid JSON');
    }
    return value;
  }
  if (typeof value !== 'object') {
    throw new MemoryError('INVALID', 'Unsupported non-JSON value');
  }
  if (seen.has(value)) {
    throw new MemoryError('INVALID', 'Cyclic object is not valid JSON');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const cloned: JsonValue[] = [];
      for (let i = 0; i < value.length; i += 1) {
        cloned.push(cloneAndValidateJsonValue(value[i], seen));
      }
      return cloned;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new MemoryError('INVALID', 'Unsupported non-plain object in JSON value');
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        throw new MemoryError('INVALID', `Forbidden JSON property "${key}"`);
      }
    }
    const cloned: Record<string, JsonValue> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) {
        throw new MemoryError('INVALID', `Undefined property "${key}" is not valid JSON`);
      }
      cloned[key] = cloneAndValidateJsonValue(entry, seen);
    }
    return cloned;
  } finally {
    seen.delete(value);
  }
}

/** Clone a JSON value with every object's keys in code-unit order so output is key-order independent. */
function sortJsonKeys(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, JsonValue> = {};
    for (const key of Object.keys(value).sort(compareStringsLex)) {
      sorted[key] = sortJsonKeys(value[key]!);
    }
    return sorted;
  }
  return value;
}

/** Validate and detach a JSON value, emitting it in canonical (key-sorted) form. */
function canonicalJsonValue(value: unknown): JsonValue {
  return sortJsonKeys(cloneAndValidateJsonValue(value));
}

function assertValidTimestamp(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !isValidTimestamp(value)) {
    throw new MemoryError('INVALID', `${label} must be a valid timestamp`);
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    const validated = cloneAndValidateJsonValue(value);
    return JSON.stringify(validated);
  } catch (error) {
    if (error instanceof MemoryError) throw error;
    throw new MemoryError('INVALID', 'Value cannot be serialized as JSON');
  }
}

function canonicalJson(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new MemoryError('INVALID', 'Non-finite number in record');
    }
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new MemoryError('INVALID', 'Unsupported non-JSON value in record');
  }
  if (seen.has(value)) {
    throw new MemoryError('INVALID', 'Cyclic value in record');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map(item => canonicalJson(item, seen)).join(',')}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort(compareStringsLex);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function parseRecentWorkLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_RECENT_WORK_LIMIT;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0) {
    throw new MemoryError('INVALID', 'recentWorkLimit must be a non-negative integer');
  }
  return limit;
}

function isActiveClaim(claim: Claim): claim is ActiveClaim {
  return 'type' in claim && 'trustStatus' in claim;
}

function parseAndSelectDecisions(rawDecisions: readonly unknown[]): {
  readonly allDecisions: Decision[];
  readonly currentDecisions: HandoffDecisionItem[];
} {
  const byIdRev = new Map<string, HandoffDecisionItem>();
  const allDecisions: Decision[] = [];
  for (const raw of rawDecisions) {
    if (!isPlainObject(raw)) {
      throw new MemoryError('INVALID', 'Invalid decision');
    }
    const { updatedAt, ...decisionFields } = raw;
    const parsedDecision = decisionSchema.safeParse(decisionFields);
    if (!parsedDecision.success) {
      throw new MemoryError('INVALID', parsedDecision.error.issues[0]?.message ?? 'Invalid decision');
    }
    const decision = parsedDecision.data;
    if (updatedAt !== undefined) {
      if (typeof updatedAt !== 'string') {
        throw new MemoryError('INVALID', 'Decision updatedAt must be a string');
      }
      assertValidTimestamp(updatedAt, 'Decision updatedAt');
      if (compareTimestamps(updatedAt, decision.recordedAt) < 0) {
        throw new MemoryError('INVALID', 'Decision updatedAt cannot precede recordedAt');
      }
    }
    const effectiveUpdatedAt = updatedAt ?? decision.recordedAt;
    const item: HandoffDecisionItem = {
      ref: { id: decision.id, revision: decision.revision },
      updatedAt: effectiveUpdatedAt,
      decision,
    };
    const key = `${decision.id}:${decision.revision}`;
    const existing = byIdRev.get(key);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(item)) {
        throw new MemoryError('INVALID', 'Duplicate decision revision with differing content');
      }
      continue;
    }
    byIdRev.set(key, item);
    allDecisions.push(decision);
  }

  const byId = new Map<string, HandoffDecisionItem>();
  for (const item of byIdRev.values()) {
    const existing = byId.get(item.decision.id);
    if (!existing || item.decision.revision > existing.decision.revision) {
      byId.set(item.decision.id, item);
    }
  }

  const currentDecisions = [...byId.values()].sort((left, right) => {
    const timeCmp = compareTimestamps(right.updatedAt, left.updatedAt);
    if (timeCmp !== 0) return timeCmp;
    return compareStringsLex(left.decision.id, right.decision.id);
  });

  return { allDecisions, currentDecisions };
}

function parseAndSelectClaims(rawClaims: readonly unknown[]): {
  readonly allClaims: Claim[];
  readonly currentClaims: HandoffCanonicalClaim[];
  readonly redactedClaimKeys: Set<string>;
} {
  const byKey = new Map<string, Claim>();
  for (const raw of rawClaims) {
    if (!isPlainObject(raw)) {
      throw new MemoryError('INVALID', 'Invalid claim');
    }
    if ('value' in raw) {
      cloneAndValidateJsonValue(raw.value);
    }
    const parsed = claimSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid claim');
    }
    const parsedClaim = parsed.data;
    // Emit the value in canonical key order so copies differing only in key order are interchangeable.
    const claim: Claim = isActiveClaim(parsedClaim)
      ? { ...parsedClaim, value: canonicalJsonValue(parsedClaim.value) }
      : parsedClaim;
    const key = `${claim.id}:${claim.revision}`;
    const existing = byKey.get(key);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(claim)) {
        throw new MemoryError('INVALID', 'Duplicate claim revision with differing content');
      }
      continue;
    }
    byKey.set(key, claim);
  }

  const uniqueClaims = [...byKey.values()];
  const redactedClaimKeys = new Set<string>();
  const maxRedactedRevision = new Map<string, number>();
  for (const claim of uniqueClaims) {
    if (!isActiveClaim(claim)) {
      redactedClaimKeys.add(`${claim.id}:${claim.revision}`);
      maxRedactedRevision.set(claim.id, Math.max(maxRedactedRevision.get(claim.id) ?? 0, claim.revision));
    }
  }

  const maxConfirmed = new Map<string, number>();
  const maxActive = new Map<string, number>();
  const supersededByConfirmed = new Set<string>();
  const supersededByAny = new Set<string>();

  for (const claim of uniqueClaims) {
    if (!isActiveClaim(claim)) continue;
    const key = `${claim.id}:${claim.revision}`;
    if (redactedClaimKeys.has(key) || claim.revision < (maxRedactedRevision.get(claim.id) ?? 0)) {
      continue;
    }
    if (claim.revision > (maxActive.get(claim.id) ?? 0)) maxActive.set(claim.id, claim.revision);
    if (claim.trustStatus === 'confirmed' && claim.revision > (maxConfirmed.get(claim.id) ?? 0)) {
      maxConfirmed.set(claim.id, claim.revision);
    }
    if (claim.trustStatus !== 'rejected' && claim.supersedes) {
      const targetKey = `${claim.supersedes.id}:${claim.supersedes.revision}`;
      supersededByAny.add(targetKey);
      if (claim.trustStatus === 'confirmed') supersededByConfirmed.add(targetKey);
    }
  }

  const surviving: HandoffCanonicalClaim[] = [];
  for (const claim of uniqueClaims) {
    if (!isActiveClaim(claim) || claim.trustStatus === 'rejected') continue;
    const key = `${claim.id}:${claim.revision}`;
    if (redactedClaimKeys.has(key) || claim.revision < (maxRedactedRevision.get(claim.id) ?? 0)) {
      continue;
    }
    if (claim.trustStatus === 'confirmed') {
      if (supersededByConfirmed.has(key) || claim.revision < (maxConfirmed.get(claim.id) ?? claim.revision)) continue;
    } else {
      if (supersededByAny.has(key) || claim.revision !== (maxActive.get(claim.id) ?? claim.revision)) continue;
    }
    surviving.push({ ref: { id: claim.id, revision: claim.revision }, claim });
  }

  surviving.sort((left, right) => {
    const timeCmp = compareTimestamps(right.claim.recordedAt, left.claim.recordedAt);
    if (timeCmp !== 0) return timeCmp;
    if (right.claim.revision !== left.claim.revision) return right.claim.revision - left.claim.revision;
    return compareStringsLex(left.claim.id, right.claim.id);
  });

  return { allClaims: uniqueClaims, currentClaims: surviving, redactedClaimKeys };
}

function sortReviewsDeterministically(reviews: readonly Review[]): Review[] {
  return [...reviews].sort((left, right) => {
    const leftLatest = left.entries.at(-1)?.recordedAt ?? left.deadline;
    const rightLatest = right.entries.at(-1)?.recordedAt ?? right.deadline;
    const timeCmp = compareTimestamps(rightLatest, leftLatest);
    if (timeCmp !== 0) return timeCmp;
    const deadlineCmp = compareTimestamps(right.deadline, left.deadline);
    if (deadlineCmp !== 0) return deadlineCmp;
    return compareStringsLex(left.id, right.id);
  });
}

function parseAndSelectReviews(rawReviews: readonly unknown[]): {
  readonly allReviews: Review[];
  readonly openReviews: Review[];
  readonly supersededReviews: Review[];
} {
  const byId = new Map<string, Review>();
  for (const raw of rawReviews) {
    if (!isPlainObject(raw)) {
      throw new MemoryError('INVALID', 'Invalid review');
    }
    const parsed = reviewSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid review');
    }
    const review = parsed.data;
    const existing = byId.get(review.id);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(review)) {
        throw new MemoryError('INVALID', 'Duplicate review with differing content');
      }
      continue;
    }
    byId.set(review.id, review);
  }

  const allReviews = [...byId.values()];
  const openReviews = sortReviewsDeterministically(
    allReviews.filter(review => review.state === 'open' || review.state === 'acknowledged'),
  );
  // Recent changes are ordered by when each review was superseded, not by when it was last triggered.
  const supersededReviews = [...allReviews.filter(review => review.state === 'superseded')].sort((left, right) => {
    const timeCmp = compareTimestamps(
      right.supersededAt ?? right.entries.at(-1)?.recordedAt ?? right.deadline,
      left.supersededAt ?? left.entries.at(-1)?.recordedAt ?? left.deadline,
    );
    return timeCmp !== 0 ? timeCmp : compareStringsLex(left.id, right.id);
  });

  return { allReviews, openReviews, supersededReviews };
}

function parsePendingPremises(rawPendingPremises: readonly unknown[]): PendingPremiseInput[] {
  const byKey = new Map<string, PendingPremiseInput>();
  for (const raw of rawPendingPremises) {
    if (!isPlainObject(raw)) {
      throw new MemoryError('INVALID', 'Invalid pending premise');
    }
    assertAllowedKeys(raw, PENDING_PREMISE_KEYS, 'pendingPremise');

    const parsedScope = scopeSchema.safeParse(raw.scope);
    if (!parsedScope.success) {
      throw new MemoryError('INVALID', parsedScope.error.issues[0]?.message ?? 'Invalid pending premise scope');
    }
    const parsedClaimRef = recordRefSchema.safeParse(raw.claimRef);
    if (!parsedClaimRef.success) {
      throw new MemoryError('INVALID', parsedClaimRef.error.issues[0]?.message ?? 'Invalid pending premise claimRef');
    }
    const parsedEvidenceRef = recordRefSchema.safeParse(raw.evidenceRef);
    if (!parsedEvidenceRef.success) {
      throw new MemoryError('INVALID', parsedEvidenceRef.error.issues[0]?.message ?? 'Invalid pending premise evidenceRef');
    }

    let decisionId: string | undefined;
    if (raw.decisionId !== undefined) {
      const parsedDecisionId = idSchema.safeParse(raw.decisionId);
      if (!parsedDecisionId.success) {
        throw new MemoryError('INVALID', parsedDecisionId.error.issues[0]?.message ?? 'Invalid pending premise decisionId');
      }
      decisionId = parsedDecisionId.data;
    }

    if (typeof raw.units !== 'string') {
      throw new MemoryError('INVALID', 'Pending premise units must be a string');
    }
    if (typeof raw.reason !== 'string' || raw.reason.trim().length === 0) {
      throw new MemoryError('INVALID', 'Pending premise reason must be a non-empty string');
    }
    if (typeof raw.recordedAt !== 'string') {
      throw new MemoryError('INVALID', 'Pending premise recordedAt must be a string');
    }
    assertValidTimestamp(raw.recordedAt, 'recordedAt');

    const value = canonicalJsonValue(raw.value);
    const normalized: PendingPremiseInput = {
      scope: parsedScope.data,
      ...(decisionId !== undefined ? { decisionId } : {}),
      claimRef: parsedClaimRef.data,
      evidenceRef: parsedEvidenceRef.data,
      value,
      units: raw.units,
      reason: raw.reason,
      recordedAt: raw.recordedAt,
    };
    const key = `pending_premise:${decisionId ?? ''}:${normalized.claimRef.id}:${normalized.claimRef.revision}`;
    const existing = byKey.get(key);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(normalized)) {
        throw new MemoryError('INVALID', 'Duplicate pending premise with differing content');
      }
      continue;
    }
    byKey.set(key, normalized);
  }
  return [...byKey.values()];
}

function buildStalePremises(
  openReviews: readonly Review[],
  survivingPendingPremises: readonly PendingPremiseInput[],
): HandoffPremiseChange[] {
  const items = new Map<string, HandoffPremiseChange>();
  for (const review of openReviews) {
    for (const entry of review.entries) {
      if (entry.reassignment) continue;
      const key = `open_review:${review.id}:${entry.triggeringRevision.id}:${entry.triggeringRevision.revision}`;
      const next: HandoffPremiseChange = {
        source: 'open_review',
        scope: review.scope,
        ref: entry.triggeringRevision,
        recordedAt: entry.recordedAt,
        reason: entry.reason,
        decisionId: review.decisionId,
        reviewId: review.id,
      };
      const existing = items.get(key);
      if (existing) {
        if (canonicalJson(existing) !== canonicalJson(next)) {
          throw new MemoryError('INVALID', 'Duplicate review premise with differing content');
        }
        continue;
      }
      items.set(key, next);
    }
  }
  for (const premise of survivingPendingPremises) {
    const key = `pending_premise:${premise.decisionId ?? ''}:${premise.claimRef.id}:${premise.claimRef.revision}`;
    items.set(key, {
      source: 'pending_premise',
      scope: premise.scope,
      ref: premise.claimRef,
      evidenceRef: premise.evidenceRef,
      recordedAt: premise.recordedAt,
      reason: premise.reason,
      ...(premise.decisionId !== undefined ? { decisionId: premise.decisionId } : {}),
      value: canonicalJsonValue(premise.value),
      units: premise.units,
    });
  }
  return [...items.values()].sort((left, right) => {
    const timeCmp = compareTimestamps(right.recordedAt, left.recordedAt);
    if (timeCmp !== 0) return timeCmp;
    const idCmp = compareStringsLex(left.ref.id, right.ref.id);
    if (idCmp !== 0) return idCmp;
    if (right.ref.revision !== left.ref.revision) return right.ref.revision - left.ref.revision;
    const sourceCmp = compareStringsLex(left.source, right.source);
    if (sourceCmp !== 0) return sourceCmp;
    const reviewCmp = compareStringsLex(left.reviewId ?? '', right.reviewId ?? '');
    if (reviewCmp !== 0) return reviewCmp;
    return compareStringsLex(left.decisionId ?? '', right.decisionId ?? '');
  });
}

function normalizeTextItems(rawItems: readonly unknown[]): HandoffTextItem[] {
  const byKey = new Map<string, HandoffTextItem>();
  for (const raw of rawItems) {
    if (!isPlainObject(raw)) {
      throw new MemoryError('INVALID', 'Handoff text item must be an object');
    }
    assertAllowedKeys(raw, TEXT_ITEM_KEYS, 'text item');
    const parsedScope = scopeSchema.safeParse(raw.scope);
    if (!parsedScope.success) {
      throw new MemoryError('INVALID', parsedScope.error.issues[0]?.message ?? 'Invalid text item scope');
    }
    const parsedRef = recordRefSchema.safeParse(raw.ref);
    if (!parsedRef.success) {
      throw new MemoryError('INVALID', parsedRef.error.issues[0]?.message ?? 'Invalid text item ref');
    }
    if (typeof raw.text !== 'string' || raw.text.trim().length === 0) {
      throw new MemoryError('INVALID', 'Handoff text item must be nonempty');
    }
    if (raw.recordedAt !== undefined) {
      if (typeof raw.recordedAt !== 'string') {
        throw new MemoryError('INVALID', 'Handoff text item recordedAt must be a string');
      }
      assertValidTimestamp(raw.recordedAt, 'recordedAt');
    }
    if (raw.author !== undefined && typeof raw.author !== 'string') {
      throw new MemoryError('INVALID', 'Handoff text item author must be a string');
    }
    const normalized: HandoffTextItem = {
      text: raw.text,
      ref: parsedRef.data,
      scope: parsedScope.data,
      ...(raw.recordedAt !== undefined ? { recordedAt: raw.recordedAt } : {}),
      ...(raw.author !== undefined ? { author: raw.author } : {}),
    };
    const key = `${normalized.ref!.id}:${normalized.ref!.revision}:${normalized.text}`;
    const existing = byKey.get(key);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(normalized)) {
        throw new MemoryError('INVALID', 'Duplicate handoff text item with differing content');
      }
      continue;
    }
    byKey.set(key, normalized);
  }
  return [...byKey.values()];
}

interface SortableTextItem {
  readonly item: HandoffTextItem;
  readonly openIndex: number;
}

function sortTextItems(items: readonly SortableTextItem[]): HandoffTextItem[] {
  return [...items]
    .sort((leftWrap, rightWrap) => {
      const left = leftWrap.item;
      const right = rightWrap.item;
      if (left.recordedAt && right.recordedAt) {
        const timeCmp = compareTimestamps(right.recordedAt, left.recordedAt);
        if (timeCmp !== 0) return timeCmp;
      } else if (left.recordedAt || right.recordedAt) {
        return right.recordedAt ? 1 : -1;
      }
      const leftHasRef = left.ref ? 0 : 1;
      const rightHasRef = right.ref ? 0 : 1;
      if (leftHasRef !== rightHasRef) return leftHasRef - rightHasRef;
      if (left.ref && right.ref) {
        const idCmp = compareStringsLex(left.ref.id, right.ref.id);
        if (idCmp !== 0) return idCmp;
        if (right.ref.revision !== left.ref.revision) return right.ref.revision - left.ref.revision;
      }
      const entryIdCmp = compareStringsLex(left.workLogEntryId ?? '', right.workLogEntryId ?? '');
      if (entryIdCmp !== 0) return entryIdCmp;
      const textCmp = compareStringsLex(left.text, right.text);
      if (textCmp !== 0) return textCmp;
      if (leftWrap.openIndex !== rightWrap.openIndex) return leftWrap.openIndex - rightWrap.openIndex;
      return compareStringsLex(canonicalJson(left.scope), canonicalJson(right.scope));
    })
    .map(wrapped => wrapped.item);
}

function sortWorkLog(rawEntries: readonly unknown[]): WorkLogEntry[] {
  const byId = new Map<string, WorkLogEntry>();
  for (const raw of rawEntries) {
    if (!isPlainObject(raw)) {
      throw new MemoryError('INVALID', 'Invalid work log entry');
    }
    const parsed = workLogEntrySchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid work log entry');
    }
    const entry = parsed.data;
    const existing = byId.get(entry.id);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(entry)) {
        throw new MemoryError('INVALID', 'Duplicate work log entry with differing content');
      }
      continue;
    }
    byId.set(entry.id, entry);
  }
  return [...byId.values()].sort((left, right) => {
    const timeCmp = compareTimestamps(right.recordedAt, left.recordedAt);
    if (timeCmp !== 0) return timeCmp;
    return compareStringsLex(left.id, right.id);
  });
}

function parsePendingUpdate(rawPendingUpdate: unknown): {
  readonly pendingUpdate: boolean;
  readonly staleRecordRefs: RecordRef[];
  readonly pendingUpdateReason?: string;
} {
  if (rawPendingUpdate === undefined) {
    return { pendingUpdate: false, staleRecordRefs: [] };
  }
  if (typeof rawPendingUpdate === 'boolean') {
    return { pendingUpdate: rawPendingUpdate, staleRecordRefs: [] };
  }
  if (!isPlainObject(rawPendingUpdate)) {
    throw new MemoryError('INVALID', 'Invalid pendingUpdate value');
  }
  assertAllowedKeys(rawPendingUpdate, PENDING_UPDATE_KEYS, 'pendingUpdate');

  if (rawPendingUpdate.pending !== undefined && typeof rawPendingUpdate.pending !== 'boolean') {
    throw new MemoryError('INVALID', 'pendingUpdate.pending must be a boolean');
  }
  if (rawPendingUpdate.reason !== undefined && typeof rawPendingUpdate.reason !== 'string') {
    throw new MemoryError('INVALID', 'pendingUpdate.reason must be a string');
  }
  const staleRecordRefs = rawPendingUpdate.staleRecordRefs !== undefined
    ? normalizeAndSortRecordRefs(rawPendingUpdate.staleRecordRefs as readonly RecordRef[])
    : [];
  const pendingUpdate = staleRecordRefs.length > 0 || rawPendingUpdate.pending === true;
  return {
    pendingUpdate,
    staleRecordRefs,
    ...(rawPendingUpdate.reason !== undefined ? { pendingUpdateReason: rawPendingUpdate.reason } : {}),
  };
}

/**
 * Build a deterministic, scope-verified handoff view for one project from canonical records.
 * Current facts, decisions, reviews, and work logs come strictly from canonical inputs
 * (never from cached projections), while `pendingUpdate` signals projection lag.
 */
export function buildHandoff(
  input: ScopeFilteredHandoffInput,
  options?: BuildHandoffOptions,
): HandoffView {
  if (!isPlainObject(input) || input.scopeFiltered !== true) {
    throw new MemoryError('INVALID', 'Scope-filtered handoff input is required');
  }
  if (options !== undefined && !isPlainObject(options)) {
    throw new MemoryError('INVALID', 'Handoff options must be an object');
  }
  const projectScope = parseProjectScope(input.projectScope);
  if (input.allowedScopes !== undefined && !Array.isArray(input.allowedScopes)) {
    throw new MemoryError('INVALID', 'allowedScopes must be an array');
  }
  const inputLimit = parseRecentWorkLimit(input.recentWorkLimit);
  const recentWorkLimit = options?.recentWorkLimit !== undefined
    ? parseRecentWorkLimit(options.recentWorkLimit)
    : inputLimit;

  const { allDecisions, currentDecisions } = parseAndSelectDecisions(expectArray(input.decisions, 'decisions'));
  const { allClaims, currentClaims, redactedClaimKeys } = parseAndSelectClaims(expectArray(input.claims, 'claims'));
  const { allReviews, openReviews, supersededReviews } = parseAndSelectReviews(expectArray(input.reviews, 'reviews'));
  const allPendingPremises = parsePendingPremises(expectArray(input.pendingPremises, 'pendingPremises'));
  const explicitQuestions = normalizeTextItems(expectArray(input.openQuestions, 'openQuestions'));
  const explicitOpenWork = normalizeTextItems(expectArray(input.openWork, 'openWork'));
  const allWorkLog = sortWorkLog(expectArray(input.workLog, 'workLog'));
  const { pendingUpdate, staleRecordRefs, pendingUpdateReason } = parsePendingUpdate(input.pendingUpdate);

  // Reject any foreign/ungrantable scope across ALL raw records (even closed/redacted/superseded ones).
  resolveNarrowestScope(
    projectScope,
    [
      ...allDecisions.map(item => item.scope),
      ...allClaims.map(item => item.scope),
      ...allReviews.map(item => item.scope),
      ...allPendingPremises.map(item => item.scope),
      ...explicitQuestions.map(item => item.scope),
      ...explicitOpenWork.map(item => item.scope),
      ...allWorkLog.map(item => item.scope),
    ],
    input.allowedScopes,
  );

  for (const entry of allWorkLog) {
    if (!containsScope(entry.scope, projectScope) || entry.projectId !== projectScope.projectId) {
      throw new MemoryError('NOT_FOUND', 'Permission denied');
    }
  }

  const survivingPendingPremises = allPendingPremises.filter(
    premise => !redactedClaimKeys.has(`${premise.claimRef.id}:${premise.claimRef.revision}`),
  );

  const contributingItemScopes: Scope[] = [
    ...currentDecisions.map(item => item.decision.scope),
    ...currentClaims.map(item => item.claim.scope),
    ...openReviews.map(review => review.scope),
    ...supersededReviews.map(review => review.scope),
    ...survivingPendingPremises.map(premise => premise.scope),
    ...explicitQuestions.map(q => q.scope),
    ...explicitOpenWork.map(w => w.scope),
    ...allWorkLog.map(entry => entry.scope),
  ];

  const { viewScope, contributingScopes } = resolveNarrowestScope(
    projectScope,
    contributingItemScopes,
    input.allowedScopes,
  );

  const stalePremises = buildStalePremises(openReviews, survivingPendingPremises);
  const openQuestions = sortTextItems(
    explicitQuestions.map(item => ({ item, openIndex: 0 })),
  );

  const workLogOpenItems: SortableTextItem[] = allWorkLog.flatMap(entry =>
    entry.open.map((text, openIndex) => ({
      item: {
        text,
        ...(entry.referencedRecords[0] !== undefined ? { ref: entry.referencedRecords[0] } : {}),
        workLogEntryId: entry.id,
        scope: entry.scope,
        recordedAt: entry.recordedAt,
        ...(entry.author !== undefined ? { author: entry.author } : {}),
      },
      openIndex,
    })),
  );
  const openWork = sortTextItems([
    ...explicitOpenWork.map(item => ({ item, openIndex: 0 })),
    ...workLogOpenItems,
  ]);

  const recentWorkLog = allWorkLog.slice(0, recentWorkLimit);

  return {
    scope: viewScope,
    contributingScopes,
    decisions: currentDecisions,
    currentClaims,
    openReviews,
    recentChanges: supersededReviews.slice(0, RECENT_CHANGES_LIMIT),
    stalePremises,
    openQuestions,
    openWork,
    workLog: recentWorkLog,
    pendingUpdate,
    staleRecordRefs,
    ...(pendingUpdateReason !== undefined ? { pendingUpdateReason } : {}),
  };
}

/** Project a `HandoffView` onto the strict `@nmm/contracts` `HandoffResult` contract. */
export function toHandoffResult(view: HandoffView): HandoffResult {
  if (!view || typeof view !== 'object' || Array.isArray(view)) {
    throw new MemoryError('INVALID', 'HandoffView must be an object');
  }
  const decisions = expectArray(view.decisions, 'view.decisions').map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MemoryError('INVALID', 'Invalid decision item in HandoffView');
    }
    return (item as { decision: unknown }).decision;
  });
  const stalePremiseRefs = expectArray(view.stalePremises, 'view.stalePremises').map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MemoryError('INVALID', 'Invalid stalePremise item in HandoffView');
    }
    return (item as { ref: RecordRef }).ref;
  });
  const openQuestions = expectArray(view.openQuestions, 'view.openQuestions').map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MemoryError('INVALID', 'Invalid openQuestion item in HandoffView');
    }
    return (item as { text: unknown }).text;
  });
  const openWork = expectArray(view.openWork, 'view.openWork').map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new MemoryError('INVALID', 'Invalid openWork item in HandoffView');
    }
    return (item as { text: unknown }).text;
  });
  const recentChanges = expectArray(view.recentChanges, 'view.recentChanges');
  const workLog = expectArray(view.workLog, 'view.workLog');
  const parsed = handoffResultSchema.safeParse({
    decisions,
    openReviews: view.openReviews,
    ...(recentChanges.length > 0 ? { recentChanges } : {}),
    stalePremises: normalizeAndSortRecordRefs(stalePremiseRefs),
    openQuestions,
    openWork,
    workLog,
    pendingUpdate: view.pendingUpdate,
  });
  if (!parsed.success) {
    throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid HandoffView');
  }
  const { recentChanges: parsedRecentChanges, ...rest } = parsed.data;
  return {
    ...rest,
    ...(parsedRecentChanges !== undefined ? { recentChanges: parsedRecentChanges } : {}),
  };
}

function renderClaimLines(claims: readonly HandoffCanonicalClaim[], heading: string, wrapUntrustedContent: UntrustedContentWrapper): string {
  const lines = [heading];
  for (const item of claims) {
    if (!item || typeof item !== 'object' || !item.claim || typeof item.claim !== 'object') {
      throw new MemoryError('INVALID', 'Invalid claim entry in HandoffView');
    }
    const { claim } = item;
    const ev: EvidenceRef = claim.evidence;
    lines.push(
      `Claim ${claim.id}@${claim.revision} type=${claim.type} trustStatus=${claim.trustStatus} conflicted=${claim.conflicted} evidence=${ev.id}@${ev.revision} recordedAt=${claim.recordedAt}`,
    );
    lines.push(wrapUntrustedContent(
      safeJsonStringify({ metric: claim.metric, subject: claim.subject, value: canonicalJsonValue(claim.value), units: claim.units, locator: ev.locator }),
      {
        id: claim.id,
        revision: claim.revision,
        scope: claim.scope,
        sourceKind: 'claim',
        author: claim.author,
        recordedAt: claim.recordedAt,
      },
    ));
  }
  return lines.join('\n');
}

/**
 * Deterministically render a `HandoffView` as plain text for agents, placing every
 * provider-supplied free-text field inside `wrapUntrustedContent(...)`.
 */
export function renderHandoffPlainText(
  view: HandoffView,
  wrapUntrustedContent: UntrustedContentWrapper,
  options?: BuildHandoffOptions,
): string {
  if (!view || typeof view !== 'object' || Array.isArray(view)) {
    throw new MemoryError('INVALID', 'HandoffView must be an object');
  }
  if (typeof wrapUntrustedContent !== 'function') {
    throw new MemoryError('INVALID', 'wrapUntrustedContent function is required');
  }
  if (options !== undefined && !isPlainObject(options)) {
    throw new MemoryError('INVALID', 'Render options must be an object');
  }
  const parsedScope = scopeSchema.safeParse(view.scope);
  if (!parsedScope.success) {
    throw new MemoryError('INVALID', 'HandoffView scope is invalid');
  }
  const viewScope = parsedScope.data;
  const staleRecordRefs = expectArray(view.staleRecordRefs, 'view.staleRecordRefs');
  const decisions = expectArray(view.decisions, 'view.decisions') as readonly HandoffDecisionItem[];
  const currentClaims = expectArray(view.currentClaims, 'view.currentClaims') as readonly HandoffCanonicalClaim[];
  const openReviews = expectArray(view.openReviews, 'view.openReviews') as readonly Review[];
  const recentChanges = expectArray(view.recentChanges, 'view.recentChanges') as readonly Review[];
  const stalePremises = expectArray(view.stalePremises, 'view.stalePremises') as readonly HandoffPremiseChange[];
  const openQuestions = expectArray(view.openQuestions, 'view.openQuestions') as readonly HandoffTextItem[];
  const openWork = expectArray(view.openWork, 'view.openWork') as readonly HandoffTextItem[];
  const rawWorkLog = expectArray(view.workLog, 'view.workLog') as readonly WorkLogEntry[];
  const workLog = options?.recentWorkLimit !== undefined
    ? rawWorkLog.slice(0, parseRecentWorkLimit(options.recentWorkLimit))
    : rawWorkLog;

  const sections: string[] = [];
  const scopeLabel = viewScope.level === 'project'
    ? `project:${viewScope.projectId}`
    : viewScope.level === 'team'
      ? `team:${viewScope.teamId}`
      : `company:${viewScope.companyId}`;

  sections.push(`# Project Handoff (${scopeLabel})`);
  if (view.pendingUpdate) {
    const refs = normalizeAndSortRecordRefs(staleRecordRefs as readonly RecordRef[]);
    const staleList = refs.map(ref => `${ref.id}@${ref.revision}`).join(', ');
    const staleMeta = staleList ? ` staleRefs=[${staleList}]` : '';
    sections.push(`PENDING UPDATE: projection rebuild in progress${staleMeta}; values below come from canonical records.`);
  }

  if (decisions.length > 0) {
    const lines = ['## Decisions'];
    for (const item of decisions) {
      if (!item || typeof item !== 'object' || !item.decision || typeof item.decision !== 'object') {
        throw new MemoryError('INVALID', 'Invalid decision entry in HandoffView');
      }
      const d = item.decision;
      lines.push(`Decision ${d.id}@${d.revision} updatedAt=${item.updatedAt}`);
      // Decision in @nmm/contracts has no author/assignmentId field; use real Decision fields only.
      lines.push(wrapUntrustedContent(
        safeJsonStringify({ status: d.status, owner: d.owner, action: d.action, alternatives: d.alternatives }),
        {
          id: d.id,
          revision: d.revision,
          scope: d.scope,
          sourceKind: 'decision',
          recordedAt: d.recordedAt,
        },
      ));
    }
    sections.push(lines.join('\n'));
  }

  const confirmedClaims = currentClaims.filter(item => {
    if (!item || typeof item !== 'object' || !item.claim || typeof item.claim !== 'object') {
      throw new MemoryError('INVALID', 'Invalid claim entry in HandoffView');
    }
    return item.claim.trustStatus === 'confirmed';
  });
  const proposedClaims = currentClaims.filter(item => item.claim.trustStatus === 'proposed');

  if (confirmedClaims.length > 0) {
    sections.push(renderClaimLines(confirmedClaims, '## Confirmed claims', wrapUntrustedContent));
  }
  if (proposedClaims.length > 0) {
    sections.push(renderClaimLines(proposedClaims, '## Proposed claims (unconfirmed)', wrapUntrustedContent));
  }

  if (openReviews.length > 0) {
    const lines = ['## Open Reviews'];
    for (const review of openReviews) {
      if (!review || typeof review !== 'object' || !Array.isArray(review.entries)) {
        throw new MemoryError('INVALID', 'Invalid review entry in HandoffView');
      }
      lines.push(`Review ${review.id} decision=${review.decisionId} state=${review.state} escalation=${review.escalationLevel} deadline=${review.deadline}`);
      const recordedAt = review.entries.at(-1)?.recordedAt;
      // Review in @nmm/contracts has no revision field; revision 1 denotes the single stored row.
      lines.push(wrapUntrustedContent(
        safeJsonStringify({ owner: review.owner, entries: review.entries }),
        {
          id: review.id,
          revision: 1,
          scope: review.scope,
          sourceKind: 'review',
          ...(recordedAt !== undefined ? { recordedAt } : {}),
        },
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (recentChanges.length > 0) {
    const lines = ['## Recent Changes'];
    for (const review of recentChanges) {
      if (!review || typeof review !== 'object' || !Array.isArray(review.entries)) {
        throw new MemoryError('INVALID', 'Invalid recent change review in HandoffView');
      }
      const sup = review.supersededBy ? ` supersededBy=${review.supersededBy.id}@${review.supersededBy.revision}` : '';
      lines.push(`SupersededReview ${review.id} decision=${review.decisionId} state=${review.state}${sup}`);
      const recordedAt = review.entries.at(-1)?.recordedAt;
      lines.push(wrapUntrustedContent(
        safeJsonStringify({
          owner: review.owner,
          ...(review.supersededReason !== undefined ? { supersededReason: review.supersededReason } : {}),
          entries: review.entries,
        }),
        {
          id: review.id,
          revision: 1,
          scope: review.scope,
          sourceKind: 'review',
          ...(recordedAt !== undefined ? { recordedAt } : {}),
        },
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (stalePremises.length > 0) {
    const lines = ['## Changed or Stale Premises'];
    for (const premise of stalePremises) {
      if (!premise || typeof premise !== 'object' || !premise.ref || typeof premise.ref !== 'object') {
        throw new MemoryError('INVALID', 'Invalid stale premise entry in HandoffView');
      }
      const premiseScope = scopeSchema.safeParse(premise.scope);
      if (!premiseScope.success) {
        throw new MemoryError('INVALID', 'Stale premise scope is invalid');
      }
      lines.push(`Premise [${premise.source}] ref=${premise.ref.id}@${premise.ref.revision} recordedAt=${premise.recordedAt}${premise.decisionId ? ` decision=${premise.decisionId}` : ''}`);
      lines.push(wrapUntrustedContent(
        safeJsonStringify({
          reason: premise.reason,
          ...(premise.value !== undefined ? { value: canonicalJsonValue(premise.value) } : {}),
          ...(premise.units !== undefined ? { units: premise.units } : {}),
        }),
        {
          id: premise.ref.id,
          revision: premise.ref.revision,
          scope: premiseScope.data,
          sourceKind: 'premise_change',
          recordedAt: premise.recordedAt,
        },
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (openQuestions.length > 0) {
    const lines = ['## Open Questions'];
    for (const question of openQuestions) {
      if (!question || typeof question !== 'object' || !question.ref || typeof question.ref !== 'object') {
        throw new MemoryError('INVALID', 'Invalid open question entry in HandoffView');
      }
      lines.push(`Question ref=${question.ref.id}@${question.ref.revision}${question.recordedAt ? ` recordedAt=${question.recordedAt}` : ''}`);
      lines.push(wrapUntrustedContent(
        question.text,
        {
          id: question.ref.id,
          revision: question.ref.revision,
          scope: question.scope,
          sourceKind: 'open_question',
          ...(question.recordedAt !== undefined ? { recordedAt: question.recordedAt } : {}),
        },
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (openWork.length > 0) {
    const lines = ['## Open Work'];
    for (const work of openWork) {
      if (!work || typeof work !== 'object' || (!work.workLogEntryId && !work.ref)) {
        throw new MemoryError('INVALID', 'Invalid open work entry in HandoffView');
      }
      const entryPart = work.workLogEntryId ? ` workLog=${work.workLogEntryId}` : '';
      const refPart = work.ref ? ` ref=${work.ref.id}@${work.ref.revision}` : '';
      const recordedPart = work.recordedAt ? ` recordedAt=${work.recordedAt}` : '';
      lines.push(`OpenWork${entryPart}${refPart}${recordedPart}`);
      lines.push(wrapUntrustedContent(
        work.text,
        work.workLogEntryId !== undefined
          ? {
            id: work.workLogEntryId,
            revision: 1, // WorkLogEntry has no revision field in @nmm/contracts; single stored row.
            scope: work.scope,
            sourceKind: 'open_work',
            ...(work.recordedAt !== undefined ? { recordedAt: work.recordedAt } : {}),
          }
          : {
            id: work.ref!.id,
            revision: work.ref!.revision,
            scope: work.scope,
            sourceKind: 'open_work',
            ...(work.recordedAt !== undefined ? { recordedAt: work.recordedAt } : {}),
          },
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (workLog.length > 0) {
    const lines = ['## Recent Work Log'];
    for (const entry of workLog) {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.referencedRecords)) {
        throw new MemoryError('INVALID', 'Invalid work log entry in HandoffView');
      }
      const refs = entry.referencedRecords.map(ref => `${ref.id}@${ref.revision}`).join(', ');
      lines.push(`WorkLog ${entry.id} assignment=${entry.assignmentId} recordedAt=${entry.recordedAt} refs=[${refs}]`);
      lines.push(wrapUntrustedContent(
        safeJsonStringify({
          ...(entry.author !== undefined ? { author: entry.author } : {}),
          done: entry.done,
          open: entry.open,
          nextSessionNotes: entry.nextSessionNotes,
        }),
        {
          id: entry.id,
          revision: 1, // WorkLogEntry has no revision field in @nmm/contracts; single stored row.
          scope: entry.scope,
          sourceKind: 'work_log',
          recordedAt: entry.recordedAt,
        },
      ));
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
