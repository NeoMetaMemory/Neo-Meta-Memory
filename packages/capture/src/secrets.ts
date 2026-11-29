import { idSchema, MemoryError } from '@nmm/contracts';

export type SecretKind = 'aws-key' | 'github-token' | 'gitlab-token' | 'slack-token'
  | 'private-key' | 'bearer-token' | 'credential-assignment';
export interface SecretFinding {
  /** Half-open UTF-16 offsets into the original text. */
  start: number;
  end: number;
  kind: SecretKind;
  message: string;
}
export type SecretPolicy = 'replace' | 'reject';
export type SecretPolicyResult =
  | { status: 'accepted'; text: string; findings: SecretFinding[] }
  | { status: 'rejected'; reason: 'secret-detected' | 'handles-required'; findings: SecretFinding[] };

const patterns: ReadonlyArray<readonly [SecretKind, RegExp]> = [
  ['aws-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_])/g],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g],
  ['private-key', /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g],
  ['bearer-token', /\bBearer[ \t]+([A-Za-z0-9._~+\/=-]{8,})/gi],
];

// Capture only the value, including for JSON properties and quoted values.
// Match indices avoid copying values to findings.
const assignment = /\b(?:password|passwd|pwd|api[_-]?key|client[_-]?secret|access[_-]?token|secret[_-]?key|aws_secret_access_key|token|secret)["']?\s*[:=]\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;{}\[\]<>\x60]+))/gdi;
const handleMarker = /^\[credential:[0-9a-f-]{36}\]$/i;

function highEntropy(value: string): boolean {
  if (value.length < 12 || handleMarker.test(value)) return false;
  const frequencies = new Map<string, number>();
  for (const character of value) frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of frequencies.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy >= 3;
}

function finding(kind: SecretKind, start: number, end: number): SecretFinding {
  return { start, end, kind, message: 'Potential credential detected' };
}

/** Scan text without retaining matched values, logging, or mutating input. */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const [kind, pattern] of patterns) {
    for (const match of text.matchAll(pattern)) {
      let start = match.index;
      const value = kind === 'bearer-token' ? match[1]! : match[0];
      if (kind === 'bearer-token') start += match[0].length - value.length;
      findings.push(finding(kind, start, start + value.length));
    }
  }
  for (const match of text.matchAll(assignment)) {
    const group = [1, 2, 3].find(index => match[index] !== undefined);
    if (group === undefined || !highEntropy(match[group]!)) continue;
    const span = match.indices?.[group];
    if (span) findings.push(finding('credential-assignment', span[0], span[1]));
  }

  // Overlapping matches must be replaced exactly once.
  findings.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: SecretFinding[] = [];
  for (const current of findings) {
    const previous = merged.at(-1);
    if (previous && current.start < previous.end) {
      previous.end = Math.max(previous.end, current.end);
      if (previous.kind === 'credential-assignment') previous.kind = current.kind;
    } else {
      merged.push(current);
    }
  }
  return merged;
}

/**
 * Apply policy to original text. For replacement, supply one already-issued
 * opaque credential handle for each finding in scan order. The caller is
 * responsible for storing values through its authorized credential provider.
 */
export function applySecretPolicy(
  text: string, policy: SecretPolicy, handles: readonly string[] = [],
): SecretPolicyResult {
  if (policy !== 'replace' && policy !== 'reject') throw new MemoryError('INVALID', 'Invalid secret policy');
  const findings = scanSecrets(text);
  if (findings.length === 0) return { status: 'accepted', text, findings };
  if (policy === 'reject') return { status: 'rejected', reason: 'secret-detected', findings };
  if (handles.length !== findings.length || handles.some(handle => !idSchema.safeParse(handle).success)) {
    return { status: 'rejected', reason: 'handles-required', findings };
  }
  let sanitized = '';
  let offset = 0;
  for (const [index, match] of findings.entries()) {
    sanitized += text.slice(offset, match.start) + '[credential:' + handles[index] + ']';
    offset = match.end;
  }
  sanitized += text.slice(offset);
  return { status: 'accepted', text: sanitized, findings };
}
