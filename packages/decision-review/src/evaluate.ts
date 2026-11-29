import type { Claim, Condition, JsonValue, RecordRef, ValidPeriod } from '@nmm/contracts';

export type ActiveClaim = Extract<Claim, { type: string }>;
export type TrustStatus = ActiveClaim['trustStatus'];
export type EvaluatableClaim = Claim & { readonly sourceKind?: string };

export interface EvaluateConditionOptions {
  /** Ordered source kinds (highest precedence first). Unlisted kinds rank lowest. */
  readonly sourcePrecedence?: readonly string[];
  /** Optional map of evidenceId or claimId -> sourceKind when claims omit sourceKind. */
  readonly sourceKinds?: Readonly<Record<string, string>>;
  /** Optional custom resolver for a claim's source kind. */
  readonly sourceKindOf?: (claim: ActiveClaim) => string | undefined;
}

export interface PendingPremise {
  readonly claimRef: RecordRef;
  readonly evidenceRef: RecordRef;
  readonly value: JsonValue;
  readonly units: string;
  readonly reason: 'proposed_crosses_condition';
}

export type NotEvaluableReason =
  | 'no_confirmed_value'
  | 'period_mismatch'
  | 'unit_mismatch'
  | 'non_numeric_value'
  | 'unsupported_aggregation';

export interface ConditionEvaluation {
  readonly status: 'satisfied' | 'violated' | 'not_evaluable';
  readonly reason?: NotEvaluableReason;
  readonly currentValue?: JsonValue;
  readonly units?: string;
  readonly usedClaims: readonly RecordRef[];
  readonly conflicted: boolean;
  readonly conflictingClaims: readonly RecordRef[];
  readonly pendingPremises: readonly PendingPremise[];
}

function isActiveClaim(claim: EvaluatableClaim): claim is ActiveClaim & { readonly sourceKind?: string } {
  return 'type' in claim && 'trustStatus' in claim;
}

function toRecordRef(claim: ActiveClaim): RecordRef {
  return { id: claim.id, revision: claim.revision };
}

function periodsEqual(left: ValidPeriod, right: ValidPeriod): boolean {
  return Date.parse(left.start) === Date.parse(right.start) && Date.parse(left.end) === Date.parse(right.end);
}

function compareCondition(condition: Condition, value: JsonValue): { ok: true; passed: boolean } | { ok: false; reason: NotEvaluableReason } {
  if (condition.operator === '==') {
    return { ok: true, passed: value === condition.value };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: 'non_numeric_value' };
  }
  if (condition.operator === 'between') {
    const [min, max] = condition.value as readonly [number, number];
    return { ok: true, passed: value >= min && value <= max };
  }
  const target = condition.value as number;
  switch (condition.operator) {
    case '>=': return { ok: true, passed: value >= target };
    case '>': return { ok: true, passed: value > target };
    case '<=': return { ok: true, passed: value <= target };
    case '<': return { ok: true, passed: value < target };
  }
}

function resolveSourceKind(claim: ActiveClaim & { readonly sourceKind?: string }, options: EvaluateConditionOptions): string {
  return options.sourceKindOf?.(claim)
    ?? options.sourceKinds?.[claim.evidence.id]
    ?? options.sourceKinds?.[claim.id]
    ?? claim.sourceKind
    ?? claim.author.kind;
}

function selectActiveRevisionLineage(claims: readonly (ActiveClaim & { readonly sourceKind?: string })[]): (ActiveClaim & { readonly sourceKind?: string })[] {
  const supersededKeys = new Set<string>();
  const highestRevisionById = new Map<string, number>();
  for (const claim of claims) {
    if (claim.supersedes) {
      supersededKeys.add(`${claim.supersedes.id}:${claim.supersedes.revision}`);
    }
    const prev = highestRevisionById.get(claim.id) ?? 0;
    if (claim.revision > prev) highestRevisionById.set(claim.id, claim.revision);
  }
  return claims.filter(claim =>
    !supersededKeys.has(`${claim.id}:${claim.revision}`) && claim.revision === highestRevisionById.get(claim.id),
  );
}

