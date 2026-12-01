import { z } from 'zod';
import { compareTimestamps, formatTimestampUtc, isValidTimestamp } from './timestamps.js';

export const idSchema = z.string().uuid().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'Expected UUIDv4').transform(value => value.toLowerCase());
const text = z.string().min(1);
export const identifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
// UTS #39 confusables (18.0.0) whose single-character skeleton is a delimiter,
// plus visual bracket punctuation used as alternative source/citation markers.
// Compatibility forms are covered structurally by NFKC below.
const delimiterSkeletons = /[\u2039\u203A\u276E\u276F\u02C2\u02C3\u{1D236}\u{1D237}\u2D66\u1438\u1433\u16B2\u{16AEC}\u{1032D}\u{16F3F}\u{1F672}\u{1F674}\u{1F675}\uA778]/u;
const visualBrackets = /[\u00AB\u00BB\u2329\u232A\u3008-\u300B\u3010\u3011\u3014-\u301B\u27E6-\u27EF\u276C-\u2775\u2983-\u2998\u2308-\u230B]/u;
const delimiters = '<>[]@&';

/** Whether a code point is a source-wrapper delimiter or its visual confusable. */
export function isUntrustedDelimiter(character: string): boolean {
  const normalized = character.normalize('NFKC');
  return (normalized.length === 1 && delimiters.includes(normalized)) ||
    delimiterSkeletons.test(character) || visualBrackets.test(character) || visualBrackets.test(normalized);
}

export const labelSchema = z.string().min(1).max(128)
  .refine(value => value === value.normalize('NFKC') && value === value.trim()
    && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
    && ![...value].some(isUntrustedDelimiter), 'Invalid label');

const timestamp = z.string().refine(isValidTimestamp, 'Invalid timestamp');
const revision = z.number().int().positive();
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
// Validate record keys before Zod builds the parsed object and drops __proto__.
const jsonKeySchema = z.string().refine(key => !['__proto__', 'constructor', 'prototype'].includes(key), 'Forbidden JSON property');
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonValueSchema), z.record(jsonKeySchema, jsonValueSchema)]),
);

export const scopeSchema = z.discriminatedUnion('level', [
  z.object({ level: z.literal('company'), companyId: idSchema }).strict(),
  z.object({ level: z.literal('team'), companyId: idSchema, teamId: idSchema }).strict(),
  z.object({ level: z.literal('project'), companyId: idSchema, teamId: idSchema, projectId: idSchema }).strict(),
]);
export type Scope = z.infer<typeof scopeSchema>;

export const operationSchema = z.enum(['read', 'capture', 'record_work', 'correct', 'decide', 'review', 'redact', 'use_credential', 'admin']);
export const issuerSchema = z.object({
  id: idSchema,
  publicKey: text,
  companyIds: z.array(idSchema),
  status: z.enum(['active', 'revoked']),
}).strict();
export type Issuer = z.infer<typeof issuerSchema>;

export const assignmentSchema = z.object({
  id: idSchema,
  issuerId: idSchema,
  subject: text,
  companyId: idSchema,
  teamId: idSchema,
  projectId: idSchema,
  role: text,
  operations: z.array(operationSchema),
  tokenBudget: z.number().int().nonnegative(),
  expiresAt: timestamp,
  parentAssignmentId: idSchema.optional(),
  readScopes: z.array(scopeSchema).optional(),
}).strict();
export type Assignment = z.infer<typeof assignmentSchema>;

export const recordRefSchema = z.object({ id: idSchema, revision }).strict();
export type RecordRef = z.infer<typeof recordRefSchema>;
export const evidenceRefSchema = recordRefSchema.extend({ locator: text });
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

export const validPeriodSchema = z.object({ start: timestamp, end: timestamp }).strict()
  .refine(period => !isValidTimestamp(period.start) || !isValidTimestamp(period.end)
    || compareTimestamps(period.start, period.end) <= 0, 'Period end must not precede start');
export type ValidPeriod = z.infer<typeof validPeriodSchema>;

export const authorSchema = z.object({
  kind: z.enum(['agent', 'person', 'system']),
  subject: text,
  assignmentId: idSchema,
}).strict();

const tombstoneSchema = z.object({
  reason: text,
  redactedBy: text,
  redactedAt: timestamp,
}).strict();

export const sourceRevisionSchema = z.object({
  id: idSchema,
  scope: scopeSchema,
  revision,
  recordedAt: timestamp,
  predecessor: recordRefSchema.optional(),
  hash: text,
  author: authorSchema,
  sourceKind: text,
  attachment: z.object({ reference: text, hash: text }).strict().optional(),
  payload: jsonValueSchema.optional(),
  tombstone: tombstoneSchema.optional(),
}).strict().superRefine((source, context) => {
  if (source.revision === 1 ? source.predecessor !== undefined :
    source.predecessor?.id !== source.id || source.predecessor.revision !== source.revision - 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['predecessor'], message: 'Predecessor must be the immediately preceding revision of the same source' });
  }
  const contentCount = [source.attachment, source.payload, source.tombstone].filter(item => item !== undefined).length;
  if (contentCount !== 1) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'A revision requires exactly one attachment, payload or tombstone' });
  }
});
export type SourceRevision = z.infer<typeof sourceRevisionSchema>;

