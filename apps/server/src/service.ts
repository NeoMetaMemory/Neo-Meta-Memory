import {
  captureRequestSchema, citeRequestSchema, confirmClaimRequestSchema, correctRequestSchema, handoffRequestSchema, idSchema, listReviewsRequestSchema,
  MemoryError, recallRequestSchema, recordDecisionRequestSchema, recordWorkRequestSchema, scopeSchema,
  updateReviewRequestSchema,
} from '@nmm/contracts';
import type {
  ActiveClaim, AsOf, Assignment, ClaimVerdict, Condition, CaptureInput, CaptureResult, Decision, DecisionInput, EvidenceRef, HandoffResult,
  JsonValue, ListedPendingPremise, ListReviewsResult, OperationContext, PendingPremiseNotice, RecallResult, RetrievalQuery, Review, ReviewAction, ReviewedClaimView, ReviewFilter, Scope, SourceRevision,
  WorkInput, WorkLogEntry,
} from '@nmm/contracts';
import type { CiteOutput, RecallOutput } from './outputs.js';
import { countTokens, providerBudget } from './tokens.js';

export type ServerOperationName =
  | 'capture'
  | 'recall'
  | 'cite'
  | 'recordWork'
  | 'correct'
  | 'recordDecision'
  | 'handoff'
  | 'listReviews'
  | 'updateReview'
  | 'confirmClaim';

type AuthOperation = Assignment['operations'][number];

/** Assignment operations that authorize each server operation. Any one of them is enough to authenticate a caller. */
export const OPERATION_GRANTS: Readonly<Record<ServerOperationName, readonly AuthOperation[]>> = Object.freeze({
  capture: ['capture', 'correct'],
  recall: ['read'],
  cite: ['read'],
  recordWork: ['record_work'],
  correct: ['correct'],
  recordDecision: ['decide'],
  handoff: ['read'],
  listReviews: ['review'],
  updateReview: ['review'],
  confirmClaim: ['review'],
});

export interface MemoryHost {
  capture(context: OperationContext, input: CaptureInput): Promise<CaptureResult>;
  cite(context: OperationContext, evidenceRef: EvidenceRef, asOf?: AsOf): Promise<SourceRevision>;
  recall(context: OperationContext, query: RetrievalQuery): Promise<RecallResult>;
  recordWork(context: OperationContext, projectId: string, entry: WorkInput): Promise<WorkLogEntry>;
  handoff(context: OperationContext, projectId: string): Promise<HandoffResult>;
  recordDecision(context: OperationContext, decision: DecisionInput): Promise<Decision>;
  listReviews(context: OperationContext, filter?: ReviewFilter): Promise<Review[]>;
  listPendingPremises(context: OperationContext, filter?: ReviewFilter): Promise<PendingPremiseNotice[]>;
  updateReview(context: OperationContext, reviewId: string, action: ReviewAction): Promise<Review>;
  confirmClaim(context: OperationContext, claimId: string, verdict: ClaimVerdict): Promise<ActiveClaim>;
}

export interface TokenAuthorizer {
  /** Verify the token for an operation on exactly the named scope. */
  verify(token: string, operation: AuthOperation, scope: Scope): Promise<Assignment>;
  /** Verify the token for an operation on the verified token's own project scope, which is returned. */
  verifyOwnScope(token: string, operation: AuthOperation): Promise<{ readonly assignment: Assignment; readonly scope: Scope }>;
}

export interface ScopeInitializer {
  ensureScope(scope: Scope): void;
  ensureCompany(companyId: string): Promise<void>;
}

/** Provenance the untrusted formatter needs; a stored source revision satisfies it. */
export type UntrustedSource = Pick<SourceRevision, 'id' | 'scope' | 'sourceKind'> & Partial<Pick<SourceRevision, 'revision' | 'author' | 'recordedAt'>>;
export type UntrustedFormatter = (text: string, source: UntrustedSource) => string;
/** True if the text is empty or consists solely of blocks produced by the untrusted formatter. */
export type WrappedContextCheck = (text: string) => boolean;

/** Roles that confer a person's authorship; the same set storage uses to decide who may confirm a claim. */
const PERSON_ROLES: readonly string[] = ['human', 'person'];
const PERSON_ONLY_OPERATIONS: ReadonlySet<ServerOperationName> = new Set(['confirmClaim']);

