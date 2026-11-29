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
  | 'unsupported_aggregation'
  | 'invalid_condition';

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
  return { id: claim.id.toLowerCase(), revision: claim.revision };
}

function periodsEqual(left: ValidPeriod, right: ValidPeriod): boolean {
  return parseIsoNanos(left.start) === parseIsoNanos(right.start)
    && parseIsoNanos(left.end) === parseIsoNanos(right.end);
}

/**
 * Parse an ISO-8601 timestamp into UTC nanoseconds as a BigInt so sub-millisecond
 * ordering is preserved without floating-point or ms truncation.
 */
function parseIsoNanos(iso: string): bigint {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2}):(\d{2}))$/.exec(iso);
  if (!match) {
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? 0n : BigInt(ms) * 1_000_000n;
  }
  const [, y, m, d, hh, mm, ss, frac = '', tz, tzSign, tzH = '0', tzM = '0'] = match;
  const baseMs = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
  const paddedNanos = BigInt((frac + '000000000').slice(0, 9));
  let offsetMs = 0n;
  if (tz !== 'Z') {
    const mins = BigInt(Number(tzH) * 60 + Number(tzM));
    offsetMs = (tzSign === '+' ? 1n : -1n) * mins * 60_000n;
  }
  return BigInt(baseMs) * 1_000_000n - offsetMs * 1_000_000n + paddedNanos;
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
 */
