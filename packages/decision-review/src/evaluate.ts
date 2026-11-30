import { claimMeasurementKey, compareClaimTrust, compareTimestamps, isValidTimestamp, normalizeCondition } from '@nmm/contracts';
import type { Claim, Condition, JsonValue, RecordRef, ValidPeriod } from '@nmm/contracts';

export type ActiveClaim = Extract<Claim, { type: string }>;
export type TrustStatus = ActiveClaim['trustStatus'];
export type EvaluatableClaim = Claim & { readonly sourceKind?: string };

/** Relative numeric tolerance applied when evaluating `==` on finite numbers. */
export const NUMERIC_EQUALITY_RELATIVE_TOLERANCE = 1e-9;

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
  | 'aggregation_unsupported_in_m1'
  | 'invalid_condition'
  | 'invalid_timestamp';

export interface ConditionEvaluation {
  readonly status: 'satisfied' | 'violated' | 'not_evaluable';
  readonly reason?: NotEvaluableReason;
  readonly currentValue?: JsonValue;
  readonly units?: string;
  readonly usedClaims: readonly RecordRef[];
  /** Current claim revisions matching the condition, before per-source value selection. */
  readonly premiseClaims: readonly RecordRef[];
  readonly conflicted: boolean;
  readonly conflictingClaims: readonly RecordRef[];
  readonly pendingPremises: readonly PendingPremise[];
}

function isActiveClaim(claim: EvaluatableClaim): claim is ActiveClaim & { readonly sourceKind?: string } {
  return 'type' in claim && 'trustStatus' in claim;
}

function toRecordRef(claim: ActiveClaim): RecordRef {
  return { id: claim.id.toLowerCase(), revision: claim.revision };
}

function periodsEqual(left: ValidPeriod, right: ValidPeriod): boolean {
  return compareTimestamps(left.start, right.start) === 0
    && compareTimestamps(left.end, right.end) === 0;
}

function numbersAlmostEqual(actual: number, target: number): boolean {
  if (actual === target) return true;
  const scale = Math.max(Math.abs(actual), Math.abs(target));
  return Math.abs(actual - target) <= NUMERIC_EQUALITY_RELATIVE_TOLERANCE * scale;
}

function compareCondition(
  condition: Condition,
  value: JsonValue,
): { ok: true; passed: boolean } | { ok: false; reason: NotEvaluableReason } {
  if (condition.operator === '==') {
    if (typeof condition.value === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, reason: 'non_numeric_value' };
      }
      return { ok: true, passed: numbersAlmostEqual(value, condition.value) };
    }
    return { ok: true, passed: value === condition.value };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: 'non_numeric_value' };
  }
  if (condition.operator === 'between') {
    if (!Array.isArray(condition.value) || condition.value.length !== 2) {
      return { ok: false, reason: 'invalid_condition' };
    }
    const [min, max] = condition.value;
    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(min) || !Number.isFinite(max) || min > max) {
      return { ok: false, reason: 'invalid_condition' };
    }
    return { ok: true, passed: value >= min && value <= max };
  }
  const target = condition.value;
  if (typeof target !== 'number' || !Number.isFinite(target)) {
    return { ok: false, reason: 'invalid_condition' };
  }
  switch (condition.operator) {
    case '>=': return { ok: true, passed: value >= target };
    case '>': return { ok: true, passed: value > target };
    case '<=': return { ok: true, passed: value <= target };
    case '<': return { ok: true, passed: value < target };
  }
}

function resolveSourceKind(claim: ActiveClaim & { readonly sourceKind?: string }, options: EvaluateConditionOptions): string {
  return options.sourceKindOf?.(claim)
    ?? options.sourceKinds?.[claim.evidence.id.toLowerCase()]
    ?? options.sourceKinds?.[claim.evidence.id]
    ?? options.sourceKinds?.[claim.id.toLowerCase()]
    ?? options.sourceKinds?.[claim.id]
    ?? claim.sourceKind
    ?? claim.author.kind;
}

/**
 * Resolve claim-ID lineage and redaction tombstones across ALL claims before
 * filtering by period or subject so superseded/redacted claims never reappear.
 * A tombstone terminates the entire connected supersession lineage across all trust statuses.
 */