export const claimTypeSchema = z.enum(['action', 'outcome', 'interpretation']);
export const trustStatusSchema = z.enum(['proposed', 'confirmed', 'rejected']);
export const activeClaimSchema = z.object({
  id: idSchema,
  scope: scopeSchema,
  revision,
  type: claimTypeSchema,
  metric: labelSchema,
  subject: labelSchema,
  value: jsonValueSchema,
  units: identifierSchema,
  validPeriod: validPeriodSchema,
  /** When memory learned the fact. A confirm or reject revision keeps the original value. */
  recordedAt: timestamp,
  /** When a person confirmed or rejected the claim. Absent on claims nobody has reviewed. */
  confirmedAt: timestamp.optional(),
  author: authorSchema,
  trustStatus: trustStatusSchema,
  conflicted: z.boolean(),
  evidence: evidenceRefSchema,
  supersedes: recordRefSchema.optional(),
}).strict();
export type ActiveClaim = z.infer<typeof activeClaimSchema>;
/** A claim as returned to a caller who holds `review` but not `read`: refs, ids and trust status, no value. */
// Metric, subject and locator come back wrapped as untrusted source text, so they are plain strings here, not canonical labels.
export const reviewedClaimViewSchema = activeClaimSchema.omit({ value: true, metric: true, subject: true, evidence: true }).extend({
  metric: z.string(),
  subject: z.string(),
  evidence: recordRefSchema.extend({ locator: z.string() }),
  value: jsonValueSchema.optional(),
}).strict();
export type ReviewedClaimView = z.infer<typeof reviewedClaimViewSchema>;
export const redactedClaimSchema = tombstoneSchema.extend({
  id: idSchema,
  scope: scopeSchema,
  revision,
  hash: text,
  supersedes: recordRefSchema.optional(),
}).strict();
export const claimSchema = z.union([activeClaimSchema, redactedClaimSchema]);
export type Claim = z.infer<typeof claimSchema>;

export const conditionSchema = z.object({
  metric: labelSchema,
  subject: labelSchema,
  operator: z.enum(['>=', '>', '<=', '<', '==', 'between']),
  value: z.union([z.number().finite(), z.string(), z.tuple([z.number().finite(), z.number().finite()])]),
  units: identifierSchema,
  period: validPeriodSchema,
  aggregation: identifierSchema.optional(),
}).strict().superRefine((condition, context) => {
  const value = condition.value;
  const valid = condition.operator === 'between'
    ? Array.isArray(value) && value[0] <= value[1]
    : condition.operator === '==' ? !Array.isArray(value) : typeof value === 'number';
  if (!valid) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['value'], message: 'Value does not match condition operator' });
  }
});
export type Condition = z.infer<typeof conditionSchema>;

/** Canonical condition identity: UTC period bounds at full precision and explicit M1 aggregation. */
export function normalizeCondition(condition: Readonly<Condition>): Condition & { aggregation: string } {
  return {
    ...condition,
    period: {
      start: formatTimestampUtc(condition.period.start),
      end: formatTimestampUtc(condition.period.end),
    },
    aggregation: condition.aggregation ?? 'latest',
  };
}

export const decisionSchema = z.object({
  id: idSchema,
  scope: scopeSchema,
  revision,
  recordedAt: timestamp,
  owner: identifierSchema,
  status: z.enum(['approved', 'revision_required', 'cancelled']),
  action: text,
  condition: conditionSchema.optional(),
  evidenceRefs: z.array(recordRefSchema),
  alternatives: z.array(text),
}).strict();
export type Decision = z.infer<typeof decisionSchema>;

export const reviewStateSchema = z.enum(['open', 'acknowledged', 'resolved', 'superseded']);
export const reviewOutcomeSchema = z.enum(['proceed', 'revise', 'cancel']);
export const reviewEntrySchema = z.object({
  /** For a reassign entry this is `{ id: reviewId, revision: n }`, the n-th reassignment of the review. */
  triggeringRevision: recordRefSchema,
  reason: text,
  recordedAt: timestamp,
  /** Present only on a reassign entry: who handed the review to whom. */
  reassignment: z.object({ from: text, to: text, by: text }).strict().optional(),
}).strict();
export const reviewSchema = z.object({
  id: idSchema,
  scope: scopeSchema,
  decisionId: idSchema,
  condition: conditionSchema.optional(),
  state: reviewStateSchema,
  outcome: reviewOutcomeSchema.optional(),
  supersededBy: recordRefSchema.optional(),
  supersededReason: text.optional(),
  /** When the superseding revision took effect; handoff orders recent changes by it. Absent on reviews superseded before it was recorded. */
  supersededAt: timestamp.optional(),
  entries: z.array(reviewEntrySchema),
  owner: identifierSchema,
  escalationLevel: z.number().int().nonnegative(),
  deadline: timestamp,
}).strict().refine(review => (review.state === 'resolved') === (review.outcome !== undefined), 'Only resolved reviews have an outcome')
  .refine(review => review.state === 'superseded' || (review.supersededBy === undefined && review.supersededReason === undefined && review.supersededAt === undefined), 'Only superseded reviews carry supersession metadata')
  .refine(review => new Set(review.entries.map(entry => JSON.stringify([
    entry.triggeringRevision.id, entry.triggeringRevision.revision,
  ]))).size === review.entries.length, 'Duplicate triggering revision');
