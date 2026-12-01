import { z } from 'zod';
import {
  activeClaimSchema, claimSchema, conditionSchema, credentialRecordSchema, decisionSchema, evidenceRefSchema, idSchema, identifierSchema, jsonValueSchema,
  recordRefSchema, reviewOutcomeSchema, reviewSchema, reviewStateSchema, scopeSchema, sourceRevisionSchema, validPeriodSchema, workLogEntrySchema,
} from './entities.js';
import type {
  Assignment, ActiveClaim, Claim, Condition, CredentialRecord, Decision, EvidenceRef, Event,
  RecordRef, Review, Scope, SourceRevision, ValidPeriod, WorkLogEntry, ExportRecord, LearningRecord,
} from './entities.js';
import type { ProviderRole } from './manifest.js';
import { isValidTimestamp } from './timestamps.js';

/** Created by the host after assignment verification and scope derivation. */
export interface OperationContext {
  readonly assignment: Assignment;
  readonly scope: Scope;
}

export interface Provider {
  isAvailable?(scope: Scope): boolean | Promise<boolean>;
}

export type SourceInput = Pick<SourceRevision, 'sourceKind' | 'attachment' | 'payload'>;
export const claimDraftSchema = activeClaimSchema.omit({ id: true, revision: true, supersedes: true, conflicted: true });
export type ClaimDraft = z.infer<typeof claimDraftSchema>;
export const captureInputSchema = z.object({
  sourceKind: z.string().min(1), payload: jsonValueSchema, requestKey: z.string().min(1),
  previous: recordRefSchema.optional(),
}).strict();
export type CaptureInput = z.infer<typeof captureInputSchema>;
export interface CaptureResult {
  ref: RecordRef;
  status: 'captured' | 'corrected';
}
export type AsOf = { validPeriod?: ValidPeriod; recordedAt?: string };
/** Filters for storage queryClaims. By default only claims from the current source revision
 * (as of recordedAt, if supplied) are returned. Set history to include every non-redacted revision. */
export interface ClaimQuery extends AsOf {
  metric?: string;
  subject?: string;
  history?: boolean;
}
export type WorkInput = Pick<WorkLogEntry, 'done' | 'open' | 'nextSessionNotes' | 'referencedRecords'> & { requestKey?: string | undefined };
export interface DecisionInput {
  owner: string;
  evidenceRefs: RecordRef[];
  condition?: Condition;
  alternatives: string[];
  action: string;
}
export type ReviewFilter = Partial<Pick<Review, 'state' | 'owner' | 'escalationLevel'>>;
export type ReviewAction =
  | { type: 'acknowledge' }
  | { type: 'resolve'; outcome: 'proceed' | 'revise' | 'cancel' }
  | { type: 'reassign'; owner: string };

const timestamp = z.string().datetime({ offset: true });
const nonEmptyText = z.string().min(1);

export const captureResultSchema = z.object({
  ref: recordRefSchema,
  status: z.enum(['captured', 'corrected']),
}).strict();

export const asOfSchema = z.object({
  validPeriod: validPeriodSchema.optional(),
  recordedAt: timestamp.optional(),
}).strict();

export const retrievalQuerySchema = z.object({
  task: nonEmptyText,
  tokenBudget: z.number().int().nonnegative(),
}).strict();

export const workInputSchema = z.object({
  requestKey: z.string().min(1).optional(),
  done: z.array(nonEmptyText),
  open: z.array(nonEmptyText),
  nextSessionNotes: z.array(nonEmptyText),
  referencedRecords: z.array(recordRefSchema),
}).strict();

export const decisionInputSchema = z.object({
  owner: identifierSchema,
  evidenceRefs: z.array(recordRefSchema),
  condition: conditionSchema.optional(),
  alternatives: z.array(nonEmptyText),
  action: nonEmptyText,
}).strict();

export const reviewFilterSchema = z.object({
  state: reviewStateSchema.optional(),
  owner: identifierSchema.optional(),
  escalationLevel: z.number().int().nonnegative().optional(),
}).strict();

