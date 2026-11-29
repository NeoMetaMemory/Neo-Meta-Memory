import { MemoryError } from './errors.js';

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):?(\d{2}))$/;

interface ParsedTimestamp {
  readonly utcSeconds: bigint;
  readonly fractionDigits: string;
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
    const totalOffsetMinutes = BigInt(offsetHour * 60 + offsetMinute);
    offsetSeconds = (tzSign === '+' ? 1n : -1n) * totalOffsetMinutes * 60n;
  }

  const utcSeconds = BigInt(Math.trunc(utcDate.getTime() / 1000)) - offsetSeconds;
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
  const date = new Date(Number(seconds) * 1000);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) {
    throw new MemoryError('INVALID', 'Timestamp offset outside supported date range');
  }
  const digits = remainder.toString().padStart(width, '0').replace(/0+$/, '').padEnd(3, '0');
  return date.toISOString().slice(0, -4) + digits + 'Z';
}