function sortByPrecedence(
  claims: readonly (ActiveClaim & { readonly sourceKind?: string })[],
  options: EvaluateConditionOptions,
): (ActiveClaim & { readonly sourceKind?: string })[] {
  const precedence = options.sourcePrecedence ?? [];
  const rank = (claim: ActiveClaim & { readonly sourceKind?: string }) => {
    const kind = resolveSourceKind(claim, options);
    const index = precedence.indexOf(kind);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return [...claims].sort((left, right) => {
    const rankDiff = rank(left) - rank(right);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(right.recordedAt) - Date.parse(left.recordedAt);
    if (timeDiff !== 0) return timeDiff;
    return right.revision - left.revision;
  });
}

function detectConflicts(claims: readonly ActiveClaim[]): { conflicted: boolean; refs: RecordRef[] } {
  if (claims.length === 0) return { conflicted: false, refs: [] };
  const explicitConflict = claims.some(claim => claim.conflicted);
  const distinctValues = new Set(claims.map(claim => `${claim.units}:${JSON.stringify(claim.value)}`));
  const conflicted = explicitConflict || distinctValues.size > 1;
  return {
    conflicted,
    refs: conflicted ? claims.map(toRecordRef) : [],
  };
}

/**
 * Evaluate a structured condition against current claims using two-axis time rules,
 * trust status gating, and source-precedence conflict resolution.
 */
export function evaluateCondition(
  condition: Condition,
  currentClaims: readonly EvaluatableClaim[],
  options: EvaluateConditionOptions = {},
): ConditionEvaluation {
  const matchingSubjectAndMetric = currentClaims
    .filter(isActiveClaim)
    .filter(claim =>
      claim.trustStatus !== 'rejected'
      && claim.metric === condition.metric
      && claim.subject === condition.subject,
    );

  const periodClaims = matchingSubjectAndMetric.filter(claim => periodsEqual(claim.validPeriod, condition.period));
  const nonSupersededAll = selectActiveRevisionLineage(periodClaims);
  const confirmedClaims = sortByPrecedence(
    selectActiveRevisionLineage(periodClaims.filter(claim => claim.trustStatus === 'confirmed')),
    options,
  );
  const proposedClaims = nonSupersededAll.filter(claim => claim.trustStatus === 'proposed');

  const pendingPremises: PendingPremise[] = [];
  for (const proposed of proposedClaims) {
    if (proposed.units !== condition.units) continue;
    const compared = compareCondition(condition, proposed.value);
    if (compared.ok && !compared.passed) {
      pendingPremises.push({
        claimRef: toRecordRef(proposed),
        evidenceRef: { id: proposed.evidence.id, revision: proposed.evidence.revision },
        value: proposed.value,
        units: proposed.units,
        reason: 'proposed_crosses_condition',
      });
    }
  }

  const conflictInfo = detectConflicts(nonSupersededAll);
  const selected = confirmedClaims[0];

  if (!selected) {
    const hasOtherPeriod = matchingSubjectAndMetric.length > 0 && periodClaims.length === 0;
    return {
      status: 'not_evaluable',
      reason: hasOtherPeriod ? 'period_mismatch' : 'no_confirmed_value',
      usedClaims: [],
      conflicted: conflictInfo.conflicted,
      conflictingClaims: conflictInfo.refs,
      pendingPremises,
    };
  }

  const usedClaims = [toRecordRef(selected)];
  if (selected.units !== condition.units) {
    return {
      status: 'not_evaluable',
      reason: 'unit_mismatch',
      currentValue: selected.value,
      units: selected.units,
      usedClaims,
      conflicted: conflictInfo.conflicted,
      conflictingClaims: conflictInfo.refs,
      pendingPremises,
    };
  }

  const compared = compareCondition(condition, selected.value);
  if (!compared.ok) {
    return {
      status: 'not_evaluable',
      reason: compared.reason,
      currentValue: selected.value,
      units: selected.units,
      usedClaims,
      conflicted: conflictInfo.conflicted,
      conflictingClaims: conflictInfo.refs,
      pendingPremises,
    };
  }

  return {
    status: compared.passed ? 'satisfied' : 'violated',
    currentValue: selected.value,
    units: selected.units,
    usedClaims,
    conflicted: conflictInfo.conflicted,
    conflictingClaims: conflictInfo.refs,
    pendingPremises,
  };
}