export const reviewActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('acknowledge') }).strict(),
  z.object({ type: z.literal('resolve'), outcome: reviewOutcomeSchema }).strict(),
  z.object({ type: z.literal('reassign'), owner: identifierSchema }).strict(),
]);

export const captureRequestSchema = captureInputSchema.extend({
  scope: scopeSchema.optional(),
}).strict();

export const correctRequestSchema = captureInputSchema.extend({
  previous: recordRefSchema,
  scope: scopeSchema.optional(),
}).strict();

export const citeRequestSchema = z.object({
  evidenceRef: evidenceRefSchema,
  asOf: asOfSchema.optional(),
  scope: scopeSchema.optional(),
}).strict();

export const recallRequestSchema = z.object({
  task: nonEmptyText,
  tokenBudget: z.number().int().nonnegative().optional(),
  scope: scopeSchema.optional(),
}).strict();

export const recordWorkRequestSchema = workInputSchema.extend({
  projectId: idSchema.optional(),
  scope: scopeSchema.optional(),
}).strict();

export const recordDecisionRequestSchema = decisionInputSchema.extend({
  scope: scopeSchema.optional(),
}).strict();

export const handoffRequestSchema = z.object({
  projectId: idSchema.optional(),
  scope: scopeSchema.optional(),
}).strict();

export const listReviewsRequestSchema = reviewFilterSchema.extend({
  includePendingPremises: z.boolean().optional(),
  scope: scopeSchema.optional(),
}).strict();

export const updateReviewRequestSchema = z.object({
  reviewId: idSchema,
  action: reviewActionSchema,
  scope: scopeSchema.optional(),
}).strict();

export const claimVerdictSchema = z.enum(['confirm', 'reject']);
export type ClaimVerdict = z.infer<typeof claimVerdictSchema>;

export const confirmClaimRequestSchema = z.object({
  claimId: idSchema,
  verdict: claimVerdictSchema,
  scope: scopeSchema.optional(),
}).strict();

export const pendingPremiseSchema = z.object({
  scope: scopeSchema,
  decisionId: idSchema,
  claimRef: recordRefSchema,
  evidenceRef: recordRefSchema,
  value: jsonValueSchema,
  units: identifierSchema,
  reason: z.literal('proposed_crosses_condition'),
  recordedAt: z.string().refine(isValidTimestamp, 'Invalid timestamp'),
}).strict();
export type PendingPremiseNotice = z.infer<typeof pendingPremiseSchema>;

/** A pending premise as listed to the caller. `value` is present only when the caller also holds `read`. */
export const listedPendingPremiseSchema = pendingPremiseSchema.omit({ value: true }).extend({ value: jsonValueSchema.optional() });
export type ListedPendingPremise = z.infer<typeof listedPendingPremiseSchema>;

export const listReviewsResultSchema = z.object({
  reviews: z.array(reviewSchema),
  pendingPremises: z.array(listedPendingPremiseSchema),
}).strict();
export type ListReviewsResult = z.infer<typeof listReviewsResultSchema>;

export interface RetrievalQuery {
  task: string;
  tokenBudget: number;
}
export interface RetrievalMatch {
  evidenceRef: EvidenceRef;
  score: number;
  reason: string;
}
export interface RecallCard {
  text: string;
  claims: Claim[];
  evidenceRefs: EvidenceRef[];
  matchReasons: string[];
  overviewRef?: RecordRef;
}
export interface RecallResult {
  cards: RecallCard[];
  context: string;
  tokensUsed: number;
  omittedRefs: EvidenceRef[];
  credentials: CredentialRecord[];
}
export const handoffReviewSummarySchema = z.object({
  id: idSchema, decisionId: idSchema, state: z.enum(['open', 'acknowledged']),
  escalationLevel: z.number().int().nonnegative(),
}).strict();
export type HandoffReviewSummary = z.infer<typeof handoffReviewSummarySchema>;