function rawScopeOf(input: unknown): unknown {
  if (input && typeof input === 'object' && !Array.isArray(input) && 'scope' in input) {
    return (input as { scope?: unknown }).scope;
  }
  return undefined;
}

function rawProjectOf(input: unknown): unknown {
  if (input && typeof input === 'object' && !Array.isArray(input) && 'projectId' in input) {
    return (input as { projectId?: unknown }).projectId;
  }
  return undefined;
}

function hasPrevious(input: unknown): boolean {
  return Boolean(input && typeof input === 'object' && !Array.isArray(input) && 'previous' in input && (input as { previous?: unknown }).previous !== undefined);
}

export class MemoryService {
  private closed = false;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly host: MemoryHost,
    private readonly authorizer: TokenAuthorizer,
    private readonly initializer: ScopeInitializer,
    private readonly formatUntrusted: UntrustedFormatter,
    private readonly isWrapped: WrappedContextCheck,
  ) {}

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    return work.finally(() => {
      this.inFlight.delete(work);
    });
  }

  async drain(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.inFlight]);
  }

  /**
   * True if the bearer token verifies for the operation on its own project scope. Never throws and returns
   * nothing about why a token failed. Transports use it to decide how much a caller may learn from a
   * malformed request.
   */
  async authenticates(token: string | undefined, operation: ServerOperationName): Promise<boolean> {
    if (this.closed || typeof token !== 'string' || !token.trim()) return false;
    for (const grant of OPERATION_GRANTS[operation]) {
      try {
        const { assignment } = await this.authorizer.verifyOwnScope(token.trim(), grant);
        if (PERSON_ONLY_OPERATIONS.has(operation) && !PERSON_ROLES.includes(assignment.role)) continue;
        return true;
      } catch {
        // Try the next grant; every failure is the same answer.
      }
    }
    return false;
  }

  /**
   * Verify the assignment and derive the scope before anything is read or written.
   * A scope named by the request is always the scope that is verified and used. Without one, the verified
   * token's own project scope is used. A project named by the request is verified as a read scope for exactly
   * that project.
   */
  private async authorize(
    token: string | undefined,
    operation: AuthOperation,
    rawInput: unknown,
    namedProject?: unknown,
  ): Promise<{ assignment: Assignment; scope: Scope }> {
    if (this.closed) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Server is shutting down');
    if (typeof token !== 'string' || !token.trim()) {
      throw new MemoryError('NOT_FOUND');
    }
    const bearer = token.trim();
    const rawScope = rawScopeOf(rawInput);
    if (rawScope !== undefined) {
      const parsed = scopeSchema.safeParse(rawScope);
      if (!parsed.success) {
        // An unauthenticated caller must still see NOT_FOUND, never a validation error.
        await this.authorizer.verifyOwnScope(bearer, operation);
        throw new MemoryError('INVALID', 'Invalid scope');
      }
      const assignment = await this.authorizer.verify(bearer, operation, parsed.data);
      if (namedProject !== undefined) this.requireNamedProject(parsed.data, namedProject);
      return { assignment, scope: parsed.data };
    }

    const own = await this.authorizer.verifyOwnScope(bearer, operation);
    if (namedProject === undefined) return { assignment: own.assignment, scope: own.scope };

    const projectId = this.parseProjectId(namedProject);
    if (own.scope.level === 'project' && own.scope.projectId === projectId) {
      return { assignment: own.assignment, scope: own.scope };
    }
    const target = (own.assignment.readScopes ?? []).find(scope => scope.level === 'project' && scope.projectId === projectId);
    if (!target) throw new MemoryError('NOT_FOUND');
    const assignment = await this.authorizer.verify(bearer, operation, target);
    return { assignment, scope: target };
  }

  /** Grant and person check, before anything in the request body is read. Every failure is the same answer. */
  private async requirePerson(token: string | undefined): Promise<void> {
    if (this.closed) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Server is shutting down');
    if (typeof token !== 'string' || !token.trim()) throw new MemoryError('NOT_FOUND');
    const { assignment } = await this.authorizer.verifyOwnScope(token.trim(), 'review');
    if (!PERSON_ROLES.includes(assignment.role)) throw new MemoryError('NOT_FOUND');
  }

  private parseProjectId(value: unknown): string {
    const parsed = idSchema.safeParse(value);
    if (!parsed.success) throw new MemoryError('INVALID', 'Invalid project identifier');
    return parsed.data;
  }

  private requireNamedProject(scope: Scope, namedProject: unknown): void {
    const projectId = this.parseProjectId(namedProject);
    if (scope.level !== 'project' || scope.projectId !== projectId) throw new MemoryError('NOT_FOUND');
  }

  /** Source text is only ever returned inside the untrusted wrapper, including redaction reasons. */
  private renderCite(source: SourceRevision): CiteOutput {
    const base = {
      id: source.id,
      revision: source.revision,
      scope: source.scope,
      recordedAt: source.recordedAt,
      hash: source.hash,
      ...(source.predecessor !== undefined ? { predecessor: source.predecessor } : {}),
    };
    if (source.tombstone) {
      const { redactedBy, redactedAt, reason } = source.tombstone;
      return {
        ...base,
        contentKind: 'tombstone',
        text: this.formatUntrusted(`Redacted by ${redactedBy} at ${redactedAt}: ${reason}`, source),
      };
    }
    if (source.payload !== undefined) {
      const text = typeof source.payload === 'string' ? source.payload : JSON.stringify(source.payload);
      return { ...base, contentKind: 'payload', text: this.formatUntrusted(text, source) };
    }
    if (source.attachment) {
      const text = `Attachment ${source.attachment.reference} (hash: ${source.attachment.hash})`;
      return { ...base, contentKind: 'attachment', text: this.formatUntrusted(text, source) };
    }
    throw new MemoryError('PROVIDER_UNAVAILABLE', 'Source has no content');
  }

  /**
   * The recalled context is what the model reads, so it is returned exactly as counted against the budget.
   * It must consist solely of untrusted-source blocks; anything else is a provider fault and fails closed.
   * Card text and claim values are source-derived and never leave through the structured fields.
   */
  private renderRecall(result: RecallResult): RecallOutput {
    if (!this.isWrapped(result.context)) {
      throw new MemoryError('PROVIDER_UNAVAILABLE', 'Recall context is not wrapped as untrusted data');
    }
    return {
      text: result.context,
      tokensUsed: result.tokensUsed,
      cards: result.cards.map(card => ({
        evidenceRefs: card.evidenceRefs,
        ...(card.overviewRef !== undefined ? { overviewRef: card.overviewRef } : {}),
      })),
      omittedRefs: result.omittedRefs,
      credentials: result.credentials,
    };
  }

  private renderCondition(condition: Condition, wrap: (text: string) => string): Condition {
    return { ...condition, value: typeof condition.value === 'string' ? wrap(condition.value) : condition.value };
  }

  private renderDecision(decision: Decision): Decision {
    const wrap = (text: string) => this.formatUntrusted(text, { id: decision.id, revision: decision.revision,
      scope: decision.scope, sourceKind: 'decision', recordedAt: decision.recordedAt });
    return { ...decision, action: wrap(decision.action),
      alternatives: decision.alternatives.map(wrap),
      ...(decision.condition ? { condition: this.renderCondition(decision.condition, wrap) } : {}) };
  }

  private renderReview(review: Review): Review {
    const wrap = (text: string) => this.formatUntrusted(text, { id: review.id, scope: review.scope, sourceKind: 'review' });
    // A reassignment points at its own review, not at a source, so it carries no source provenance of its own.
    return { ...review, entries: review.entries.map(entry => entry.reassignment
      ? { ...entry, reason: wrap(entry.reason),
        reassignment: { from: wrap(entry.reassignment.from), to: wrap(entry.reassignment.to), by: wrap(entry.reassignment.by) } }
      : { ...entry,
        reason: this.formatUntrusted(entry.reason, { ...entry.triggeringRevision, scope: review.scope,
          sourceKind: 'review_trigger', recordedAt: entry.recordedAt }) }),
      ...(review.condition ? { condition: this.renderCondition(review.condition, wrap) } : {}),
      ...(review.supersededReason !== undefined ? { supersededReason: wrap(review.supersededReason) } : {}) };
  }

  private renderJsonStrings(value: JsonValue, wrap: (text: string) => string): JsonValue {
    if (typeof value === 'string') return wrap(value);
    if (Array.isArray(value)) return value.map(item => this.renderJsonStrings(item, wrap));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.renderJsonStrings(v, wrap)]));
    }
    return value;
  }

  /** Values are source-derived, so they leave only for a caller who also holds `read` for the scope. */
  private async canReadValues(token: string | undefined, scope: Scope): Promise<boolean> {
    if (typeof token !== 'string' || !token.trim()) return false;
    try {
      await this.authorizer.verify(token.trim(), 'read', scope);
      return true;
    } catch {
      return false;
    }
  }

  private renderPendingPremise(premise: PendingPremiseNotice, withValue: boolean): ListedPendingPremise {
    const { value, ...refs } = premise;
    if (!withValue) return refs;
    const wrap = (text: string) => this.formatUntrusted(text, {
      ...premise.claimRef, scope: premise.scope, sourceKind: 'pending_premise', recordedAt: premise.recordedAt,
    });
    return { ...refs, value: this.renderJsonStrings(value, wrap) };
  }

  private renderClaim(claim: ActiveClaim, withValue: boolean): ReviewedClaimView {
    const { value, ...rest } = claim;
    const wrap = (text: string) => this.formatUntrusted(text, {
      id: claim.evidence.id, revision: claim.evidence.revision, scope: claim.scope,
      sourceKind: 'claim', recordedAt: claim.recordedAt,
    });
    // The metric, subject and locator come from the source, so they are wrapped whether or not the value is shown.
    const refs = { ...rest, metric: wrap(claim.metric), subject: wrap(claim.subject),
      evidence: { ...claim.evidence, locator: wrap(claim.evidence.locator) } };
    if (!withValue) return refs;
    return { ...refs, value: this.renderJsonStrings(value, wrap) };
  }

  private renderWork(entry: WorkLogEntry): WorkLogEntry {
    const wrap = (text: string) => this.formatUntrusted(text, { id: entry.id, revision: 1, scope: entry.scope,
      sourceKind: 'work_log', recordedAt: entry.recordedAt });
    return { ...entry, ...(entry.author !== undefined ? { author: wrap(entry.author) } : {}),
      done: entry.done.map(wrap), open: entry.open.map(wrap), nextSessionNotes: entry.nextSessionNotes.map(wrap) };
  }

  async capture(token: string | undefined, rawInput: unknown): Promise<CaptureResult> {
    return this.track((async () => {
      const authOp = hasPrevious(rawInput) ? 'correct' : 'capture';
      const { assignment, scope } = await this.authorize(token, authOp, rawInput);
      const parsed = captureRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid capture request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const input: CaptureInput = {
        sourceKind: parsed.data.sourceKind,
        payload: parsed.data.payload,
        requestKey: parsed.data.requestKey,
        ...(parsed.data.previous !== undefined ? { previous: parsed.data.previous } : {}),
      };
      return this.host.capture({ assignment, scope }, input);
    })());
  }

  async correct(token: string | undefined, rawInput: unknown): Promise<CaptureResult> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'correct', rawInput);
      const parsed = correctRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid correction request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const input: CaptureInput = {
        sourceKind: parsed.data.sourceKind,
        payload: parsed.data.payload,
        requestKey: parsed.data.requestKey,
        previous: parsed.data.previous,
      };
      return this.host.capture({ assignment, scope }, input);
    })());
  }

  async cite(token: string | undefined, rawInput: unknown): Promise<CiteOutput> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'read', rawInput);
      const parsed = citeRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid cite request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const cleanAsOf: AsOf | undefined = parsed.data.asOf
        ? {
            ...(parsed.data.asOf.validPeriod !== undefined ? { validPeriod: parsed.data.asOf.validPeriod } : {}),
            ...(parsed.data.asOf.recordedAt !== undefined ? { recordedAt: parsed.data.asOf.recordedAt } : {}),
          }
        : undefined;
      const source = await this.host.cite({ assignment, scope }, parsed.data.evidenceRef, cleanAsOf);
      return this.renderCite(source);
    })());
  }

  async recall(token: string | undefined, rawInput: unknown): Promise<RecallOutput> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'read', rawInput);
      const parsed = recallRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid recall request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const budget = Math.min(parsed.data.tokenBudget ?? assignment.tokenBudget, assignment.tokenBudget);
      // The server counts with a safety margin, so providers get the budget that margin leaves them.
      const allowance = providerBudget(budget);
      const result = await this.host.recall({ assignment, scope }, { task: parsed.data.task, tokenBudget: allowance });
      // A provider counts raw tokens against `allowance`; the server re-counts the context with its margin against `budget`.
      if (result.tokensUsed > allowance || countTokens(result.context) > budget) {
        throw new MemoryError('BUDGET_EXCEEDED', 'Recall output exceeded assignment token budget');
      }
      return this.renderRecall(result);
    })());
  }

  async recordWork(token: string | undefined, rawInput: unknown): Promise<WorkLogEntry> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'record_work', rawInput);
      const parsed = recordWorkRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid work log request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const projectId = parsed.data.projectId ?? assignment.projectId;
      const entry: WorkInput = {
        ...(parsed.data.requestKey === undefined ? {} : { requestKey: parsed.data.requestKey }),
        done: parsed.data.done,
        open: parsed.data.open,
        nextSessionNotes: parsed.data.nextSessionNotes,
        referencedRecords: parsed.data.referencedRecords,
      };
      return this.renderWork(await this.host.recordWork({ assignment, scope }, projectId, entry));
    })());
  }

  async handoff(token: string | undefined, rawInput: unknown): Promise<HandoffResult> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'read', rawInput, rawProjectOf(rawInput));
      const parsed = handoffRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid handoff request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const projectId = parsed.data.projectId ?? (scope.level === 'project' ? scope.projectId : assignment.projectId);
      const result = await this.host.handoff({ assignment, scope }, projectId);
      if (![...result.openQuestions, ...result.openWork].every(text => text.length > 0 && this.isWrapped(text))) {
        throw new MemoryError('PROVIDER_UNAVAILABLE', 'Handoff text is not wrapped as untrusted data');
      }
      return { ...result, decisions: result.decisions.map(decision => this.renderDecision(decision)),
        openReviews: result.openReviews.map(review => 'entries' in review ? this.renderReview(review) : review),
        ...(result.recentChanges !== undefined ? { recentChanges: result.recentChanges.map(review => this.renderReview(review)) } : {}),
        workLog: result.workLog.map(entry => this.renderWork(entry)) };
    })());
  }

  async recordDecision(token: string | undefined, rawInput: unknown): Promise<Decision> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'decide', rawInput);
      const parsed = recordDecisionRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid decision request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const decision: DecisionInput = {
        owner: parsed.data.owner,
        evidenceRefs: parsed.data.evidenceRefs,
        alternatives: parsed.data.alternatives,
        action: parsed.data.action,
        ...(parsed.data.condition !== undefined ? { condition: parsed.data.condition } : {}),
      };
      return this.renderDecision(await this.host.recordDecision({ assignment, scope }, decision));
    })());
  }

  async listReviews(token: string | undefined, rawInput: { includePendingPremises: true; [key: string]: unknown }): Promise<ListReviewsResult>;
  async listReviews(token: string | undefined, rawInput?: unknown): Promise<Review[]>;
  async listReviews(token: string | undefined, rawInput: unknown): Promise<Review[] | ListReviewsResult> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'review', rawInput);
      const parsed = listReviewsRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid listReviews request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const filter: ReviewFilter = {
        ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
        ...(parsed.data.owner !== undefined ? { owner: parsed.data.owner } : {}),
        ...(parsed.data.escalationLevel !== undefined ? { escalationLevel: parsed.data.escalationLevel } : {}),
      };
      if (parsed.data.includePendingPremises) {
        const [reviews, pendingPremises, withValue] = await Promise.all([
          this.host.listReviews({ assignment, scope }, filter),
          this.host.listPendingPremises({ assignment, scope }, filter),
          this.canReadValues(token, scope),
        ]);
        return {
          reviews: reviews.map(review => this.renderReview(review)),
          pendingPremises: pendingPremises.map(premise => this.renderPendingPremise(premise, withValue)),
        };
      }
      return (await this.host.listReviews({ assignment, scope }, filter)).map(review => this.renderReview(review));
    })());
  }

  async updateReview(token: string | undefined, rawInput: unknown): Promise<Review> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'review', rawInput);
      const parsed = updateReviewRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid updateReview request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      return this.renderReview(await this.host.updateReview({ assignment, scope }, parsed.data.reviewId, parsed.data.action));
    })());
  }

  async confirmClaim(token: string | undefined, rawInput: unknown): Promise<ReviewedClaimView> {
    return this.track((async () => {
      // Only a person may confirm, so a caller who is not one learns nothing about the body, valid or not.
      await this.requirePerson(token);
      const { assignment, scope } = await this.authorize(token, 'review', rawInput);
      const parsed = confirmClaimRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid confirmClaim request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const claim = await this.host.confirmClaim({ assignment, scope }, parsed.data.claimId, parsed.data.verdict);
      return this.renderClaim(claim, await this.canReadValues(token, scope));
    })());
  }
}
