import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { applySecretPolicy, applySecretPolicyToJson, scanJsonSecrets, scanSecrets } from '../src/index.js';

const examples = [
  ['aws-key', 'AKIA' + 'FAKE'.repeat(4)],
  ['github-token', 'ghp_' + 'FAKE'.repeat(9)],
  ['github-token', 'github_pat_' + 'FAKE_'.repeat(6)],
  ['gitlab-token', 'glpat-' + 'FAKE'.repeat(5)],
  ['slack-token', 'xoxb-000000-FAKEFAKE'],
  ['stripe-key', 'sk_live_' + 'Fake1234'.repeat(3)],
  ['google-api-key', 'AIza' + 'SyFake1234567890_'.repeat(2) + 'X'],
  ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.FakeSig1234567890'],
  ['private-key', '-----BEGIN PRIVATE KEY-----\nSYNTHETIC-ONLY\n-----END PRIVATE KEY-----'],
  ['private-key', '-----BEGIN PGP PRIVATE KEY BLOCK-----\nSYNTHETIC-ONLY\n-----END PGP PRIVATE KEY BLOCK-----'],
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

    const bareToken = 'FakeToken123456789';
    const bareText = 'Use Bearer ' + bareToken + ' to connect';
    const [bareFinding] = scanSecrets(bareText);
    expect(bareFinding?.kind).toBe('bearer-token');
    expect(bareText.slice(bareFinding!.start, bareFinding!.end)).toBe(bareToken);
  });

  it('detects URI credentials spanning only the password', () => {
    const pass = 'SuperSecretPass987';
    const text = 'postgres://appuser:' + pass + '@db.example.com:5432/prod';
    const findings = scanSecrets(text);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe('uri-credential');
    expect(text.slice(findings[0]!.start, findings[0]!.end)).toBe(pass);

    const handle = randomUUID();
    const replaced = applySecretPolicy(text, 'replace', [handle]);
    expect(replaced).toEqual({
      status: 'accepted',
      text: 'postgres://appuser:[credential:' + handle + ']@db.example.com:5432/prod',
      findings,
    });
    if (replaced.status === 'accepted') {
      expect(scanSecrets(replaced.text)).toEqual([]);
    }
  });

  it.each([
    'password=',
    'api_key = ',
    '"api_key": ',
    'client_secret: ',
    'DB_PASSWORD=',
    'STRIPE_API_KEY=',
    'GITHUB_TOKEN=',
    'database_password: ',
    '"openaiApiKey": ',
  ])('finds high-entropy assigned credentials after %s', label => {
    const value = 'FAKE_x7Q9m2V8Z4p';
    const text = label + (label.includes('"') ? '"' + value + '"' : value);
    const [finding] = scanSecrets(text);
    expect(finding?.kind).toBe('credential-assignment');
    expect(text.slice(finding!.start, finding!.end)).toBe(value);
  });

  it('handles unquoted assignments and adjacent separate findings', () => {
    const text = 'password=FAKE_x7Q9m2V8Z4p; api_key=FakeZ8V4w1N7r3Y';
    expect(scanSecrets(text)).toHaveLength(2);
  });

  it('does not flag ordinary reports, short placeholders, prose Bearer, UUIDs, SHA-256 digests, or tokenizer keys', () => {
    const ordinary = [
      'April qualified inquiries: 12',
      'password=example',
      'api_key=aaaaaaaaaaaa',
      'token budget: 100',
      'Bearer of good news',
      'Bearer authentication',
      'Bearer of-bad-news-example',
      'AKIA-short',
      'github issue #42',
      'api_key="[credential:' + randomUUID() + ']"',
      'token="9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"',
      'token=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      'tokenizer=FAKE_x7Q9m2V8Z4p',
      'authTokenizer="FAKE_x7Q9m2V8Z4p"',
      'api_key_hash="FAKE_x7Q9m2V8Z4p"',
    ];
    for (const text of ordinary) expect(scanSecrets(text)).toEqual([]);

    const prefixedWithToken = 'token="ghp_' + 'FAKE'.repeat(9) + '"';
    expect(scanSecrets(prefixedWithToken).map(f => f.kind)).toEqual(['github-token']);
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

  it('replaces multiple matches accurately across surrogate-pair emojis', () => {
    const text = '🌱 ' + examples[0][1] + ' 🚀 middle ' + examples[1][1] + ' 🔑 end';
    const handles = [randomUUID(), randomUUID()];
    expect(applySecretPolicy(text, 'replace', handles)).toEqual({
      status: 'accepted',
      text: '🌱 [credential:' + handles[0] + '] 🚀 middle [credential:' + handles[1] + '] 🔑 end',
      findings: scanSecrets(text),
    });
    for (const policy of ['replace', 'reject'] as const) {
      expect(applySecretPolicy('12 inquiries', policy)).toEqual({ status: 'accepted', text: '12 inquiries', findings: [] });
    }
  });

  it('sanitizes decoded JSON leaves and credential properties recursively without quote-escaping corruption', () => {
    const fake = 'FAKE_x7Q9m2V8Z4p';
    const payload = {
      notes: ['api_key="' + fake + '"'],
      metadata: { api_key: 'a"' + fake },
    };
    const findings = scanJsonSecrets(payload);
    expect(findings).toHaveLength(2);
    expect(JSON.stringify(findings)).not.toContain(fake);

    const handles = [randomUUID(), randomUUID()];
    const result = applySecretPolicyToJson(payload, 'replace', handles);
    expect(result.status).toBe('accepted');
    if (result.status !== 'accepted') throw new Error('Expected accepted');
    expect(result.value).toEqual({
      notes: ['api_key="[credential:' + handles[0] + ']"'],
      metadata: { api_key: '[credential:' + handles[1] + ']' },
    });
    expect(scanJsonSecrets(result.value)).toEqual([]);
  });
});