function filterNonSupersededClaims(
  allClaims: readonly EvaluatableClaim[],
): (ActiveClaim & { readonly sourceKind?: string })[] {
  const maxRevisionById = new Map<string, number>();
  const redactedIds = new Set<string>();
  const explicitlySupersededByConfirmed = new Set<string>();
  const explicitlySupersededByAny = new Set<string>();

  for (const claim of allClaims) {
    const id = claim.id.toLowerCase();
    const prevMax = maxRevisionById.get(id) ?? 0;
    if (claim.revision > prevMax) maxRevisionById.set(id, claim.revision);

    if (!isActiveClaim(claim)) {
      redactedIds.add(id);
      continue;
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

  // Track highest revision per claim ID excluding tombstones/rejected for active lineage checks
  const highestConfirmedOrRedactedById = new Map<string, number>();
  for (const claim of allClaims) {
    const id = claim.id.toLowerCase();
    if (!isActiveClaim(claim) || claim.trustStatus === 'confirmed') {
      const prev = highestConfirmedOrRedactedById.get(id) ?? 0;
      if (claim.revision > prev) highestConfirmedOrRedactedById.set(id, claim.revision);
    }
  }

  return allClaims
    .filter(isActiveClaim)
    .filter(claim => {
      if (claim.trustStatus === 'rejected') return false;
      const id = claim.id.toLowerCase();
      const key = `${id}:${claim.revision}`;
      if (claim.trustStatus === 'confirmed') {
        if (explicitlySupersededByConfirmed.has(key)) return false;
        const maxRev = highestConfirmedOrRedactedById.get(id) ?? claim.revision;
        if (claim.revision < maxRev) return false;
        if (redactedIds.has(id) && claim.revision <= (maxRevisionById.get(id) ?? 0)) {
          // A redaction tombstone at the same or higher revision terminates the claim lineage.
          const hasTombstoneAtOrAbove = allClaims.some(
            other => !isActiveClaim(other) && other.id.toLowerCase() === id && other.revision >= claim.revision,
          );
          if (hasTombstoneAtOrAbove) return false;
        }
        return true;
      }
      if (explicitlySupersededByAny.has(key)) return false;
      const maxRev = maxRevisionById.get(id) ?? claim.revision;
      return claim.revision === maxRev;
    });
}

/**
 * Collapse multiple revisions from the same source (`evidence.id` + `locator`)
 * so one source updating `12 -> 11` across different claim IDs is not treated as a conflict.
 */
function collapsePerSource(
  claims: readonly (ActiveClaim & { readonly sourceKind?: string })[],
): (ActiveClaim & { readonly sourceKind?: string })[] {
  const bySource = new Map<string, ActiveClaim & { readonly sourceKind?: string }>();
  for (const claim of claims) {
    const sourceKey = `${claim.evidence.id.toLowerCase()}:${claim.evidence.locator}`;
    const existing = bySource.get(sourceKey);
    if (!existing) {
      bySource.set(sourceKey, claim);
      continue;
    }
    const revDiff = claim.evidence.revision - existing.evidence.revision;
    if (revDiff > 0) {
      bySource.set(sourceKey, claim);
    } else if (revDiff === 0) {
      const timeDiff = parseIsoNanos(claim.recordedAt) - parseIsoNanos(existing.recordedAt);
      if (timeDiff > 0n || (timeDiff === 0n && claim.revision > existing.revision)) {
        bySource.set(sourceKey, claim);
      }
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
    const leftNanos = parseIsoNanos(left.recordedAt);
    const rightNanos = parseIsoNanos(right.recordedAt);
    if (rightNanos > leftNanos) return 1;
    if (rightNanos < leftNanos) return -1;
    if (right.revision !== left.revision) return right.revision - left.revision;
    if (right.evidence.revision !== left.evidence.revision) return right.evidence.revision - left.evidence.revision;
    return left.id.toLowerCase().localeCompare(right.id.toLowerCase());
  });
}

function detectConfirmedConflicts(
  confirmedClaims: readonly ActiveClaim[],
  checkValueDisagreement: boolean,
): { conflicted: boolean; refs: RecordRef[] } {
  if (confirmedClaims.length === 0) return { conflicted: false, refs: [] };
  const explicitConflict = confirmedClaims.some(claim => claim.conflicted);
  const distinctValues = checkValueDisagreement
    ? new Set(confirmedClaims.map(claim => `${claim.units}:${JSON.stringify(claim.value)}`))
    : new Set<string>();
  const conflicted = explicitConflict || distinctValues.size > 1;
  return {
    conflicted,
    refs: conflicted ? confirmedClaims.map(toRecordRef) : [],
  };
}

function aggregateNumericClaims(
  aggregation: 'sum' | 'min' | 'max' | 'average',
  claims: readonly ActiveClaim[],
  expectedUnits: string,
): { ok: true; value: number; usedClaims: RecordRef[] } | { ok: false; reason: NotEvaluableReason; usedClaims: RecordRef[]; currentValue?: JsonValue; units?: string } {
  const usedClaims = claims.map(toRecordRef);
  for (const claim of claims) {
    if (claim.units !== expectedUnits) {
      return { ok: false, reason: 'unit_mismatch', usedClaims, currentValue: claim.value, units: claim.units };
    }
    if (typeof claim.value !== 'number' || !Number.isFinite(claim.value)) {
      return { ok: false, reason: 'non_numeric_value', usedClaims, currentValue: claim.value, units: claim.units };
    }
  }
  const nums = claims.map(claim => claim.value as number);
  let aggregated: number;
  switch (aggregation) {
    case 'sum':
      aggregated = nums.reduce((acc, n) => acc + n, 0);
      break;
    case 'min':
      aggregated = Math.min(...nums);
      break;
    case 'max':
      aggregated = Math.max(...nums);
      break;
    case 'average':
      aggregated = nums.reduce((acc, n) => acc + n, 0) / nums.length;
      break;
  }
  return { ok: true, value: aggregated, usedClaims };
}

/**
 * Evaluate a structured condition against current claims using two-axis time rules,
 * trust status gating, explicit aggregation dispatch, and source-precedence conflict resolution.
 */
export function evaluateCondition(
  condition: Condition,
  currentClaims: readonly EvaluatableClaim[],
  options: EvaluateConditionOptions = {},
): ConditionEvaluation {
  // Resolve supersession and redaction tombstones BEFORE period filtering.
  const activeClaims = filterNonSupersededClaims(currentClaims);
  const matchingSubjectAndMetric = activeClaims.filter(
    claim => claim.metric === condition.metric && claim.subject === condition.subject,
  );
  const periodClaims = matchingSubjectAndMetric.filter(claim => periodsEqual(claim.validPeriod, condition.period));

  const confirmedBySource = sortByPrecedence(
    collapsePerSource(periodClaims.filter(claim => claim.trustStatus === 'confirmed')),
    options,
  );
  const latestAllBySource = collapsePerSource(periodClaims);
  const proposedClaims = latestAllBySource.filter(claim => claim.trustStatus === 'proposed');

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

  const isMultiSourceAggregate =
    condition.aggregation === 'sum'
    || condition.aggregation === 'min'
    || condition.aggregation === 'max'
    || condition.aggregation === 'average';

  const conflictInfo = detectConfirmedConflicts(confirmedBySource, !isMultiSourceAggregate);

  if (
    condition.aggregation !== 'latest'
    && condition.aggregation !== 'sum'
    && condition.aggregation !== 'min'
    && condition.aggregation !== 'max'
    && condition.aggregation !== 'average'
  ) {
    return {
      status: 'not_evaluable',
      reason: 'unsupported_aggregation',
      usedClaims: [],
      conflicted: conflictInfo.conflicted,
      conflictingClaims: conflictInfo.refs,
      pendingPremises,
    };
  }

  if (confirmedBySource.length === 0) {
    const hasOtherPeriod = matchingSubjectAndMetric.length > 0 && periodClaims.length === 0;
    return {
      status: 'not_evaluable',
      reason: hasOtherPeriod ? 'period_mismatch' : 'no_confirmed_value',
      usedClaims: [],
      conflicted: false,
      conflictingClaims: [],
      pendingPremises,
    };
  }

  let effectiveValue: JsonValue;
  let effectiveUnits: string;
  let usedClaims: RecordRef[];

  if (condition.aggregation === 'latest') {
    const selected = confirmedBySource[0]!;
    usedClaims = [toRecordRef(selected)];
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
    effectiveValue = selected.value;
    effectiveUnits = selected.units;
  } else {
    const agg = aggregateNumericClaims(condition.aggregation, confirmedBySource, condition.units);
    if (!agg.ok) {
      return {
        status: 'not_evaluable',
        reason: agg.reason,
        ...(agg.currentValue !== undefined ? { currentValue: agg.currentValue } : {}),
        ...(agg.units !== undefined ? { units: agg.units } : {}),
        usedClaims: agg.usedClaims,
        conflicted: conflictInfo.conflicted,
        conflictingClaims: conflictInfo.refs,
        pendingPremises,
      };
    }
    effectiveValue = agg.value;
    effectiveUnits = condition.units;
    usedClaims = agg.usedClaims;
  }

  const compared = compareCondition(condition, effectiveValue);
  if (!compared.ok) {
    return {
      status: 'not_evaluable',
      reason: compared.reason,
      currentValue: effectiveValue,
      units: effectiveUnits,
      usedClaims,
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
    conflicted: conflictInfo.conflicted,
    conflictingClaims: conflictInfo.refs,
    pendingPremises,
  };
}