function filterNonSupersededClaims(
  allClaims: readonly EvaluatableClaim[],
): (ActiveClaim & { readonly sourceKind?: string })[] {
  const redactedIds = new Set<string>();
  const neighbors = new Map<string, Set<string>>();
  function connect(from: string, to: string): void {
    let linked = neighbors.get(from);
    if (!linked) {
      linked = new Set<string>();
      neighbors.set(from, linked);
    }
    linked.add(to);
  }
  for (const claim of allClaims) {
    const id = claim.id.toLowerCase();
    if (!isActiveClaim(claim)) redactedIds.add(id);
    if (claim.supersedes) {
      const target = claim.supersedes.id.toLowerCase();
      connect(id, target);
      connect(target, id);
    }
  }
  // Walk both directions, including rejected claims and historical revisions.
  // The visited set also guards against malformed cycles.
  const queue = [...redactedIds];
  for (let i = 0; i < queue.length; i++) {
    for (const linked of neighbors.get(queue[i]!) ?? []) {
      if (redactedIds.has(linked)) continue;
      redactedIds.add(linked);
      queue.push(linked);
    }
  }

  const maxRevisionById = new Map<string, number>();
  const highestConfirmedById = new Map<string, number>();
  const explicitlySupersededByConfirmed = new Set<string>();
  const explicitlySupersededByAny = new Set<string>();

  for (const claim of allClaims) {
    if (!isActiveClaim(claim)) continue;
    const id = claim.id.toLowerCase();
    if (redactedIds.has(id)) continue;

    const prevMax = maxRevisionById.get(id) ?? 0;
    if (claim.revision > prevMax) maxRevisionById.set(id, claim.revision);

    if (claim.trustStatus === 'confirmed') {
      const prevConfirmed = highestConfirmedById.get(id) ?? 0;
      if (claim.revision > prevConfirmed) highestConfirmedById.set(id, claim.revision);
    }

    if (claim.trustStatus === 'rejected') continue;
    if (claim.supersedes) {
      const targetKey = `${claim.supersedes.id.toLowerCase()}:${claim.supersedes.revision}`;
      explicitlySupersededByAny.add(targetKey);
      if (claim.trustStatus === 'confirmed') {
        explicitlySupersededByConfirmed.add(targetKey);
      }
    }
  }

  return allClaims
    .filter(isActiveClaim)
    .filter(claim => {
      const id = claim.id.toLowerCase();
      if (redactedIds.has(id) || claim.trustStatus === 'rejected') return false;
      const key = `${id}:${claim.revision}`;
      if (claim.trustStatus === 'confirmed') {
        if (explicitlySupersededByConfirmed.has(key)) return false;
        const maxConfirmed = highestConfirmedById.get(id) ?? claim.revision;
        return claim.revision >= maxConfirmed;
      }
      if (explicitlySupersededByAny.has(key)) return false;
      const maxRev = maxRevisionById.get(id) ?? claim.revision;
      return claim.revision === maxRev;
    });
}

/**
 * Total recency order independent of input ordering:
 * latest recordedAt -> highest revision -> lowercase claim ID (lexicographic).
 */
function compareClaimRecency(left: ActiveClaim, right: ActiveClaim): number {
  const timeCmp = compareTimestamps(right.recordedAt, left.recordedAt);
  if (timeCmp !== 0) return timeCmp;
  if (right.revision !== left.revision) return right.revision - left.revision;
  const leftId = left.id.toLowerCase();
  const rightId = right.id.toLowerCase();
  if (leftId !== rightId) return leftId < rightId ? -1 : 1;
  // Fallback only for malformed duplicate (id, revision) pairs so input reversal cannot change outcome.
  const leftVal = `${left.units}:${JSON.stringify(left.value)}`;
  const rightVal = `${right.units}:${JSON.stringify(right.value)}`;
  if (leftVal !== rightVal) return leftVal < rightVal ? -1 : 1;
  return 0;
}

/**
 * Collapse multiple reports from the same source ID (regardless of locator)
 * so one source updating e.g. `$.value` -> `$.count` is not treated as a conflict.
 */
function collapsePerSource(
  claims: readonly (ActiveClaim & { readonly sourceKind?: string })[],
): (ActiveClaim & { readonly sourceKind?: string })[] {
  const bySource = new Map<string, ActiveClaim & { readonly sourceKind?: string }>();
  for (const claim of claims) {
    const sourceKey = claim.evidence.id.toLowerCase();
    const existing = bySource.get(sourceKey);
    // Same per-source selection as storage queryClaims: confirmed beats proposed, then recency.
    if (!existing || (compareClaimTrust(claim, existing) || compareClaimRecency(claim, existing)) < 0) {
      bySource.set(sourceKey, claim);
    }
  }
  return [...bySource.values()];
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
    return compareClaimRecency(left, right);
  });
}

function detectConfirmedConflicts(
  confirmedClaims: readonly ActiveClaim[],
): { conflicted: boolean; refs: RecordRef[] } {
  if (confirmedClaims.length === 0) return { conflicted: false, refs: [] };
  const distinctValues = new Set(confirmedClaims.map(claimMeasurementKey));
  const conflicted = distinctValues.size > 1;
  return {
    conflicted,
    refs: conflicted ? confirmedClaims.map(toRecordRef) : [],
  };
}

