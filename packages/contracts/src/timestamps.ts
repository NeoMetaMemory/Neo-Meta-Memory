import { MemoryError } from './errors.js';

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

interface ParsedTimestamp {
  readonly utcSeconds: bigint;
  readonly fractionDigits: string;
}

function parseTimestampParts(iso: string): ParsedTimestamp {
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
 * nanoseconds since the Unix epoch as a BigInt, preserving sub-millisecond order.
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
