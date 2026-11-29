import { MemoryError, recordRefSchema, scopeSchema } from '@nmm/contracts';
import type { RecordRef, Scope } from '@nmm/contracts';

export type ProjectScope = Extract<Scope, { level: 'project' }>;

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

interface ParsedTimestamp {
  readonly utcSeconds: bigint;
  readonly fractionDigits: string;
}

function parseTimestampParts(iso: string): ParsedTimestamp {
  if (typeof iso !== 'string') {
    throw new MemoryError('INVALID', 'Invalid timestamp');
  }
  const match = TIMESTAMP_RE.exec(iso);
  if (!match) {
    throw new MemoryError('INVALID', 'Invalid timestamp');
  }
  const [, y, m, d, hh, mm, ss, frac = '', tzSign, tzH, tzM] = match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mm);
  const second = Number(ss);

  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  utcDate.setUTCHours(hour, minute, second, 0);
  if (
    utcDate.getUTCFullYear() !== year
    || utcDate.getUTCMonth() !== month - 1
    || utcDate.getUTCDate() !== day
    || utcDate.getUTCHours() !== hour
    || utcDate.getUTCMinutes() !== minute
    || utcDate.getUTCSeconds() !== second
  ) {
    throw new MemoryError('INVALID', 'Invalid timestamp');
  }

  let offsetSeconds = 0n;
  if (tzSign !== undefined && tzH !== undefined && tzM !== undefined) {
    const offsetHour = Number(tzH);
    const offsetMinute = Number(tzM);
    if (offsetMinute > 59 || offsetHour > 24 || (offsetHour === 24 && offsetMinute > 0)) {
      throw new MemoryError('INVALID', 'Invalid timestamp');
    }
    offsetSeconds = (tzSign === '+' ? 1n : -1n) * BigInt(offsetHour * 60 + offsetMinute) * 60n;
  }

  return {
    utcSeconds: BigInt(Math.trunc(utcDate.getTime() / 1000)) - offsetSeconds,
    fractionDigits: frac.replace(/0+$/, ''),
  };
}

export function compareIsoTimestamps(left: string, right: string): -1 | 0 | 1 {
  const a = parseTimestampParts(left);
  const b = parseTimestampParts(right);
  if (a.utcSeconds < b.utcSeconds) return -1;
  if (a.utcSeconds > b.utcSeconds) return 1;
  const width = Math.max(a.fractionDigits.length, b.fractionDigits.length);
  if (width === 0) return 0;
  const fracA = a.fractionDigits.padEnd(width, '0');
  const fracB = b.fractionDigits.padEnd(width, '0');
  if (fracA < fracB) return -1;
  if (fracA > fracB) return 1;
  return 0;
}

export function compareStringsLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function parseProjectScope(scope: Scope): ProjectScope {
  const parsed = scopeSchema.safeParse(scope);
  if (!parsed.success || parsed.data.level !== 'project') {
    throw new MemoryError('INVALID', 'Handoff requires a valid project scope');
  }
  return parsed.data;
}

export function containsScope(container: Scope, target: Scope): boolean {
  if (container.companyId !== target.companyId) return false;
  if (container.level === 'company') return true;
  if (target.level === 'company' || container.teamId !== target.teamId) return false;
  return container.level === 'team' || (target.level === 'project' && container.projectId === target.projectId);
}

export function scopesEqual(left: Scope, right: Scope): boolean {
  return left.level === right.level && containsScope(left, right) && containsScope(right, left);
}

function scopeSortKey(scope: Scope): string {
  const levelRank = scope.level === 'project' ? '0' : scope.level === 'team' ? '1' : '2';
  const team = scope.level === 'company' ? '' : scope.teamId;
  const project = scope.level === 'project' ? scope.projectId : '';
  return `${levelRank}:${scope.companyId}:${team}:${project}`;
}

