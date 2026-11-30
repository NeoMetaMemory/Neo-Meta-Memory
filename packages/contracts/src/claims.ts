import type { ActiveClaim, JsonValue } from './entities.js';
import { compareTimestamps, formatTimestampUtc } from './timestamps.js';

/** A measurement cell is independent of its recording time and source. */
export function claimCellKey(claim: ActiveClaim): string {
  return JSON.stringify([claim.metric, claim.subject, claim.type,
    formatTimestampUtc(claim.validPeriod.start), formatTimestampUtc(claim.validPeriod.end)]);
}

function canonicalValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalValue(value[key]!) ]));
  }
  return value;
}

export function claimMeasurementKey(claim: ActiveClaim): string {
  return JSON.stringify([claim.units, canonicalValue(claim.value)]);
}

/** Confirmed measurements outrank proposed measurements. */
export function compareClaimTrust(left: ActiveClaim, right: ActiveClaim): number {
  return Number(right.trustStatus === 'confirmed') - Number(left.trustStatus === 'confirmed');
}

/** Newest first, with stable tie-breaking for simultaneous reports. */
export function compareClaimRecency(left: ActiveClaim, right: ActiveClaim): number {
  return compareTimestamps(right.recordedAt, left.recordedAt) ||
    right.revision - left.revision || left.id.localeCompare(right.id);
}
