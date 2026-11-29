import { MemoryError } from './errors.js';

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

interface ParsedTimestamp {
  readonly utcSeconds: bigint;
  readonly fractionDigits: string;
}

function civilFromDays(days: bigint): { readonly year: bigint; readonly month: bigint; readonly day: bigint } {
  const z = days + 719468n;
  const era = (z >= 0n ? z : z - 146096n) / 146097n;
  const doe = z - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const y = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp + (mp < 10n ? 3n : -9n);
  return { year: y + (month <= 2n ? 1n : 0n), month, day };
}

function daysFromCivil(year: number, month: number, day: number): bigint {
  let y = BigInt(year);
  const m = BigInt(month);
  const d = BigInt(day);
  y -= m <= 2n ? 1n : 0n;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n;
  const doy = (153n * (m + (m > 2n ? -3n : 9n)) + 2n) / 5n + d - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
}

function formatUtcTimestampFromParts(utcSeconds: bigint, fractionDigits: string): string {
  const days = utcSeconds >= 0n ? utcSeconds / 86_400n : (utcSeconds - 86_399n) / 86_400n;
  const daySeconds = utcSeconds - days * 86_400n;
  const { year, month, day } = civilFromDays(days);
  if (year < 0n || year > 9999n) {
    throw new MemoryError('INVALID', 'Timestamp offset outside supported date range');
  }
  const hour = daySeconds / 3600n;
  const minute = (daySeconds % 3600n) / 60n;
  const second = daySeconds % 60n;
  const pad2 = (n: bigint) => n.toString().padStart(2, '0');
  const trimmed = fractionDigits.replace(/0+$/, '');
  const fracPart = trimmed.length > 0 ? '.' + trimmed : '';
  return `${year.toString().padStart(4, '0')}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${fracPart}Z`;
}

function parseTimestampParts(iso: string): ParsedTimestamp {
  const match = TIMESTAMP_RE.exec(iso);
  if (!match || match[0] !== iso) {
    throw new MemoryError('INVALID', 'Invalid timestamp');
  }
  const [, y, m, d, hh, mm, ss = '00', frac = '', tzSign, tzH, tzM] = match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const hour = Number(hh);
  const minute = Number(mm);
  const second = Number(ss);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new MemoryError('INVALID', 'Invalid timestamp');
  }

  const days = daysFromCivil(year, month, day);
  const roundTrip = civilFromDays(days);
  if (roundTrip.year !== BigInt(year) || roundTrip.month !== BigInt(month) || roundTrip.day !== BigInt(day)) {
    throw new MemoryError('INVALID', 'Invalid timestamp');
  }

  let offsetSeconds = 0n;
  if (tzSign !== undefined && tzH !== undefined && tzM !== undefined) {
    const offsetHour = Number(tzH);
    const offsetMinute = Number(tzM);
    if (offsetMinute > 59 || offsetHour > 24 || (offsetHour === 24 && offsetMinute > 0)) {
      throw new MemoryError('INVALID', 'Invalid timestamp');
    }
    const totalOffsetMinutes = BigInt(offsetHour * 60 + offsetMinute);
    offsetSeconds = (tzSign === '+' ? 1n : -1n) * totalOffsetMinutes * 60n;
  }

  const utcSeconds = days * 86_400n + BigInt(hour * 3600 + minute * 60 + second) - offsetSeconds;
  return {
    utcSeconds,
    fractionDigits: frac.replace(/0+$/, ''),
  };
}

/**
 * Parse an ISO-8601 timestamp (including Z, +HH:MM, and +HHMM offsets) into UTC
 * nanoseconds since the Unix epoch as a BigInt, truncating beyond nine fractional digits.
 */
export function parseTimestampNanos(iso: string): bigint {
  const { utcSeconds, fractionDigits } = parseTimestampParts(iso);
  const paddedNanos = BigInt((fractionDigits + '000000000').slice(0, 9));
  return utcSeconds * 1_000_000_000n + paddedNanos;
}

/**
 * Format a BigInt nanosecond epoch instant in canonical UTC form (`Z` suffix, seconds always
 * present, exact non-zero fraction with trailing zeros trimmed), using pure integer math.
 */
export function formatTimestampNanos(nanos: bigint): string {
  const utcSeconds = nanos >= 0n
    ? nanos / 1_000_000_000n
    : (nanos - 999_999_999n) / 1_000_000_000n;
  const remNanos = nanos - utcSeconds * 1_000_000_000n;
  const fractionDigits = remNanos === 0n ? '' : remNanos.toString().padStart(9, '0').replace(/0+$/, '');
  return formatUtcTimestampFromParts(utcSeconds, fractionDigits);
}

/**
 * Format any valid ISO-8601 timestamp in canonical UTC form at full precision
 * (`Z` suffix, seconds always present, exact fraction with trailing zeros trimmed).
 */
export function formatTimestampUtc(iso: string): string {
  const { utcSeconds, fractionDigits } = parseTimestampParts(iso);
  return formatUtcTimestampFromParts(utcSeconds, fractionDigits);
}

/**
 * Compare two ISO-8601 timestamps without truncating sub-millisecond fractional digits.
 * Returns -1 if left < right, 0 if equal instants, 1 if left > right.
 */
export function compareTimestamps(left: string, right: string): -1 | 0 | 1 {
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

/** Validate against the same grammar used by comparison and arithmetic. */
export function isValidTimestamp(iso: string): boolean {
  try {
    parseTimestampParts(iso);
    return true;
  } catch (error) {
    if (error instanceof MemoryError) return false;
    throw error;
  }
}

/** Add milliseconds using exact decimal arithmetic, retaining all timestamp fractional digits. */
export function addTimestampMilliseconds(iso: string, milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) {
    throw new MemoryError('INVALID', 'Invalid timestamp offset');
  }
  const { utcSeconds, fractionDigits } = parseTimestampParts(iso);
  // Number.toString supplies the configured decimal duration, including scientific notation.
  const [mantissa, exponent = '0'] = milliseconds.toString().split('e');
  const [whole, fraction = ''] = mantissa!.split('.');
  const places = fraction.length - Number(exponent) + 3;
  const width = Math.max(3, fractionDigits.length, places);
  const scale = 10n ** BigInt(width);
  const offset = BigInt(whole! + fraction) * 10n ** BigInt(width - places);
  const total = utcSeconds * scale + BigInt(fractionDigits.padEnd(width, '0')) + offset;
  // BigInt division truncates toward zero, so normalize negative fractional instants.
  const seconds = total >= 0n ? total / scale : (total - scale + 1n) / scale;
  const remainder = total - seconds * scale;
  const digits = remainder.toString().padStart(width, '0').replace(/0+$/, '');
  return formatUtcTimestampFromParts(seconds, digits);
}