export function deduplicateScopes(scopes: readonly Scope[]): Scope[] {
  const byKey = new Map<string, Scope>();
  for (const scope of scopes) {
    byKey.set(scopeSortKey(scope), scope);
  }
  return [...byKey.entries()]
    .sort(([left], [right]) => compareStringsLex(left, right))
    .map(([, scope]) => scope);
}

/**
 * Derive the narrowest containing scope across contributing records, matching `handoffPageSchema`
 * in `@nmm/contracts` while rejecting records outside `projectScope` or mixed across grants.
 */
export function resolveNarrowestScope(
  projectScope: ProjectScope,
  contributingScopes: readonly Scope[],
  allowedScopes?: readonly Scope[],
): { readonly viewScope: Scope; readonly contributingScopes: Scope[] } {
  if (!Array.isArray(contributingScopes)) {
    throw new MemoryError('INVALID', 'Contributing scopes must be an array');
  }
  const normalizedScopes: Scope[] = [];
  for (const rawScope of contributingScopes) {
    const parsed = scopeSchema.safeParse(rawScope);
    if (!parsed.success) {
      throw new MemoryError('INVALID', 'Invalid record scope');
    }
    const itemScope = parsed.data;
    if (!containsScope(itemScope, projectScope)) {
      throw new MemoryError('NOT_FOUND', 'Permission denied');
    }
    normalizedScopes.push(itemScope);
  }

  const distinctScopes = deduplicateScopes(normalizedScopes);
  const hasBroaderScope = distinctScopes.some(item => !scopesEqual(item, projectScope));
  if (hasBroaderScope && allowedScopes === undefined) {
    throw new MemoryError('NOT_FOUND', 'Permission denied');
  }
  if (allowedScopes !== undefined) {
    if (!Array.isArray(allowedScopes)) {
      throw new MemoryError('INVALID', 'allowedScopes must be an array');
    }
    const parsedGrants = allowedScopes.map(grant => {
      const parsed = scopeSchema.safeParse(grant);
      if (!parsed.success) {
        throw new MemoryError('INVALID', 'Invalid grant scope');
      }
      return parsed.data;
    });
    const coveredBySingleGrant = parsedGrants.some(
      grant => containsScope(grant, projectScope) && distinctScopes.every(item => containsScope(grant, item)),
    );
    if (!coveredBySingleGrant) {
      throw new MemoryError('NOT_FOUND', 'Permission denied');
    }
  }

  if (distinctScopes.length === 0) {
    return { viewScope: projectScope, contributingScopes: [projectScope] };
  }

  const first = distinctScopes[0]!;
  const sameTeam = first.level !== 'company' && distinctScopes.every(
    source => source.level !== 'company' && source.teamId === first.teamId,
  );
  const sameProject = first.level === 'project' && distinctScopes.every(
    source => source.level === 'project' && source.projectId === first.projectId && source.teamId === first.teamId,
  );
  const viewScope: Scope = sameProject
    ? projectScope
    : sameTeam
      ? { level: 'team', companyId: projectScope.companyId, teamId: projectScope.teamId }
      : { level: 'company', companyId: projectScope.companyId };

  return { viewScope, contributingScopes: distinctScopes };
}

export function normalizeAndSortRecordRefs(refs: readonly RecordRef[]): RecordRef[] {
  if (!Array.isArray(refs)) {
    throw new MemoryError('INVALID', 'Record references must be an array');
  }
  const byKey = new Map<string, RecordRef>();
  for (const raw of refs) {
    const parsed = recordRefSchema.safeParse(raw);
    if (!parsed.success) {
      throw new MemoryError('INVALID', 'Invalid record reference');
    }
    const ref = parsed.data;
    byKey.set(`${ref.id}:${ref.revision}`, ref);
  }
  return [...byKey.values()].sort((left, right) => {
    const idCmp = compareStringsLex(left.id, right.id);
    if (idCmp !== 0) return idCmp;
    return right.revision - left.revision;
  });
}
