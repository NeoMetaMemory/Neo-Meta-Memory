import {
  claimSchema, decisionSchema, handoffResultSchema, idSchema, MemoryError,
  recordRefSchema, reviewSchema, scopeSchema, workLogEntrySchema,
} from '@nmm/contracts';
import type {
  Claim, Decision, EvidenceRef, HandoffResult, JsonValue, RecordRef, Review, Scope, WorkLogEntry,
} from '@nmm/contracts';
import {
  compareIsoTimestamps, compareStringsLex, containsScope, normalizeAndSortRecordRefs,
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
}

export interface HandoffDecisionItem {
  readonly ref: RecordRef;
  readonly updatedAt: string;
  readonly decision: Decision;
}

export interface HandoffPremiseChange {
  readonly source: 'open_review' | 'pending_premise';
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
  readonly ref: RecordRef;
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
  readonly revision: number;
  readonly scope: Scope;
  readonly sourceKind: string;
  readonly author: {
    readonly kind: 'agent' | 'person' | 'system';
    readonly subject: string;
    readonly assignmentId: string;
  };
  readonly recordedAt: string;
}

export type UntrustedContentWrapper = (text: string, provenance: UntrustedSourceProvenance) => string;

function isActiveClaim(claim: Claim): claim is ActiveClaim {
  return 'type' in claim && 'trustStatus' in claim;
}

function selectCurrentDecisions(decisions: readonly HandoffDecisionInput[]): HandoffDecisionItem[] {
  const byId = new Map<string, HandoffDecisionItem>();
  for (const raw of decisions) {
    const { updatedAt, ...decisionFields } = raw;
    const parsedDecision = decisionSchema.safeParse(decisionFields);
    if (!parsedDecision.success) {
      throw new MemoryError('INVALID', parsedDecision.error.issues[0]?.message ?? 'Invalid decision');
    }
    const decision = parsedDecision.data;
    const effectiveUpdatedAt = updatedAt ?? decision.recordedAt;
    if (updatedAt !== undefined) {
      compareIsoTimestamps(updatedAt, decision.recordedAt);
    }
    const existing = byId.get(decision.id);
    if (
      !existing
      || decision.revision > existing.decision.revision
      || (decision.revision === existing.decision.revision && compareIsoTimestamps(effectiveUpdatedAt, existing.updatedAt) > 0)
    ) {
      byId.set(decision.id, {
        ref: { id: decision.id, revision: decision.revision },
        updatedAt: effectiveUpdatedAt,
        decision,
      });
    }
  }
  return [...byId.values()].sort((left, right) => {
    const timeCmp = compareIsoTimestamps(right.updatedAt, left.updatedAt);
    if (timeCmp !== 0) return timeCmp;
    return compareStringsLex(left.decision.id, right.decision.id);
  });
}

function selectCurrentClaims(claims: readonly Claim[]): HandoffCanonicalClaim[] {
  const parsedClaims = claims.map(raw => {
    const parsed = claimSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid claim');
    }
    return parsed.data;
  });

  const redactedIds = new Set<string>();
  for (const claim of parsedClaims) {
    if (!isActiveClaim(claim)) redactedIds.add(claim.id);
  }

  const maxConfirmed = new Map<string, number>();
  const maxActive = new Map<string, number>();
  const supersededByConfirmed = new Set<string>();
  const supersededByAny = new Set<string>();

  for (const claim of parsedClaims) {
    if (!isActiveClaim(claim) || redactedIds.has(claim.id)) continue;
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
  for (const claim of parsedClaims) {
    if (!isActiveClaim(claim) || redactedIds.has(claim.id) || claim.trustStatus === 'rejected') continue;
    const key = `${claim.id}:${claim.revision}`;
    if (claim.trustStatus === 'confirmed') {
      if (supersededByConfirmed.has(key) || claim.revision < (maxConfirmed.get(claim.id) ?? claim.revision)) continue;
    } else {
      if (supersededByAny.has(key) || claim.revision !== (maxActive.get(claim.id) ?? claim.revision)) continue;
    }
    surviving.push({ ref: { id: claim.id, revision: claim.revision }, claim });
  }

  return surviving.sort((left, right) => {
    const timeCmp = compareIsoTimestamps(right.claim.recordedAt, left.claim.recordedAt);
    if (timeCmp !== 0) return timeCmp;
    if (right.claim.revision !== left.claim.revision) return right.claim.revision - left.claim.revision;
    return compareStringsLex(left.claim.id, right.claim.id);
  });
}