export type Review = z.infer<typeof reviewSchema>;
export type ReviewEntry = z.infer<typeof reviewEntrySchema>;

export const workLogEntrySchema = z.object({
  id: idSchema,
  assignmentId: idSchema,
  scope: scopeSchema,
  projectId: idSchema,
  author: text.optional(),
  recordedAt: timestamp,
  done: z.array(text),
  open: z.array(text),
  nextSessionNotes: z.array(text),
  referencedRecords: z.array(recordRefSchema),
}).strict().refine(entry => entry.scope.level === 'project' && entry.scope.projectId === entry.projectId, 'Work log project must match scope');
export type WorkLogEntry = z.infer<typeof workLogEntrySchema>;

export const credentialRecordSchema = z.object({
  handle: idSchema,
  name: text,
  scope: scopeSchema,
  allowedUses: z.array(z.object({ tool: text, actions: z.array(text) }).strict()),
  usageNotes: z.string(),
  owner: text,
  storage: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('local') }).strict(),
    z.object({ kind: z.literal('external'), reference: text }).strict(),
  ]),
  rotationDate: timestamp.optional(),
  lastUsedAt: timestamp.optional(),
}).strict();
export type CredentialRecord = z.infer<typeof credentialRecordSchema>;

export const eventSchema = z.object({
  id: idSchema,
  scope: scopeSchema,
  type: text,
  version: z.number().int().positive(),
  recordRef: recordRefSchema,
}).strict();
type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
export type Event = DeepReadonly<z.infer<typeof eventSchema>>;

export const auditEventSchema = z.object({
  id: idSchema,
  time: timestamp,
  actor: text,
  assignmentId: idSchema,
  operation: text,
  targetRef: recordRefSchema.optional(),
  result: text,
}).strict();
export type AuditEvent = z.infer<typeof auditEventSchema>;

const derivedPageSchema = z.object({
  id: idSchema,
  scope: scopeSchema,
  version: revision,
  card: text,
  overview: text,
  claimRefs: z.array(recordRefSchema),
  contributingScopes: z.array(scopeSchema),
  owner: text,
  rebuildCheckpoint: text.optional(),
}).strict();
function containsScope(page: Scope, source: Scope): boolean {
  if (page.companyId !== source.companyId) return false;
  if (page.level === 'company') return true;
  if (source.level === 'company' || page.teamId !== source.teamId) return false;
  return page.level === 'team' || (source.level === 'project' && page.projectId === source.projectId);
}

// TODO(NMM-7): authorize every contributing source against the caller's grant.
const scopedPageSchema = derivedPageSchema.superRefine((page, context) => {
  const scopes = page.contributingScopes;
  if (!scopes.every(source => containsScope(page.scope, source))) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['contributingScopes'], message: 'Source scope falls outside page scope' });
    return;
  }
  const first = scopes[0];
  if (!first) return;
  const sameTeam = first.level !== 'company' && scopes.every(source =>
    source.level !== 'company' && source.teamId === first.teamId);
  const sameProject = first.level === 'project' && scopes.every(source =>
    source.level === 'project' && source.projectId === first.projectId && source.teamId === first.teamId);
  const narrowest = sameProject ? 'project' : sameTeam ? 'team' : 'company';
  if (page.scope.level !== narrowest) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['scope'], message: 'Page must use the narrowest containing scope' });
  }
});
export const wikiPageSchema = scopedPageSchema;
export const handoffPageSchema = scopedPageSchema;
export type WikiPage = z.infer<typeof wikiPageSchema>;
export type HandoffPage = z.infer<typeof handoffPageSchema>;

const outcomeFields = {
  workflowType: text,
  actionCategory: text,
  metric: text,
  value: z.number().finite(),
  units: text,
  period: validPeriodSchema,
};
export const exportRecordSchema = z.object({
  outcomeId: idSchema,
  revision,
  ...outcomeFields,
}).strict();
export type ExportRecord = z.infer<typeof exportRecordSchema>;

export const learningRecordSchema = z.object({
  id: idSchema,
  store: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('platform') }).strict(),
    z.object({ kind: z.literal('group'), groupId: idSchema }).strict(),
  ]),
  generalization: z.object({
    ...outcomeFields,
    aggregation: text,
    sampleCount: z.number().int().positive(),
  }).strict(),
  contributingOutcomes: z.array(recordRefSchema).min(1),
  contributingCompanies: z.array(idSchema).min(1),
  rebuildCheckpoint: text,
}).strict();
export type LearningRecord = z.infer<typeof learningRecordSchema>;
