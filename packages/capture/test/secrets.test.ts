import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applySecretPolicy, scanSecrets } from '../src/index.js';

const examples = [
  ['aws-key', 'AKIA' + 'FAKE'.repeat(4)],
  ['github-token', 'ghp_' + 'FAKE'.repeat(9)],
  ['github-token', 'github_pat_' + 'FAKE_'.repeat(6)],
  ['gitlab-token', 'glpat-' + 'FAKE'.repeat(5)],
  ['slack-token', 'xoxb-000000-FAKEFAKE'],
  ['private-key', '-----BEGIN PRIVATE KEY-----\nSYNTHETIC-ONLY\n-----END PRIVATE KEY-----'],
] as const;

describe('secret scanner', () => {
  it.each(examples)('detects %s with exact spans and no value in diagnostics', (kind, secret) => {
    const text = '🌱 prefix ' + secret + ' suffix';
    const findings = scanSecrets(text);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe(kind);
    expect(text.slice(findings[0]!.start, findings[0]!.end)).toBe(secret);
    expect(JSON.stringify(findings)).not.toContain(secret);
  });

  it('finds bearer values without including the scheme', () => {
    const value = 'FakeBearer.1234567890';
    const text = 'Authorization: Bearer ' + value;
    const [finding] = scanSecrets(text);
    expect(finding?.kind).toBe('bearer-token');
    expect(text.slice(finding!.start, finding!.end)).toBe(value);
  });

  it.each(['password=', 'api_key = ', '"api_key": ', "client_secret: "])('finds high-entropy assigned credentials after %s', label => {
    const value = 'FAKE_x7Q9m2V8Z4p';
    const text = label + '"' + value + '"';
    const [finding] = scanSecrets(text);
    expect(finding?.kind).toBe('credential-assignment');
    expect(text.slice(finding!.start, finding!.end)).toBe(value);
  });

  it('handles unquoted assignments and adjacent separate findings', () => {
    const text = 'password=FAKE_x7Q9m2V8Z4p; api_key=FakeZ8V4w1N7r3Y';
    expect(scanSecrets(text)).toHaveLength(2);
  });

  it('does not flag ordinary reports, short placeholders or credential handles', () => {
    const ordinary = [
      'April qualified inquiries: 12', 'password=example', 'api_key=aaaaaaaaaaaa',
      'token budget: 100', 'Bearer of good news', 'AKIA-short', 'github issue #42',
      'api_key="[credential:' + randomUUID() + ']"',
    ];
    for (const text of ordinary) expect(scanSecrets(text)).toEqual([]);
  });

  it('coalesces overlapping patterns and keeps safe surrounding text', () => {
    const value = 'ghp_' + 'FAKE'.repeat(9);
    const text = 'api_key="' + value + '"';
    const findings = scanSecrets(text);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('github-token');
    const handle = randomUUID();
    expect(applySecretPolicy(text, 'replace', [handle])).toEqual({
      status: 'accepted', text: 'api_key="[credential:' + handle + ']"', findings,
    });
  });

  it('rejects with metadata only and fails closed for missing or invalid handles', () => {
    const text = 'Authorization: Bearer FakeToken123456789';
    const findings = scanSecrets(text);
    expect(applySecretPolicy(text, 'reject')).toEqual({ status: 'rejected', reason: 'secret-detected', findings });
    for (const handles of [[], ['invalid'], [randomUUID(), randomUUID()]]) {
      expect(applySecretPolicy(text, 'replace', handles)).toEqual({ status: 'rejected', reason: 'handles-required', findings });
    }
  });

  it('replaces all matches in scan order and accepts clean text under either policy', () => {
    const text = examples[0][1] + ' and ' + examples[1][1];
    const handles = [randomUUID(), randomUUID()];
    expect(applySecretPolicy(text, 'replace', handles)).toEqual({
      status: 'accepted', text: '[credential:' + handles[0] + '] and [credential:' + handles[1] + ']',
      findings: scanSecrets(text),
    });
    for (const policy of ['replace', 'reject'] as const) {
      expect(applySecretPolicy('12 inquiries', policy)).toEqual({ status: 'accepted', text: '12 inquiries', findings: [] });
    }
  });
});
