import { idSchema, MemoryError } from '@nmm/contracts';
import type { JsonValue } from '@nmm/contracts';

export type SecretKind =
  | 'aws-key'
  | 'github-token'
  | 'gitlab-token'
  | 'slack-token'
  | 'stripe-key'
  | 'google-api-key'
  | 'jwt'
  | 'private-key'
  | 'uri-credential'
  | 'bearer-token'
  | 'credential-assignment';

export interface SecretFinding {
  /** Half-open UTF-16 offsets into the original text. */
  start: number;
  end: number;
  kind: SecretKind;
  message: string;
}

export interface JsonSecretFinding extends SecretFinding {
  /** JSON path to the affected key or string leaf. */
  path: string;
}

export type SecretPolicy = 'replace' | 'reject';
export type SecretPolicyResult =
  | { status: 'accepted'; text: string; findings: SecretFinding[] }
  | { status: 'rejected'; reason: 'secret-detected' | 'handles-required'; findings: SecretFinding[] };

export type JsonSecretPolicyResult =
  | { status: 'accepted'; value: JsonValue; findings: JsonSecretFinding[] }
  | { status: 'rejected'; reason: 'secret-detected' | 'handles-required'; findings: JsonSecretFinding[] };

const patterns: ReadonlyArray<readonly [SecretKind, RegExp]> = [
  ['aws-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})(?![A-Za-z0-9_])/g],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/g],
  ['stripe-key', /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}(?![0-9A-Za-z])/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g],
  ['private-key', /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g],
  ['uri-credential', /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:([^@\s/]+)@[^\s/]+/gd],
  ['bearer-token', /(Authorization[ \t]*:[ \t]*)?\bBearer[ \t]+([A-Za-z0-9._~+\/=-]{8,})/gdi],
];

const snakeKeySource =
  '(?:[A-Za-z0-9_-]*[_-])?(?:password|passwd|pwd|api[_-]?key|client[_-]?secret|access[_-]?token|secret[_-]?key|aws_secret_access_key|secret|token)';
const camelKeySource =
  '[a-z0-9]+(?:Password|Passwd|Pwd|ApiKey|ClientSecret|AccessToken|SecretKey|Secret|Token)';
const valueSource = '(?:"([^"\\r\\n]+)"|\'([^\'\\r\\n]+)\'|([^\\s"\',;{}\\[\\]<>\\x60]+))';

const assignmentPatterns: readonly RegExp[] = [
  new RegExp(`(?:^|["'\\s,{;])${snakeKeySource}["']?\\s*[:=]\\s*${valueSource}`, 'gdi'),
  new RegExp(`(?:^|["'\\s,{;])${camelKeySource}["']?\\s*[:=]\\s*${valueSource}`, 'gd'),
];

const credentialKeyNameRegex = new RegExp(`^(?:${snakeKeySource})$`, 'i');
const camelCredentialKeyNameRegex = new RegExp(`^(?:${camelKeySource})$`);
const handleMarker = /^\[credential:[0-9a-f-]{36}\]$/i;
const bareUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex64 = /^[0-9a-f]{64}$/i;