function selectOpenReviews(reviews: readonly Review[]): Review[] {
  const byId = new Map<string, Review>();
  for (const raw of reviews) {
    const parsed = reviewSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid review');
    }
    const review = parsed.data;
    const existing = byId.get(review.id);
    if (!existing || review.entries.length > existing.entries.length) {
      byId.set(review.id, review);
    }
  }
  const active = [...byId.values()].filter(review => review.state === 'open' || review.state === 'acknowledged');
  return active.sort((left, right) => {
    const leftLatest = left.entries.at(-1)?.recordedAt ?? left.deadline;
    const rightLatest = right.entries.at(-1)?.recordedAt ?? right.deadline;
    const timeCmp = compareIsoTimestamps(rightLatest, leftLatest);
    if (timeCmp !== 0) return timeCmp;
    return compareStringsLex(left.id, right.id);
  });
}

function buildStalePremises(
  openReviews: readonly Review[],
  pendingPremises: readonly PendingPremiseInput[],
): HandoffPremiseChange[] {
  const items = new Map<string, HandoffPremiseChange>();
  for (const review of openReviews) {
    for (const entry of review.entries) {
      const key = `open_review:${review.id}:${entry.triggeringRevision.id}:${entry.triggeringRevision.revision}`;
      items.set(key, {
        source: 'open_review',
        ref: entry.triggeringRevision,
        recordedAt: entry.recordedAt,
        reason: entry.reason,
        decisionId: review.decisionId,
        reviewId: review.id,
      });
    }
  }
  for (const raw of pendingPremises) {
    const claimRef = recordRefSchema.parse(raw.claimRef);
    const evidenceRef = recordRefSchema.parse(raw.evidenceRef);
    compareIsoTimestamps(raw.recordedAt, raw.recordedAt);
    const decisionId = raw.decisionId ? idSchema.parse(raw.decisionId) : undefined;
    const key = `pending_premise:${decisionId ?? ''}:${claimRef.id}:${claimRef.revision}`;
    items.set(key, {
      source: 'pending_premise',
      ref: claimRef,
      evidenceRef,
      recordedAt: raw.recordedAt,
      reason: raw.reason,
      ...(decisionId ? { decisionId } : {}),
      value: raw.value,
      units: raw.units,
    });
  }
  return [...items.values()].sort((left, right) => {
    const timeCmp = compareIsoTimestamps(right.recordedAt, left.recordedAt);
    if (timeCmp !== 0) return timeCmp;
    const idCmp = compareStringsLex(left.ref.id, right.ref.id);
    if (idCmp !== 0) return idCmp;
    return right.ref.revision - left.ref.revision;
  });
}

function normalizeTextItems(
  items: readonly HandoffTextItemInput[],
): HandoffTextItem[] {
  const normalized: HandoffTextItem[] = [];
  for (const item of items) {
    const scope = scopeSchema.parse(item.scope);
    const ref = recordRefSchema.parse(item.ref);
    if (typeof item.text !== 'string' || item.text.trim().length === 0) {
      throw new MemoryError('INVALID', 'Handoff text item must be nonempty');
    }
    if (item.recordedAt !== undefined) compareIsoTimestamps(item.recordedAt, item.recordedAt);
    normalized.push({
      text: item.text,
      ref,
      scope,
      ...(item.recordedAt !== undefined ? { recordedAt: item.recordedAt } : {}),
      ...(item.author !== undefined ? { author: item.author } : {}),
    });
  }
  return normalized;
}

