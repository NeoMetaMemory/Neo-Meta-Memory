import {
  captureRequestSchema, citeRequestSchema, correctRequestSchema, handoffRequestSchema, listReviewsRequestSchema,
  MemoryError, recallRequestSchema, recordDecisionRequestSchema, recordWorkRequestSchema, scopeSchema,
  updateReviewRequestSchema,
} from '@nmm/contracts';
import type {
  AsOf, Assignment, CaptureInput, CaptureResult, Decision, DecisionInput, EvidenceRef, HandoffResult,
  OperationContext, RecallResult, RetrievalQuery, Review, ReviewAction, ReviewFilter, Scope, SourceRevision,
  WorkInput, WorkLogEntry,
} from '@nmm/contracts';
import { countTokens } from './tokens.js';

export type ServerOperationName =
  | 'capture'
  | 'recall'
  | 'cite'
  | 'recordWork'
  | 'correct'
  | 'recordDecision'
  | 'handoff'
  | 'listReviews'
  | 'updateReview';

export interface MemoryHost {
  capture(context: OperationContext, input: CaptureInput): Promise<CaptureResult>;
  cite(context: OperationContext, evidenceRef: EvidenceRef, asOf?: AsOf): Promise<SourceRevision>;
  recall(context: OperationContext, query: RetrievalQuery): Promise<RecallResult>;
  recordWork(context: OperationContext, projectId: string, entry: WorkInput): Promise<WorkLogEntry>;
  handoff(context: OperationContext, projectId: string): Promise<HandoffResult>;
  recordDecision(context: OperationContext, decision: DecisionInput): Promise<Decision>;
  listReviews(context: OperationContext, filter?: ReviewFilter): Promise<Review[]>;
  updateReview(context: OperationContext, reviewId: string, action: ReviewAction): Promise<Review>;
}

export interface TokenAuthorizer {
  verify(token: string, operation: Assignment['operations'][number], scope: Scope): Promise<Assignment>;
  scopeHint(token: string): Scope | undefined;
}

export interface ScopeInitializer {
  ensureScope(scope: Scope): void;
  ensureCompany(companyId: string): Promise<void>;
}

export type UntrustedFormatter = (text: string, source: SourceRevision) => string;

const FALLBACK_SCOPE: Scope = {
  level: 'company',
  companyId: '00000000-0000-4000-8000-000000000000',
};

function rawScopeOf(input: unknown): unknown {
  if (input && typeof input === 'object' && !Array.isArray(input) && 'scope' in input) {
    return (input as { scope?: unknown }).scope;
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

  private async authorize(
    token: string | undefined,
    operation: Assignment['operations'][number],
    rawInput: unknown,
  ): Promise<{ assignment: Assignment; scope: Scope }> {
    if (this.closed) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Server is shutting down');
    if (typeof token !== 'string' || !token.trim()) {
      throw new MemoryError('NOT_FOUND');
    }
    const bearer = token.trim();
    const rawScope = rawScopeOf(rawInput);
    const parsedScope = rawScope !== undefined ? scopeSchema.safeParse(rawScope) : undefined;
    const candidateScope = parsedScope?.success
      ? parsedScope.data
      : (this.authorizer.scopeHint(bearer) ?? FALLBACK_SCOPE);
    const assignment = await this.authorizer.verify(bearer, operation, candidateScope);
    if (parsedScope && !parsedScope.success) {
      throw new MemoryError('INVALID', 'Invalid scope');
    }
    return { assignment, scope: candidateScope };
  }

  renderSourceText(source: SourceRevision): string {
    if (source.tombstone) {
      return `[redacted ${source.id}@${source.revision}: ${source.tombstone.reason}]`;
    }
    if (source.payload !== undefined) {
      const text = typeof source.payload === 'string' ? source.payload : JSON.stringify(source.payload);
      return this.formatUntrusted(text, source);
    }
    if (source.attachment) {
      const text = `Attachment ${source.attachment.reference} (hash: ${source.attachment.hash})`;
      return this.formatUntrusted(text, source);
    }
    return '';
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

  async cite(token: string | undefined, rawInput: unknown): Promise<SourceRevision> {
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
      return this.host.cite({ assignment, scope }, parsed.data.evidenceRef, cleanAsOf);
    })());
  }

  async recall(token: string | undefined, rawInput: unknown): Promise<RecallResult> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'read', rawInput);
      const parsed = recallRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid recall request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const budget = Math.min(parsed.data.tokenBudget ?? assignment.tokenBudget, assignment.tokenBudget);
      const result = await this.host.recall({ assignment, scope }, { task: parsed.data.task, tokenBudget: budget });
      if (result.tokensUsed > budget || countTokens(result.context) > budget) {
        throw new MemoryError('BUDGET_EXCEEDED', 'Recall output exceeded assignment token budget');
      }
      return result;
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
        done: parsed.data.done,
        open: parsed.data.open,
        nextSessionNotes: parsed.data.nextSessionNotes,
        referencedRecords: parsed.data.referencedRecords,
      };
      return this.host.recordWork({ assignment, scope }, projectId, entry);
    })());
  }

  async handoff(token: string | undefined, rawInput: unknown): Promise<HandoffResult> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'read', rawInput);
      const parsed = handoffRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid handoff request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const projectId = parsed.data.projectId ?? (scope.level === 'project' ? scope.projectId : assignment.projectId);
      return this.host.handoff({ assignment, scope }, projectId);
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
      return this.host.recordDecision({ assignment, scope }, decision);
    })());
  }

  async listReviews(token: string | undefined, rawInput: unknown): Promise<Review[]> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'read', rawInput);
      const parsed = listReviewsRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid listReviews request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      const filter: ReviewFilter = {
        ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
        ...(parsed.data.owner !== undefined ? { owner: parsed.data.owner } : {}),
        ...(parsed.data.escalationLevel !== undefined ? { escalationLevel: parsed.data.escalationLevel } : {}),
      };
      return this.host.listReviews({ assignment, scope }, filter);
    })());
  }

  async updateReview(token: string | undefined, rawInput: unknown): Promise<Review> {
    return this.track((async () => {
      const { assignment, scope } = await this.authorize(token, 'review', rawInput);
      const parsed = updateReviewRequestSchema.safeParse(rawInput);
      if (!parsed.success) throw new MemoryError('INVALID', 'Invalid updateReview request');
      await this.initializer.ensureCompany(scope.companyId);
      this.initializer.ensureScope(scope);
      return this.host.updateReview({ assignment, scope }, parsed.data.reviewId, parsed.data.action);
    })());
  }
}