function shannonEntropy(value: string): number {
  const frequencies = new Map<string, number>();
  for (const character of value) frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
  let entropy = 0;
  for (const count of frequencies.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function highEntropy(value: string): boolean {
  if (value.length < 12 || handleMarker.test(value)) return false;
  return shannonEntropy(value) >= 3;
}

function isAssignmentSecret(value: string): boolean {
  if (handleMarker.test(value) || bareUuid.test(value) || hex64.test(value)) return false;
  return highEntropy(value);
}

function isTokenLikeBearer(value: string): boolean {
  if (handleMarker.test(value) || bareUuid.test(value) || value.length < 16) return false;
  if (!highEntropy(value)) return false;
  const classes = [
    /[A-Z]/.test(value),
    /[a-z]/.test(value),
    /[0-9]/.test(value),
    /[._~+/=]/.test(value),
  ].filter(Boolean).length;
  return classes >= 2;
}

function isCredentialKeyName(key: string): boolean {
  return credentialKeyNameRegex.test(key) || camelCredentialKeyNameRegex.test(key);
}

function finding(kind: SecretKind, start: number, end: number): SecretFinding {
  return { start, end, kind, message: 'Potential credential detected' };
}

/** Scan text without retaining matched values, logging, or mutating input. */
export function scanSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const [kind, pattern] of patterns) {
    for (const match of text.matchAll(pattern)) {
      if (kind === 'uri-credential') {
        const value = match[1];
        const span = match.indices?.[1];
        if (!value || !span || handleMarker.test(value)) continue;
        findings.push(finding(kind, span[0], span[1]));
      } else if (kind === 'bearer-token') {
        const hasAuthHeader = match[1] !== undefined;
        const value = match[2];
        const span = match.indices?.[2];
        if (!value || !span) continue;
        if (!hasAuthHeader && !isTokenLikeBearer(value)) continue;
        findings.push(finding(kind, span[0], span[1]));
      } else {
        const start = match.index;
        findings.push(finding(kind, start, start + match[0].length));
      }
    }
  }
  for (const assignment of assignmentPatterns) {
    for (const match of text.matchAll(assignment)) {
      const group = [1, 2, 3].find(index => match[index] !== undefined);
      if (group === undefined || !isAssignmentSecret(match[group]!)) continue;
      const span = match.indices?.[group];
      if (span) findings.push(finding('credential-assignment', span[0], span[1]));
    }
  }

  // Overlapping matches must be replaced exactly once.
  findings.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: SecretFinding[] = [];
  for (const current of findings) {
    const previous = merged.at(-1);
    if (previous && current.start < previous.end) {
      previous.end = Math.max(previous.end, current.end);
      if (previous.kind === 'credential-assignment' || previous.kind === 'bearer-token') {
        previous.kind = current.kind;
      }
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

function scanStringForProperty(key: string, value: string): SecretFinding[] {
  const stringFindings = scanSecrets(value);
  if (stringFindings.length > 0) return stringFindings;
  if (isCredentialKeyName(key) && isAssignmentSecret(value)) {
    return [finding('credential-assignment', 0, value.length)];
  }
  return [];
}

function collectJsonFindings(value: JsonValue, currentPath: string, out: JsonSecretFinding[]): void {
  if (typeof value === 'string') {
    for (const item of scanSecrets(value)) out.push({ ...item, path: currentPath });
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      collectJsonFindings(child, `${currentPath}[${index}]`, out);
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    const keyPath = `${currentPath}.${key}`;
    for (const item of scanSecrets(key)) out.push({ ...item, path: `${keyPath}#key` });
    if (typeof child === 'string') {
      for (const item of scanStringForProperty(key, child)) out.push({ ...item, path: keyPath });
    } else {
      collectJsonFindings(child, keyPath, out);
    }
  }
}

/** Scan decoded JSON leaves and object property pairs without stringifying or re-quoting. */
export function scanJsonSecrets(value: JsonValue): JsonSecretFinding[] {
  const findings: JsonSecretFinding[] = [];
  collectJsonFindings(value, '$', findings);
  return findings;
}

function replaceTextWithFindings(
  text: string,
  findings: readonly SecretFinding[],
  handles: readonly string[],
  cursor: { index: number },
): string {
  if (findings.length === 0) return text;
  let out = '';
  let offset = 0;
  for (const match of findings) {
    const handle = handles[cursor.index++];
    out += text.slice(offset, match.start) + '[credential:' + handle + ']';
    offset = match.end;
  }
  return out + text.slice(offset);
}

function replaceJsonSecrets(
  value: JsonValue,
  handles: readonly string[],
  cursor: { index: number },
): JsonValue {
  if (typeof value === 'string') {
    return replaceTextWithFindings(value, scanSecrets(value), handles, cursor);
  }
  if (Array.isArray(value)) {
    return value.map(child => replaceJsonSecrets(child, handles, cursor));
  }
  if (value === null || typeof value !== 'object') return value;
  const out: { [key: string]: JsonValue } = {};
  for (const [key, child] of Object.entries(value)) {
    const sanitizedKey = replaceTextWithFindings(key, scanSecrets(key), handles, cursor);
    if (typeof child === 'string') {
      out[sanitizedKey] = replaceTextWithFindings(child, scanStringForProperty(key, child), handles, cursor);
    } else {
      out[sanitizedKey] = replaceJsonSecrets(child, handles, cursor);
    }
  }
  return out;
}

/** Apply secret policy recursively across decoded JSON leaves, keys, and credential properties. */
export function applySecretPolicyToJson(
  value: JsonValue,
  policy: SecretPolicy,
  handles: readonly string[] = [],
): JsonSecretPolicyResult {
  if (policy !== 'replace' && policy !== 'reject') throw new MemoryError('INVALID', 'Invalid secret policy');
  const findings = scanJsonSecrets(value);
  if (findings.length === 0) return { status: 'accepted', value, findings };
  if (policy === 'reject') return { status: 'rejected', reason: 'secret-detected', findings };
  if (handles.length !== findings.length || handles.some(handle => !idSchema.safeParse(handle).success)) {
    return { status: 'rejected', reason: 'handles-required', findings };
  }
  const sanitized = replaceJsonSecrets(value, handles, { index: 0 });
  return { status: 'accepted', value: sanitized, findings };
}