function sortTextItems(items: readonly HandoffTextItem[]): HandoffTextItem[] {
  const byKey = new Map<string, HandoffTextItem>();
  for (const item of items) {
    byKey.set(`${item.ref.id}:${item.ref.revision}:${item.text}`, item);
  }
  return [...byKey.values()].sort((left, right) => {
    if (left.recordedAt && right.recordedAt) {
      const timeCmp = compareIsoTimestamps(right.recordedAt, left.recordedAt);
      if (timeCmp !== 0) return timeCmp;
    } else if (left.recordedAt || right.recordedAt) {
      return right.recordedAt ? 1 : -1;
    }
    const idCmp = compareStringsLex(left.ref.id, right.ref.id);
    if (idCmp !== 0) return idCmp;
    if (right.ref.revision !== left.ref.revision) return right.ref.revision - left.ref.revision;
    return compareStringsLex(left.text, right.text);
  });
}

function sortWorkLog(entries: readonly WorkLogEntry[]): WorkLogEntry[] {
  const byId = new Map<string, WorkLogEntry>();
  for (const raw of entries) {
    const parsed = workLogEntrySchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid work log entry');
    }
    byId.set(parsed.data.id, parsed.data);
  }
  return [...byId.values()].sort((left, right) => {
    const timeCmp = compareIsoTimestamps(right.recordedAt, left.recordedAt);
    if (timeCmp !== 0) return timeCmp;
    return compareStringsLex(left.id, right.id);
  });
}

/**
 * Build a deterministic, scope-verified handoff view for one project from canonical records.
 * Current facts, decisions, reviews, and work logs come strictly from canonical inputs
 * (never from cached projections), while `pendingUpdate` signals projection lag.
 */
export function buildHandoff(input: ScopeFilteredHandoffInput): HandoffView {
  if (!input || input.scopeFiltered !== true) {
    throw new MemoryError('INVALID', 'Scope-filtered handoff input is required');
  }
  const projectScope = parseProjectScope(input.projectScope);

  const parsedRawDecisions = (input.decisions ?? []).map(raw => {
    const { updatedAt: _u, ...rest } = raw;
    const parsed = decisionSchema.safeParse(rest);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid decision');
    }
    return parsed.data;
  });
  const parsedRawClaims = (input.claims ?? []).map(raw => {
    const parsed = claimSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid claim');
    }
    return parsed.data;
  });
  const parsedRawReviews = (input.reviews ?? []).map(raw => {
    const parsed = reviewSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', parsed.error.issues[0]?.message ?? 'Invalid review');
    }
    return parsed.data;
  });

  const decisions = selectCurrentDecisions(input.decisions ?? []);
  const currentClaims = selectCurrentClaims(parsedRawClaims);
  const openReviews = selectOpenReviews(parsedRawReviews);
  const pendingPremises = input.pendingPremises ?? [];
  const explicitQuestions = normalizeTextItems(input.openQuestions ?? []);
  const explicitOpenWork = normalizeTextItems(input.openWork ?? []);
  const workLog = sortWorkLog(input.workLog ?? []);

  // Reject any foreign/ungrantable scope across ALL raw records (even closed/redacted/superseded ones).
  resolveNarrowestScope(
    projectScope,
    [
      ...parsedRawDecisions.map(item => item.scope),
      ...parsedRawClaims.map(item => item.scope),
      ...parsedRawReviews.map(item => item.scope),
      ...pendingPremises.map(item => item.scope),
      ...explicitQuestions.map(item => item.scope),
      ...explicitOpenWork.map(item => item.scope),
      ...workLog.map(item => item.scope),
    ],
    input.allowedScopes,
  );

  for (const entry of workLog) {
    if (!containsScope(entry.scope, projectScope) || entry.projectId !== projectScope.projectId) {
      throw new MemoryError('NOT_FOUND', 'Permission denied');
    }
  }

  const contributingItemScopes: Scope[] = [
    ...decisions.map(item => item.decision.scope),
    ...currentClaims.map(item => item.claim.scope),
    ...openReviews.map(review => review.scope),
    ...pendingPremises.map(premise => premise.scope),
    ...explicitQuestions.map(q => q.scope),
    ...explicitOpenWork.map(w => w.scope),
    ...workLog.map(entry => entry.scope),
  ];

  const { viewScope, contributingScopes } = resolveNarrowestScope(
    projectScope,
    contributingItemScopes,
    input.allowedScopes,
  );

  const stalePremises = buildStalePremises(openReviews, pendingPremises);
  const openQuestions = sortTextItems(explicitQuestions);

  const workLogOpenItems: HandoffTextItem[] = workLog.flatMap(entry =>
    entry.open.map(text => ({
      text,
      ref: entry.referencedRecords[0] ?? { id: entry.id, revision: 1 },
      scope: entry.scope,
      recordedAt: entry.recordedAt,
      ...(entry.author ? { author: entry.author } : {}),
    })),
  );
  const openWork = sortTextItems([...explicitOpenWork, ...workLogOpenItems]);

  let pendingUpdate = false;
  let staleRecordRefs: RecordRef[] = [];
  let pendingUpdateReason: string | undefined;
  if (typeof input.pendingUpdate === 'boolean') {
    pendingUpdate = input.pendingUpdate;
  } else if (input.pendingUpdate) {
    staleRecordRefs = normalizeAndSortRecordRefs(input.pendingUpdate.staleRecordRefs ?? []);
    pendingUpdate = input.pendingUpdate.pending ?? staleRecordRefs.length > 0;
    pendingUpdateReason = input.pendingUpdate.reason;
  }

  return {
    scope: viewScope,
    contributingScopes,
    decisions,
    currentClaims,
    openReviews,
    stalePremises,
    openQuestions,
    openWork,
    workLog,
    pendingUpdate,
    staleRecordRefs,
    ...(pendingUpdateReason !== undefined ? { pendingUpdateReason } : {}),
  };
}

