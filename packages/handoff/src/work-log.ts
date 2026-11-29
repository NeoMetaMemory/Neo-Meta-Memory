import { randomUUID } from 'node:crypto';
import { assignmentSchema, idSchema, MemoryError, scopeSchema, workLogEntrySchema } from '@nmm/contracts';
import type { Assignment, RecordRef, Scope, WorkLogEntry } from '@nmm/contracts';
import { scopesEqual } from './scope.js';

export interface WorkLogEntryDraft {
  readonly id?: string;
  readonly assignmentId?: string;
  readonly scope?: Scope;
  readonly projectId?: string;
  readonly author?: string;
  readonly recordedAt?: string;
  readonly done: readonly string[];
  readonly open: readonly string[];
  readonly nextSessionNotes: readonly string[];
  readonly referencedRecords: readonly RecordRef[];
}

export interface SecretFindingLike {
  readonly kind: string;
  readonly message?: string;
}

export type SecretPolicyResultLike =
  | { readonly status: 'accepted'; readonly text: string }
  | { readonly status: 'rejected'; readonly reason: string };

/**
 * Scanner callback supplied from `@nmm/capture` (`scanSecrets` or `applySecretPolicy`)
 * or any contracts-level secret scanner implementation.
 */
export type WorkLogSecretScanner = (
  text: string,
) => readonly SecretFindingLike[] | SecretPolicyResultLike;

export interface ValidateWorkLogOptions {
  readonly now?: () => string;
  readonly newId?: () => string;
  readonly nowIso?: string;
  readonly newEntryId?: () => string;
}

function scanAndSanitizeText(text: string, scanner: WorkLogSecretScanner): string {
  const result: unknown = scanner(text);
  if (Array.isArray(result)) {
    if (result.length > 0) {
      throw new MemoryError('INVALID', 'Work log entry contains detected secret material');
    }
    return text;
  }
  if (result !== null && typeof result === 'object') {
    const policyResult = result as { status?: unknown; text?: unknown; reason?: unknown };
    if (policyResult.status === 'accepted' && typeof policyResult.text === 'string') {
      return policyResult.text;
    }
    if (policyResult.status === 'rejected') {
      const reason = typeof policyResult.reason === 'string' && policyResult.reason.length > 0
        ? policyResult.reason
        : 'secret policy rejected entry';
      throw new MemoryError('INVALID', `Work log entry rejected: ${reason}`);
    }
  }
  throw new MemoryError('INVALID', 'Invalid secret scanner result');
}

/**
 * Validate a work-log entry against the caller's signed assignment and secret scanner.
 * Author, assignmentId, projectId, and project scope always come from `assignment`
 * (never trusted from the entry body); mismatched identity or scope fields are rejected.
 * `id` and `recordedAt` are always derived from injected `newId()` / `now()` options.
 */
export function validateWorkLogEntry(
  entry: Readonly<WorkLogEntryDraft>,
  assignment: Readonly<Assignment>,
  scanner: WorkLogSecretScanner,
  options: ValidateWorkLogOptions = {},
): WorkLogEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new MemoryError('INVALID', 'Work log entry must be an object');
  }
  if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
    throw new MemoryError('INVALID', 'Work log options must be an object');
  }
  if (typeof scanner !== 'function') {
    throw new MemoryError('INVALID', 'A secret scanner function is required');
  }
  const nowFn = options.now ?? (options.nowIso !== undefined ? () => options.nowIso as string : () => new Date().toISOString());
  if (typeof nowFn !== 'function') {
    throw new MemoryError('INVALID', 'options.now must be a function');
  }
  const newIdFn = options.newId ?? options.newEntryId ?? randomUUID;
  if (typeof newIdFn !== 'function') {
    throw new MemoryError('INVALID', 'options.newId must be a function');
  }
  const parsedAssignment = assignmentSchema.safeParse(assignment);
  if (!parsedAssignment.success) {
    throw new MemoryError('INVALID', 'Invalid assignment');
  }
  const auth = parsedAssignment.data;
  if (!auth.operations.includes('record_work')) {
    throw new MemoryError('NOT_FOUND', 'Permission denied');
  }

  const derivedScope: Scope = {
    level: 'project',
    companyId: auth.companyId,
    teamId: auth.teamId,
    projectId: auth.projectId,
  };

  if (entry.author !== undefined && entry.author !== auth.subject) {
    throw new MemoryError('INVALID', 'Work log author must match caller assignment');
  }
  if (entry.assignmentId !== undefined) {
    const parsedAssignmentId = idSchema.safeParse(entry.assignmentId);
    if (!parsedAssignmentId.success || parsedAssignmentId.data !== auth.id) {
      throw new MemoryError('INVALID', 'Work log assignmentId must match caller assignment');
    }
  }
  if (entry.projectId !== undefined) {
    const parsedProjectId = idSchema.safeParse(entry.projectId);
    if (!parsedProjectId.success || parsedProjectId.data !== auth.projectId) {
      throw new MemoryError('NOT_FOUND', 'Permission denied');
    }
  }
  if (entry.scope !== undefined) {
    const parsedScope = scopeSchema.safeParse(entry.scope);
    if (!parsedScope.success || !scopesEqual(parsedScope.data, derivedScope)) {
      throw new MemoryError('NOT_FOUND', 'Permission denied');
    }
  }

  if (!Array.isArray(entry.done) || !Array.isArray(entry.open) || !Array.isArray(entry.nextSessionNotes)) {
    throw new MemoryError('INVALID', 'Work log text lists must be arrays');
  }
  if (!Array.isArray(entry.referencedRecords)) {
    throw new MemoryError('INVALID', 'Work log referencedRecords must be an array');
  }

  // Scan assignment subject as well in case caller provenance carries untrusted text.
  const author = scanAndSanitizeText(auth.subject, scanner);
  const done = entry.done.map(item => {
    if (typeof item !== 'string') throw new MemoryError('INVALID', 'Work log item must be a string');
    return scanAndSanitizeText(item, scanner);
  });
  const open = entry.open.map(item => {
    if (typeof item !== 'string') throw new MemoryError('INVALID', 'Work log item must be a string');
    return scanAndSanitizeText(item, scanner);
  });
  const nextSessionNotes = entry.nextSessionNotes.map(item => {
    if (typeof item !== 'string') throw new MemoryError('INVALID', 'Work log item must be a string');
    return scanAndSanitizeText(item, scanner);
  });

  const candidate = {
    id: newIdFn(),
    assignmentId: auth.id,
    scope: derivedScope,
    projectId: auth.projectId,
    author,
    recordedAt: nowFn(),
    done,
    open,
    nextSessionNotes,
    referencedRecords: entry.referencedRecords,
  };

  const validated = workLogEntrySchema.safeParse(candidate);
  if (!validated.success) {
    throw new MemoryError('INVALID', validated.error.issues[0]?.message ?? 'Invalid work log entry');
  }
  return validated.data;
}