export interface HandoffResult {
  openReviews: (Review | HandoffReviewSummary)[];
  recentChanges?: Review[];
  decisions: Decision[];
  stalePremises: RecordRef[];
  openQuestions: string[];
  openWork: string[];
  workLog: WorkLogEntry[];
  pendingUpdate: boolean;
}

export interface StorageProvider extends Provider {
  capture(context: OperationContext, source: SourceRevision, event: Event, requestKey: string, claims: readonly ActiveClaim[], attestation?: object, originalRequest?: CaptureInput): Promise<SourceRevision>;
  /** Look up a receipt in the verified project and caller subject. Both the request and sanitized source must match. */
  findCaptureReceipt(context: OperationContext, request: CaptureInput, source: SourceRevision): Promise<RecordRef | undefined>;
  cite(context: OperationContext, evidenceRef: EvidenceRef, asOf?: AsOf): Promise<SourceRevision>;
  readClaimLineage(context: OperationContext): Promise<Claim[]>;
  /** Current claims select one measurement per source and cell; history retains all readable revisions. */
  queryClaims(context: OperationContext, query?: ClaimQuery): Promise<ActiveClaim[]>;
  listSources(context: OperationContext): Promise<SourceRevision[]>;
  readRevisionSequence(context: OperationContext, kind: 'source' | 'decision' | 'claim', ref: RecordRef): Promise<number>;
  listDecisions(context: OperationContext): Promise<Decision[]>;
  listWorkLog(context: OperationContext): Promise<WorkLogEntry[]>;
  readHandoffReviews(context: OperationContext): Promise<Review[]>;
  createReview(context: OperationContext, review: Review): Promise<Review>;
  readReplayHistory(context: OperationContext, decisionId: string, condition?: Condition): Promise<RecordRef[]>;
  correct(context: OperationContext, expectedRevision: number, replacement: SourceRevision, event: Event, claims: readonly ActiveClaim[], requestKey?: string, attestation?: object, originalRequest?: CaptureInput): Promise<SourceRevision>;
  recordWork(context: OperationContext, entry: WorkLogEntry, requestKey?: string): Promise<WorkLogEntry>;
  recordDecision(context: OperationContext, decision: Decision): Promise<Decision>;
  listReviews(context: OperationContext, filter: ReviewFilter): Promise<Review[]>;
  updateReview(context: OperationContext, review: Review, expectedState: Review['state']): Promise<Review>;
  readDecisionForReview(context: OperationContext, reviewId: string): Promise<Decision>;
  resolveReview(context: OperationContext, review: Review, expectedState: Review['state'], nextDecision: Decision): Promise<Review>;
  confirmClaim(context: OperationContext, claimId: string, verdict: ClaimVerdict, recordedAt: string): Promise<ActiveClaim>;
}
export type MemoryViewStorage = Pick<StorageProvider, 'queryClaims' | 'listSources' | 'cite' | 'readClaimLineage'
  | 'readRevisionSequence' | 'listDecisions' | 'recordDecision' | 'listReviews' | 'updateReview' | 'createReview' | 'readReplayHistory'
  | 'readDecisionForReview' | 'resolveReview' | 'confirmClaim'
  | 'recordWork' | 'listWorkLog' | 'readHandoffReviews'>;