/**
 * Evaluate a structured condition against current claims using two-axis time rules,
 * trust status gating, M1 single-value semantics, and source-precedence conflict resolution.
 */
export function evaluateCondition(
  condition: Condition,
  currentClaims: readonly EvaluatableClaim[],
  options: EvaluateConditionOptions = {},
): ConditionEvaluation {
  // Validate even singleton inputs that never reach a recency comparison.
  if (!isValidTimestamp(condition.period.start) || !isValidTimestamp(condition.period.end)
    || currentClaims.some(claim => isActiveClaim(claim)
      ? !isValidTimestamp(claim.recordedAt) || !isValidTimestamp(claim.validPeriod.start)
        || !isValidTimestamp(claim.validPeriod.end)
      : !isValidTimestamp(claim.redactedAt))) {
    return {
      status: 'not_evaluable',
      reason: 'invalid_timestamp',
      usedClaims: [],
      premiseClaims: [],
      conflicted: false,
      conflictingClaims: [],
      pendingPremises: [],
    };
  }

  const normalizedCondition = normalizeCondition(condition);
  // Resolve supersession and redaction tombstones BEFORE period filtering.
  const activeClaims = filterNonSupersededClaims(currentClaims);
  const matchingSubjectAndMetric = activeClaims.filter(
    claim => claim.metric === normalizedCondition.metric && claim.subject === normalizedCondition.subject,
  );
  const periodClaims = matchingSubjectAndMetric.filter(claim => periodsEqual(claim.validPeriod, normalizedCondition.period));
  const premiseClaims = periodClaims.filter(claim => claim.units === normalizedCondition.units)
    .sort(compareClaimRecency).map(toRecordRef);
  if (normalizedCondition.aggregation !== 'latest') {
    return {
      status: 'not_evaluable',
      reason: 'aggregation_unsupported_in_m1',
      usedClaims: [],
      premiseClaims,
      conflicted: false,
      conflictingClaims: [],
      pendingPremises: [],
    };
  }

  const confirmedBySource = sortByPrecedence(
    collapsePerSource(periodClaims.filter(claim => claim.trustStatus === 'confirmed')),
    options,
  );
  const latestAllBySource = collapsePerSource(periodClaims);
  const proposedClaims = latestAllBySource.filter(claim => claim.trustStatus === 'proposed').sort(compareClaimRecency);

  const pendingPremises: PendingPremise[] = [];
  for (const proposed of proposedClaims) {
    if (proposed.units !== condition.units) continue;
    const compared = compareCondition(condition, proposed.value);
    if (compared.ok && !compared.passed) {
      pendingPremises.push({
        claimRef: toRecordRef(proposed),
        evidenceRef: { id: proposed.evidence.id.toLowerCase(), revision: proposed.evidence.revision },
        value: proposed.value,
        units: proposed.units,
        reason: 'proposed_crosses_condition',
      });
    }
  }

  const conflictInfo = detectConfirmedConflicts(confirmedBySource);

  if (confirmedBySource.length === 0) {
    const hasOtherPeriod = matchingSubjectAndMetric.length > 0 && periodClaims.length === 0;
    return {
      status: 'not_evaluable',
      reason: hasOtherPeriod ? 'period_mismatch' : 'no_confirmed_value',
      usedClaims: [],
      premiseClaims,
      conflicted: false,
      conflictingClaims: [],
      pendingPremises,
    };
  }

  const selected = confirmedBySource[0]!;
  const usedClaims = [toRecordRef(selected)];
  if (selected.units !== condition.units) {
    return {
      status: 'not_evaluable',
      reason: 'unit_mismatch',
      currentValue: selected.value,
      units: selected.units,
      usedClaims,
      premiseClaims,
      conflicted: conflictInfo.conflicted,
      conflictingClaims: conflictInfo.refs,
      pendingPremises,
    };
  }
  const effectiveValue = selected.value;
  const effectiveUnits = selected.units;

  const compared = compareCondition(condition, effectiveValue);
  if (!compared.ok) {
    return {
      status: 'not_evaluable',
      reason: compared.reason,
      currentValue: effectiveValue,
      units: effectiveUnits,
      usedClaims,
      premiseClaims,
      conflicted: conflictInfo.conflicted,
      conflictingClaims: conflictInfo.refs,
      pendingPremises,
    };
  }

  return {
    status: compared.passed ? 'satisfied' : 'violated',
    currentValue: effectiveValue,
    units: effectiveUnits,
    usedClaims,
    premiseClaims,
    conflicted: conflictInfo.conflicted,
    conflictingClaims: conflictInfo.refs,
    pendingPremises,
  };
}