/** Project a `HandoffView` onto the strict `@nmm/contracts` `HandoffResult` contract. */
export function toHandoffResult(view: HandoffView): HandoffResult {
  return handoffResultSchema.parse({
    decisions: view.decisions.map(item => item.decision),
    stalePremises: normalizeAndSortRecordRefs(view.stalePremises.map(item => item.ref)),
    openQuestions: view.openQuestions.map(item => item.text),
    openWork: view.openWork.map(item => item.text),
    workLog: view.workLog,
    pendingUpdate: view.pendingUpdate,
  });
}

function makeProvenance(
  id: string,
  revision: number,
  scope: Scope,
  sourceKind: string,
  kind: 'agent' | 'person' | 'system',
  subject: string,
  assignmentId: string,
  recordedAt: string,
): UntrustedSourceProvenance {
  return {
    id,
    revision,
    scope,
    sourceKind,
    author: { kind, subject: subject || 'system', assignmentId },
    recordedAt,
  };
}

/**
 * Deterministically render a `HandoffView` as plain text for agents, placing every
 * provider-supplied free-text field inside `wrapUntrustedContent(...)`.
 */
export function renderHandoffPlainText(
  view: HandoffView,
  wrapUntrustedContent: UntrustedContentWrapper,
): string {
  if (typeof wrapUntrustedContent !== 'function') {
    throw new MemoryError('INVALID', 'wrapUntrustedContent function is required');
  }
  const sections: string[] = [];
  const scopeLabel = view.scope.level === 'project'
    ? `project:${view.scope.projectId}`
    : view.scope.level === 'team'
      ? `team:${view.scope.teamId}`
      : `company:${view.scope.companyId}`;

  sections.push(`# Project Handoff (${scopeLabel})`);
  if (view.pendingUpdate) {
    const staleList = view.staleRecordRefs.map(ref => `${ref.id}@${ref.revision}`).join(', ');
    const staleMeta = staleList ? ` staleRefs=[${staleList}]` : '';
    sections.push(`PENDING UPDATE: projection rebuild in progress${staleMeta}; values below come from canonical records.`);
  }

  if (view.decisions.length > 0) {
    const lines = ['## Decisions'];
    for (const item of view.decisions) {
      const d = item.decision;
      lines.push(`Decision ${d.id}@${d.revision} updatedAt=${item.updatedAt}`);
      lines.push(wrapUntrustedContent(
        JSON.stringify({ status: d.status, owner: d.owner, action: d.action, alternatives: d.alternatives }),
        makeProvenance(d.id, d.revision, d.scope, 'decision', 'person', d.owner, d.id, d.recordedAt),
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (view.currentClaims.length > 0) {
    const lines = ['## Current Canonical Claims'];
    for (const { claim } of view.currentClaims) {
      const ev: EvidenceRef = claim.evidence;
      lines.push(
        `Claim ${claim.id}@${claim.revision} type=${claim.type} trustStatus=${claim.trustStatus} conflicted=${claim.conflicted} evidence=${ev.id}@${ev.revision} recordedAt=${claim.recordedAt}`,
      );
      lines.push(wrapUntrustedContent(
        JSON.stringify({ metric: claim.metric, subject: claim.subject, value: claim.value, units: claim.units, locator: ev.locator }),
        makeProvenance(claim.id, claim.revision, claim.scope, 'claim', claim.author.kind, claim.author.subject, claim.author.assignmentId, claim.recordedAt),
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (view.openReviews.length > 0) {
    const lines = ['## Open Reviews'];
    for (const review of view.openReviews) {
      lines.push(`Review ${review.id} decision=${review.decisionId} state=${review.state} escalation=${review.escalationLevel} deadline=${review.deadline}`);
      const recordedAt = review.entries.at(-1)?.recordedAt ?? review.deadline;
      lines.push(wrapUntrustedContent(
        JSON.stringify({ owner: review.owner, entries: review.entries }),
        makeProvenance(review.id, Math.max(1, review.entries.length), review.scope, 'review', 'system', review.owner, review.decisionId, recordedAt),
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (view.stalePremises.length > 0) {
    const lines = ['## Changed or Stale Premises'];
    for (const premise of view.stalePremises) {
      lines.push(`Premise [${premise.source}] ref=${premise.ref.id}@${premise.ref.revision} recordedAt=${premise.recordedAt}${premise.decisionId ? ` decision=${premise.decisionId}` : ''}`);
      lines.push(wrapUntrustedContent(
        JSON.stringify({
          reason: premise.reason,
          ...(premise.value !== undefined ? { value: premise.value } : {}),
          ...(premise.units !== undefined ? { units: premise.units } : {}),
        }),
        makeProvenance(premise.ref.id, premise.ref.revision, view.scope, 'premise_change', 'system', 'decision-review', premise.decisionId ?? premise.ref.id, premise.recordedAt),
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (view.openQuestions.length > 0) {
    const lines = ['## Open Questions'];
    for (const question of view.openQuestions) {
      lines.push(`Question ref=${question.ref.id}@${question.ref.revision}${question.recordedAt ? ` recordedAt=${question.recordedAt}` : ''}`);
      lines.push(wrapUntrustedContent(
        question.text,
        makeProvenance(question.ref.id, question.ref.revision, question.scope, 'open_question', 'person', question.author ?? 'questioner', question.ref.id, question.recordedAt ?? '1970-01-01T00:00:00Z'),
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (view.openWork.length > 0) {
    const lines = ['## Open Work'];
    for (const work of view.openWork) {
      lines.push(`OpenWork ref=${work.ref.id}@${work.ref.revision}${work.recordedAt ? ` recordedAt=${work.recordedAt}` : ''}`);
      lines.push(wrapUntrustedContent(
        work.text,
        makeProvenance(work.ref.id, work.ref.revision, work.scope, 'open_work', 'agent', work.author ?? 'worker', work.ref.id, work.recordedAt ?? '1970-01-01T00:00:00Z'),
      ));
    }
    sections.push(lines.join('\n'));
  }

  if (view.workLog.length > 0) {
    const lines = ['## Recent Work Log'];
    for (const entry of view.workLog) {
      const refs = entry.referencedRecords.map(ref => `${ref.id}@${ref.revision}`).join(', ');
      lines.push(`WorkLog ${entry.id} assignment=${entry.assignmentId} recordedAt=${entry.recordedAt} refs=[${refs}]`);
      lines.push(wrapUntrustedContent(
        JSON.stringify({
          ...(entry.author !== undefined ? { author: entry.author } : {}),
          done: entry.done,
          open: entry.open,
          nextSessionNotes: entry.nextSessionNotes,
        }),
        makeProvenance(entry.id, 1, entry.scope, 'work_log', 'agent', entry.author ?? entry.assignmentId, entry.assignmentId, entry.recordedAt),
      ));
    }
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n');
}