export interface CaptureProvider extends Provider {
  extract(context: OperationContext, source: SourceRevision): Promise<ClaimDraft[]>;
}
export interface SecretScannerProvider extends Provider {
  scan(context: OperationContext, source: SourceInput): Promise<SourceInput>;
}
export interface RetrievalProvider extends Provider {
  retrieve(context: OperationContext, query: RetrievalQuery): Promise<RetrievalMatch[]>;
}
export interface WikiProvider extends Provider {
  recall(context: OperationContext, matches: RetrievalMatch[], tokenBudget: number): Promise<RecallResult>;
  cite(context: OperationContext, evidenceRef: EvidenceRef, asOf?: AsOf): Promise<SourceRevision>;
}
export interface HandoffProvider extends Provider {
  recordWork(context: OperationContext, projectId: string, entry: WorkInput): Promise<WorkLogEntry>;
  handoff(context: OperationContext, projectId: string): Promise<HandoffResult>;
}
export interface DecisionReviewProvider extends Provider {
  recordDecision(context: OperationContext, decision: DecisionInput): Promise<Decision>;
  listReviews(context: OperationContext, filter: ReviewFilter): Promise<Review[]>;
  listPendingPremises(context: OperationContext, filter?: ReviewFilter): Promise<PendingPremiseNotice[]>;
  updateReview(context: OperationContext, reviewId: string, action: ReviewAction): Promise<Review>;
  confirmClaim(context: OperationContext, claimId: string, verdict: ClaimVerdict): Promise<ActiveClaim>;
}
export interface CredentialsProvider extends Provider {
  listRecords(context: OperationContext, task: string): Promise<CredentialRecord[]>;
}
/** Executor-only interface; never exposed through agent-facing provider bindings or MCP. */
export interface CredentialExecutor {
  useCredential(assignment: Assignment, handle: string, tool: string, action: string): Promise<string | void>;
}

export interface SharingPolicyProvider extends Provider {
  authorizeExport(context: OperationContext, outcome: RecordRef): Promise<boolean>;
  authorizeGroupRead(context: OperationContext, sourceScope: Scope): Promise<boolean>;
}
export interface LearningExportProvider extends Provider {
  exportOutcome(context: OperationContext, outcome: ExportRecord): Promise<void>;
  storeLearning(context: OperationContext, record: LearningRecord): Promise<void>;
}

export interface NotificationProvider extends Provider {
  notifyReview(context: OperationContext, review: Review): Promise<void>;
}
export interface ProviderMap {
  storage: StorageProvider;
  capture: CaptureProvider;
  secretScanner: SecretScannerProvider;
  retrieval: RetrievalProvider;
  wiki: WikiProvider;
  handoff: HandoffProvider;
  decisionReview: DecisionReviewProvider;
  credentials: CredentialsProvider;
  notification: NotificationProvider;
  sharingPolicy: SharingPolicyProvider;
  learningExport: LearningExportProvider;
}
export type ProviderBindings = { [Role in ProviderRole]?: ProviderMap[Role] };

/** The implementation can persist these checkpoints later without changing dispatch. */
export interface SubscriberCheckpoint {
  hasProcessed(subscriberId: string, eventId: string, scope: Scope): Promise<boolean>;
  markProcessed(subscriberId: string, eventId: string, scope: Scope): Promise<void>;
}
export interface EventSubscriber {
  id: string;
  eventVersions: Record<string, readonly number[]>;
  /** Delivery is at least once and may be concurrent, including after an
   * effect commits. Use event.id as the idempotency key. The first subscriber
   * after a v1-to-v2 migration replays historical events. Events carry only
   * references; handlers must re-read records through scoped storage.
   * Resolve only after durable effects have committed. */
  handle(event: Event): Promise<void>;
}

/** Trusted host-only capability bound to one consumer and one exact scope.
 * A lease token fences stale completions, including repeated claims by one owner. */
export interface OutboxLease {
  event: Event;
  token: string;
  expiresAt: number;
}
export type OutboxClaim =
  | { state: 'empty' }
  | { state: 'blocked'; retryAt: number }
  | { state: 'claimed'; lease: OutboxLease };
/** An unprocessed event whose delivery has been attempted at least a threshold
 * number of times. `lastError` is a short error code, never message text. */
export interface StuckOutboxEvent {
  eventId: string;
  attempts: number;
  lastError?: string;
  state: 'claimed' | 'waiting';
  retryAt: number;
}
export interface DurableOutboxConsumer {
  claimCheckpoint(now: number, leaseMs: number): Promise<OutboxClaim>;
  renew(lease: OutboxLease, now: number, leaseMs: number): Promise<boolean>;
  markProcessed(lease: OutboxLease, now: number): Promise<boolean>;
  /** `errorCode` is recorded on the checkpoint. Storage keeps only a short
   * upper-case code and replaces anything else, so message text is never stored. */
  release(lease: OutboxLease, now: number, retryAt: number, errorCode?: string): Promise<boolean>;
  /** Events of this consumer and scope with at least `minAttempts` claims that are not processed. */
  stuck?(minAttempts: number): Promise<StuckOutboxEvent[]>;
}

/** Runtime result contracts for the in-process provider boundary. */
export const retrievalMatchSchema = z.object({
  evidenceRef: evidenceRefSchema, score: z.number().finite(), reason: z.string(),
}).strict();
export const retrievalMatchesSchema = z.array(retrievalMatchSchema);
export const sourceInputSchema = z.object({
  sourceKind: z.string().min(1),
  attachment: z.object({ reference: z.string().min(1), hash: z.string().min(1) }).strict().optional(),
  payload: jsonValueSchema.optional(),
}).strict();
export const recallResultSchema = z.object({
  cards: z.array(z.object({
    text: z.string(), claims: z.array(claimSchema), evidenceRefs: z.array(evidenceRefSchema),
    matchReasons: z.array(z.string()), overviewRef: recordRefSchema.optional(),
  }).strict()),
  context: z.string(), tokensUsed: z.number().int().nonnegative(),
  omittedRefs: z.array(evidenceRefSchema), credentials: z.array(credentialRecordSchema),
}).strict();
export const handoffResultSchema = z.object({
  decisions: z.array(decisionSchema), stalePremises: z.array(recordRefSchema),
  openReviews: z.array(z.union([handoffReviewSummarySchema, reviewSchema.refine(review => review.state === 'open' || review.state === 'acknowledged')])),
  recentChanges: z.array(reviewSchema.refine(review => review.state === 'superseded')).optional(),
  openQuestions: z.array(z.string()), openWork: z.array(z.string()),
  workLog: z.array(workLogEntrySchema), pendingUpdate: z.boolean(),
}).strict();
export const availabilityResultSchema = z.boolean();
export const voidResultSchema = z.undefined();
export const credentialExecutorResultSchema = z.string().optional();

export const providerResultSchemas = {
  storage: {
    capture: sourceRevisionSchema, findCaptureReceipt: recordRefSchema.optional(), cite: sourceRevisionSchema,
    readClaimLineage: z.array(claimSchema), correct: sourceRevisionSchema,
    queryClaims: z.array(activeClaimSchema), listSources: z.array(sourceRevisionSchema),
    readRevisionSequence: z.number().int().positive().safe(),
    listDecisions: z.array(decisionSchema), listWorkLog: z.array(workLogEntrySchema),
    readHandoffReviews: z.array(reviewSchema), createReview: reviewSchema, readReplayHistory: z.array(recordRefSchema),
    recordWork: workLogEntrySchema, recordDecision: decisionSchema,
    listReviews: z.array(reviewSchema), updateReview: reviewSchema,
    readDecisionForReview: decisionSchema, resolveReview: reviewSchema,
    confirmClaim: activeClaimSchema,
  },
  capture: { extract: z.array(claimDraftSchema) },
  secretScanner: { scan: sourceInputSchema },
  retrieval: { retrieve: retrievalMatchesSchema },
  wiki: { recall: recallResultSchema, cite: sourceRevisionSchema },
  handoff: { recordWork: workLogEntrySchema, handoff: handoffResultSchema },
  decisionReview: {
    recordDecision: decisionSchema, listReviews: z.array(reviewSchema),
    listPendingPremises: z.array(pendingPremiseSchema), updateReview: reviewSchema,
    confirmClaim: activeClaimSchema,
  },
  credentials: { listRecords: z.array(credentialRecordSchema) },
  notification: { notifyReview: voidResultSchema },
  sharingPolicy: { authorizeExport: z.boolean(), authorizeGroupRead: z.boolean() },
  learningExport: { exportOutcome: voidResultSchema, storeLearning: voidResultSchema },
} satisfies { [Role in ProviderRole]: Record<Exclude<keyof ProviderMap[Role], 'isAvailable'>, { parse(value: unknown): unknown }> };
