import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, utimesSync, readdirSync, existsSync, renameSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Biscuit, BlockBuilder, PublicKey, SignatureAlgorithm } from '@biscuit-auth/biscuit-wasm';
import { AssignmentVerifier, generateIssuerKey, issueAssignment, narrow, MemoryIssuerRegistry,
  MemoryRevocationStore, MemoryClockStore, JsonIssuerRegistry, JsonRevocationStore, JsonClockStore, initializeJsonStores } from '../dist/index.js';

const keys = generateIssuerKey();
const issuerId = randomUUID(), companyId = randomUUID(), teamId = randomUUID(), projectId = randomUUID();
const second = randomUUID();
const scope = { level: 'project', companyId, teamId, projectId };
const alternate = { ...scope, projectId: second };
const company = { level: 'company', companyId };
const now = Date.parse('2026-11-29T12:00:00Z');
const expires = ms => new Date(now + ms).toISOString();
const issuer = { id: issuerId, publicKey: keys.publicKey, companyIds: [companyId], status: 'active' };
const assignment = (overrides = {}) => ({
  id: randomUUID(), issuerId, companyId, teamId, projectId, subject: 'worker-1', role: 'worker',
  operations: ['read', 'capture'], expiresAt: expires(60000), tokenBudget: 1000, ...overrides,
});
function fixture({ register = true, registry = new MemoryIssuerRegistry(), revoked = new MemoryRevocationStore(),
  clockStore = new MemoryClockStore(), clock = () => now } = {}) {
  if (register) registry.register(issuer);
  const audits = [];
  const verifier = new AssignmentVerifier(registry, revoked, clockStore, { clock, audit: event => audits.push(event) });
  return { registry, revoked, verifier, audits };
}
async function denied(verifier, token, operation = 'read', requestedScope = scope) {
  await assert.rejects(verifier.verify(token, operation, requestedScope),
    error => error.code === 'NOT_FOUND' && error.message === 'Not found');
}
function mint(a = assignment()) { return issueAssignment(a, keys); }
function append(token, code) {
  const parts = token.split('.');
  const pub = PublicKey.fromBytes(Buffer.from(parts[2], 'hex'), SignatureAlgorithm.Ed25519);
  const parent = Biscuit.fromBase64(parts[3], pub);
  const builder = new BlockBuilder();
  try {
    builder.addCode(code);
    const child = parent.appendBlock(builder);
    try { parts[3] = child.toBase64(); return parts.join('.'); }
    finally { child.free(); }
  } finally { builder.free(); parent.free(); pub.free(); }
}
// Build an attacker-controlled but correctly signed attenuation block in the exact supported vocabulary.
function forgedRestriction(parent, overrides) {
  const a = { ...parent, id: randomUUID(), parentAssignmentId: parent.id, ...overrides };
  const json = Buffer.from(JSON.stringify(a)).toString('base64url');
  const terms = op => [a.companyId, a.teamId, a.projectId, op].map(v => JSON.stringify(v)).join(', ');
  return [
    'restriction_v1("' + json + '");',
    'check if time($now), $now < ' + Date.parse(a.expiresAt) + ';',
    'check if ' + a.operations.map(op => 'request(' + terms(op) + ')').join(' or ') + ';',
  ].join('\n');
}

test('T9: expired assignment has the same public denial', async () => {
  const { verifier, audits } = fixture();
  await denied(verifier, mint(assignment({ expiresAt: expires(0) })));
  assert.deepEqual(audits, [{ reason: 'expired', allowed: false }]);
});
test('T9: revocation mid-use, including descendants', async () => {
  const { verifier, revoked } = fixture();
  const a = assignment();
  const root = mint(a), child = narrow(root, { operations: ['read'] });
  await verifier.verify(root, 'capture', scope);
  await verifier.verify(child, 'read', scope);
  revoked.revoke(a.id);
  await denied(verifier, root, 'capture');
  await denied(verifier, child);
});
test('T9: unknown issuer and issuer not authorized for company', async () => {
  const { verifier, audits } = fixture({ register: false });
  await denied(verifier, mint());
  assert.equal(audits.at(-1).reason, 'issuer_unregistered');
  const f = fixture();
  const foreign = { ...scope, companyId: randomUUID() };
  await denied(f.verifier, mint(assignment({ companyId: foreign.companyId })), 'read', foreign);
  assert.equal(f.audits.at(-1).reason, 'issuer_company_denied');
});
test('T9: read-only grant cannot write; narrowed token succeeds only within its scope', async () => {
  const { verifier } = fixture();
  const parent = mint(assignment({ readScopes: [alternate, company] }));
  await verifier.verify(parent, 'read', alternate);
  await verifier.verify(parent, 'read', company);
  await denied(verifier, parent, 'capture', alternate);
  const child = narrow(parent, { project: second, operations: ['read'], expiresAt: expires(30000), tokenBudget: 10 });
  const decoded = await verifier.verify(child, 'read', alternate);
  assert.equal(decoded.tokenBudget, 10);
  assert.equal(decoded.projectId, second);
  assert.equal(decoded.expiresAt, expires(30000));
  await denied(verifier, child);
  await denied(verifier, child, 'read', company);
  await denied(verifier, child, 'capture', alternate);
  assert.throws(() => narrow(child, { project: projectId }));
  await denied(verifier, mint(assignment({ operations: ['read'] })), 'capture');
});
test('T9: narrowing helper and verifier reject scope, operations, expiry and budget widening', async () => {
  const { verifier } = fixture();
  const root = assignment({ operations: ['read'] });
  const token = mint(root);
  for (const options of [{ project: second }, { operations: ['capture'] }, { expiresAt: expires(60001) }, { tokenBudget: 1001 }]) {
    assert.throws(() => narrow(token, options));
  }
  for (const changes of [{ projectId: second }, { operations: ['capture'] }, { expiresAt: expires(60001) }, { tokenBudget: 1001 }]) {
    await denied(verifier, append(token, forgedRestriction(root, changes)),
      changes.operations?.[0] ?? 'read', changes.projectId ? alternate : scope);
  }
  const child = narrow(token, { operations: [], tokenBudget: 0 });
  await denied(verifier, child);
});
test('review: signed issuer UUID binds registry selection, even for the same signing key', async () => {
  const { registry, verifier, audits } = fixture();
  const otherId = randomUUID();
  assert.throws(() => registry.register({ ...issuer, id: otherId }));
  assert.throws(() => registry.register({ ...issuer, publicKey: generateIssuerKey().publicKey }));
  const spoof = mint(assignment({ issuerId: otherId })).split('.');
  spoof[1] = issuerId;
  await denied(verifier, spoof.join('.'));
  assert.equal(audits.at(-1).reason, 'invalid_token');
  const legitimate = mint().split('.');
  legitimate[1] = otherId;
  await denied(verifier, legitimate.join('.'));
  assert.equal(audits.at(-1).reason, 'issuer_unregistered');
  await verifier.verify(mint(), 'read', scope);
});
test('review: malformed registry keys never reach a root callback and corrupt stores fail closed', async () => {
  const { registry, verifier } = fixture();
  for (const key of ['not-a-key', 'ab', 'z'.repeat(64), 'f'.repeat(66), '00'.repeat(32), '01' + '00'.repeat(31), 'ff'.repeat(32), '02' + '00'.repeat(31), '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85']) {
    assert.throws(() => registry.register({ ...issuer, id: randomUUID(), publicKey: key }));
  }
  const bad = { get: () => ({ ...issuer, publicKey: 'bad' }) };
  const v = new AssignmentVerifier(bad, new MemoryRevocationStore(), new MemoryClockStore(), { clock: () => now });
  const token = mint().split('.');
  token[2] = '0'.repeat(64);
  await denied(v, token.join('.'));
  await denied(verifier, 'invalid token');
  await verifier.verify(mint(), 'read', scope);
  const dir = mkdtempSync(join(tmpdir(), 'nmm-malformed-'));
  try {
    mkdirSync(join(dir, 'owner')); initializeJsonStores(dir);
    const store = new JsonIssuerRegistry(dir);
    store.register(issuer);
    writeFileSync(join(dir, 'issuers.json'), JSON.stringify([{ ...issuer, publicKey: 'bad' }]));
    const v = new AssignmentVerifier(store, new MemoryRevocationStore(), new MemoryClockStore(), { clock: () => now });
    await denied(v, mint());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('review: persisted clock rejects rollback and prevents expiry resurrection within tolerance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-clock-'));
  try {
    mkdirSync(join(dir, 'owner')); initializeJsonStores(dir);
    let current = now;
    const registry = new JsonIssuerRegistry(dir);
    registry.register(issuer);
    const revocations = new JsonRevocationStore(dir);
    const audits = [];
    const make = () => new AssignmentVerifier(new JsonIssuerRegistry(dir), new JsonRevocationStore(dir), new JsonClockStore(dir),
      { clock: () => current, audit: event => audits.push(event) });
    const token = mint(assignment({ expiresAt: expires(10000) }));
    await make().verify(token, 'read', scope);
    current = now + 11000;
    await denied(make(), token);
    current = now + 9000;
    await denied(make(), token);
    assert.equal(audits.at(-1).reason, 'expired');
    current = now;
    await denied(make(), token);
    assert.equal(audits.at(-1).reason, 'clock_rollback');
    current = now + 12000;
    const fresh = assignment({ expiresAt: expires(60000) });
    const freshToken = mint(fresh);
    await make().verify(freshToken, 'read', scope);
    revocations.revoke(fresh.id);
    await denied(make(), freshToken);
    assert.equal(audits.at(-1).reason, 'revoked');
    registry.revoke(issuerId);
    await denied(make(), mint());
    assert.equal(audits.at(-1).reason, 'issuer_revoked');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('review: forged authority grant or extra attenuation facts are rejected', async () => {
  const { verifier } = fixture();
  const a = assignment({ operations: ['read'] });
  const token = mint(a);
  const forged = append(token, forgedRestriction(a, {}) + '\ngrant("' + companyId + '", "' + teamId + '", "' + projectId + '", "capture");');
  await denied(verifier, forged, 'capture');
  await denied(verifier, forged, 'read');
});
test('UUID normalization, child-only revocation, and Biscuit revocation identifiers', async () => {
  const { verifier, revoked } = fixture();
  const root = mint();
  const child = narrow(root, { operations: ['read'] });
  const upper = { level: 'project', companyId: companyId.toUpperCase(), teamId: teamId.toUpperCase(), projectId: projectId.toUpperCase() };
  const decoded = await verifier.verify(child, 'read', upper);
  revoked.revoke(decoded.id);
  await denied(verifier, child);
  await verifier.verify(root, 'read', scope);
  const pub = PublicKey.fromBytes(Buffer.from(keys.publicKey, 'hex'), SignatureAlgorithm.Ed25519);
  const biscuit = Biscuit.fromBase64(root.split('.')[3], pub);
  try { revoked.revoke(biscuit.getRevocationIdentifiers()[0]); }
  finally { biscuit.free(); pub.free(); }
  await denied(verifier, root);
});

test('file stores refuse uninitialized directories and deleted state, including live verifier instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-missing-'));
  try {
    for (const Store of [JsonIssuerRegistry, JsonRevocationStore, JsonClockStore]) {
      assert.throws(() => new Store(dir), { code: 'ENOENT' });
    }
    assert.deepEqual(readdirSync(dir), []);
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    assert.throws(() => initializeJsonStores(dir), { code: 'EEXIST' });
    const registry = new JsonIssuerRegistry(dir);
    const revoked = new JsonRevocationStore(dir);
    const clock = new JsonClockStore(dir);
    registry.register(issuer);
    const v = new AssignmentVerifier(registry, revoked, clock, { clock: () => now });
    const token = mint();
    await v.verify(token, 'read', scope);
    for (const [file, Store] of [['issuers.json', JsonIssuerRegistry], ['revocations.json', JsonRevocationStore], ['clock.json', JsonClockStore]]) {
      const path = join(dir, file);
      const original = readFileSync(path);
      rmSync(path);
      await denied(v, token);
      assert.throws(() => new Store(dir), { code: 'ENOENT' });
      assert.equal(existsSync(path), false);
      writeFileSync(path, original);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('file stores reject authentic older snapshots and modified MACs across restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-generation-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const registry = new JsonIssuerRegistry(dir);
    registry.register(issuer);
    const revoked = new JsonRevocationStore(dir);
    const clock = new JsonClockStore(dir);
    const a = assignment();
    const token = mint(a);
    const v = new AssignmentVerifier(registry, revoked, clock, { clock: () => now });
    await v.verify(token, 'read', scope);
    const cases = [
      ['clock.json', JsonClockStore, () => clock.observe(now + 1000, 5000), token],
      ['revocations.json', JsonRevocationStore, () => revoked.revoke(a.id), token],
      ['issuers.json', JsonIssuerRegistry, () => registry.revoke(issuerId), mint()],
    ];
    for (const [file, Store, advance, probe] of cases) {
      await v.verify(probe, 'read', scope);
      const path = join(dir, file);
      const old = readFileSync(path);
      advance();
      const current = readFileSync(path);
      assert.equal(JSON.parse(current).generation, JSON.parse(old).generation + 1);
      writeFileSync(path, old);
      assert.throws(() => new Store(dir), /generation mismatch/);
      await denied(v, probe);
      const damaged = JSON.parse(current);
      damaged.mac = (damaged.mac[0] === '0' ? '1' : '0') + damaged.mac.slice(1);
      writeFileSync(path, JSON.stringify(damaged));
      assert.throws(() => new Store(dir), /MAC/);
      writeFileSync(path, current);
    }
    rmSync(join(dir, 'owner', 'clock.json.anchor'));
    assert.throws(() => new JsonClockStore(dir), { code: 'ENOENT' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('anchor recovery completes interrupted issuer, revocation and clock writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-anchor-recovery-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const registry = new JsonIssuerRegistry(dir);
    registry.register(issuer);
    const prior = assignment();
    const interrupted = assignment();
    new JsonRevocationStore(dir).revoke(prior.id);
    new JsonClockStore(dir).observe(now, 5000);
    const extra = { ...issuer, id: randomUUID(), publicKey: generateIssuerKey().publicKey };
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    // Intercept the actual atomic rename in the child. This also injects the
    // crash when the production implementation is replaced by the old version.
    function crash(file, operation, value) {
      const path = join(dir, file);
      const before = readFileSync(path);
      const child = spawnSync(process.execPath, ['--experimental-wasm-modules', '--input-type=module', '-e', `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { join } from 'node:path';
        const { dir, file, operation, value, moduleUrl } = JSON.parse(process.env.NMM_TEST_ANCHOR_CRASH);
        const rename = fs.renameSync;
        fs.renameSync = (from, to) => {
          rename(from, to);
          if (to === join(dir, 'owner', file + '.anchor')) process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
        const auth = await import(moduleUrl);
        if (operation === 'register') new auth.JsonIssuerRegistry(dir).register(value);
        if (operation === 'revokeIssuer') new auth.JsonIssuerRegistry(dir).revoke(value);
        if (operation === 'revoke') new auth.JsonRevocationStore(dir).revoke(value);
        if (operation === 'clock') new auth.JsonClockStore(dir).observe(value, 5000);
      `], { env: { ...process.env, NMM_TEST_ANCHOR_CRASH: JSON.stringify({ dir, file, operation, value, moduleUrl }) },
        encoding: 'utf8', timeout: 15000, windowsHide: true });
      assert.ifError(child.error);
      assert.ok(child.signal === 'SIGKILL' || (process.platform === 'win32' && child.status === 1), child.stderr);
      assert.deepEqual(readFileSync(path), before);
      const anchor = join(dir, 'owner', file + '.anchor');
      assert.equal(JSON.parse(readFileSync(anchor)).generation, JSON.parse(before).generation + 1);
      return () => {
        assert.deepEqual(readFileSync(path), readFileSync(anchor));
        assert.equal(existsSync(anchor + '.pending'), false);
      };
    }
    let repaired = crash('issuers.json', 'register', extra);
    assert.deepEqual(new JsonIssuerRegistry(dir).get(extra.id), extra);
    assert.deepEqual(registry.get(issuerId), issuer);
    repaired();
    repaired = crash('revocations.json', 'revoke', interrupted.id);
    const pending = join(dir, 'owner', 'revocations.json.anchor.pending');
    const intent = readFileSync(pending, 'utf8');
    const tampered = JSON.parse(intent);
    assert.match(tampered.mac, /^[a-f0-9]{64}$/);
    tampered.mac = (tampered.mac[0] === '0' ? '1' : '0') + tampered.mac.slice(1);
    writeFileSync(pending, JSON.stringify(tampered));
    assert.throws(() => new JsonRevocationStore(dir), /State generation mismatch/);
    // An unsigned pair of the same transition is never accepted, so the intent's authentication cannot be skipped.
    writeFileSync(pending, JSON.stringify([JSON.parse(readFileSync(join(dir, 'revocations.json'))).mac,
      JSON.parse(readFileSync(join(dir, 'owner', 'revocations.json.anchor'))).mac]));
    assert.throws(() => new JsonRevocationStore(dir), /State generation mismatch/);
    writeFileSync(pending, intent);
    const revoked = new JsonRevocationStore(dir);
    assert.equal(revoked.hasAny([prior.id]), true);
    assert.equal(revoked.hasAny([interrupted.id]), true);
    repaired();
    const clock = new JsonClockStore(dir);
    const verifier = new AssignmentVerifier(registry, revoked, clock, { clock: () => now });
    await denied(verifier, mint(prior));
    await denied(verifier, mint(interrupted));
    await verifier.verify(mint(), 'read', scope);
    repaired = crash('issuers.json', 'revokeIssuer', issuerId);
    assert.equal(new JsonIssuerRegistry(dir).get(issuerId).status, 'revoked');
    assert.deepEqual(registry.get(extra.id), extra);
    repaired();
    await denied(verifier, mint());
    repaired = crash('clock.json', 'clock', now + 1000);
    assert.equal(new JsonClockStore(dir).observe(now, 5000), now + 1000);
    repaired();
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('clock does not rewrite unchanged high-water marks and dead or incomplete locks recover', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-lock-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const clock = new JsonClockStore(dir);
    clock.observe(now, 5000);
    const path = join(dir, 'clock.json');
    const original = readFileSync(path);
    assert.equal(clock.observe(now - 1000, 5000), now);
    assert.equal(clock.observe(now - 6000, 5000), undefined);
    assert.deepEqual(readFileSync(path), original);
    const dead = spawnSync(process.execPath, ['-e', '']);
    assert.equal(dead.status, 0);
    const lock = join(dir, 'owner', 'revocations.json.lock');
    writeFileSync(lock, JSON.stringify({ pid: dead.pid, timestamp: Date.now() }));
    writeFileSync(lock + '.recovery', JSON.stringify({ pid: dead.pid, timestamp: Date.now() }));
    const revoked = new JsonRevocationStore(dir);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(lock + '.recovery'), false);
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 120000);
    utimesSync(lock, old, old);
    const id = randomUUID();
    revoked.revoke(id);
    assert.equal(revoked.hasAny([id]), true);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(lock + '.recovery'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('clock keeps sub-second advances in memory, persists larger ones, and still detects rollback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-clock-granularity-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const clock = new JsonClockStore(dir);
    clock.observe(now, 5000);
    const path = join(dir, 'clock.json');
    const persisted = readFileSync(path);
    // Each verification observes the clock; small advances must not rewrite the store.
    for (let step = 1; step <= 50; step++) assert.equal(clock.observe(now + step * 10, 5000), now + step * 10);
    assert.deepEqual(readFileSync(path), persisted);
    // This process keeps its exact high-water mark, so a rollback is measured from now + 500.
    assert.equal(clock.observe(now + 100, 5000), now + 500);
    assert.equal(clock.observe(now - 4600, 5000), undefined);
    // Another process sees the persisted mark, which lags by less than the granularity.
    assert.equal(new JsonClockStore(dir).observe(now - 4000, 5000), now);
    assert.equal(new JsonClockStore(dir).observe(now - 6000, 5000), undefined);
    assert.equal(clock.observe(now + 1000, 5000), now + 1000);
    assert.equal(JSON.parse(readFileSync(path)).generation, JSON.parse(persisted).generation + 1);
    assert.equal(new JsonClockStore(dir).observe(now - 4500, 5000), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a lock this process failed to release is recovered at once instead of blocking its own next read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-abandoned-lock-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    // On Windows an on-access scanner can keep a just-written lock file open, so every delete attempt fails.
    const child = spawnSync(process.execPath, ['--experimental-wasm-modules', '--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { dir, moduleUrl } = JSON.parse(process.env.NMM_TEST_ABANDONED_LOCK);
      const rm = fs.rmSync;
      let failing = true;
      fs.rmSync = (path, options) => {
        if (failing && String(path).endsWith('revocations.json.lock')) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        return rm(path, options);
      };
      syncBuiltinESMExports();
      const auth = await import(moduleUrl);
      const store = new auth.JsonRevocationStore(dir);
      if (!fs.existsSync(dir + '/owner/revocations.json.lock')) throw new Error('lock was not left behind');
      failing = false;
      const started = performance.now();
      store.hasAny(['${randomUUID()}']);
      console.log(JSON.stringify({ ms: performance.now() - started }));
    `], { env: { ...process.env, NMM_TEST_ABANDONED_LOCK: JSON.stringify({ dir, moduleUrl }) },
      encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const { ms } = JSON.parse(child.stdout.trim().split('\n').at(-1));
    assert.ok(ms < 5000, 'the read waited ' + Math.round(ms) + ' ms on its own abandoned lock');
    assert.equal(existsSync(join(dir, 'owner', 'revocations.json.lock')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const change of ['deleted', 'replaced']) {
  test('running verifier denies access when the persisted MAC key is ' + change, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nmm-state-key-'));
    try {
      mkdirSync(join(dir, 'owner'));
      initializeJsonStores(dir);
      const registry = new JsonIssuerRegistry(dir);
      const revoked = new JsonRevocationStore(dir);
      const clock = new JsonClockStore(dir);
      registry.register(issuer);
      const verifier = new AssignmentVerifier(registry, revoked, clock, { clock: () => now });
      const token = mint();
      await verifier.verify(token, 'read', scope);
      const keyPath = join(dir, 'owner', 'state.key');
      if (change === 'deleted') rmSync(keyPath);
      else {
        const replacement = readFileSync(keyPath);
        replacement[0] ^= 1;
        writeFileSync(keyPath, replacement);
      }
      await denied(verifier, token);
      for (const operation of [
        () => registry.get(issuerId),
        () => registry.revoke(issuerId),
        () => revoked.hasAny([issuerId]),
        () => revoked.revoke(issuerId),
        () => clock.observe(now + 1000, 5000),
      ]) assert.throws(operation);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('an expired lease recovers a lock naming a live unrelated PID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-expired-lease-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const revoked = new JsonRevocationStore(dir);
    const lock = join(dir, 'owner', 'revocations.json.lock');
    writeFileSync(lock, JSON.stringify({ nonce: randomUUID(), pid: process.pid, timestamp: Date.now() - 600_000 }));
    const id = randomUUID();
    revoked.revoke(id);
    assert.equal(revoked.hasAny([id]), true);
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(lock + '.recovery'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a fresh live lock blocks until the acquisition deadline without disturbing its owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-fresh-lease-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const revoked = new JsonRevocationStore(dir);
    const lock = join(dir, 'owner', 'revocations.json.lock');
    const owner = JSON.stringify({ nonce: randomUUID(), pid: process.pid, timestamp: Date.now() });
    writeFileSync(lock, owner);
    const start = performance.now();
    assert.throws(() => revoked.revoke(randomUUID()), /State lock timeout/);
    assert.ok(performance.now() - start >= 10_000);
    assert.equal(readFileSync(lock, 'utf8'), owner);
    assert.equal(JSON.parse(readFileSync(join(dir, 'revocations.json'), 'utf8')).generation, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('F3: the unverified scope hint is gone and a scoped verify never falls back to the token scope', async () => {
  const auth = await import('../dist/index.js');
  assert.equal(auth.readTokenScopeHint, undefined);
  const { verifier, audits } = fixture();
  const token = mint();
  await assert.rejects(verifier.verify(token, 'read', undefined), error => error.code === 'NOT_FOUND');
  assert.equal(audits.at(-1).reason, 'invalid_request');
  await assert.rejects(verifier.verify(token, 'read', { level: 'project' }), error => error.code === 'NOT_FOUND');
  assert.equal(audits.at(-1).reason, 'invalid_request');
});
test('F3: verifyOwnScope checks and returns the verified token project scope', async () => {
  const { verifier, audits } = fixture();
  const parent = mint(assignment({ operations: ['read', 'capture'], readScopes: [alternate] }));
  const verified = await verifier.verifyOwnScope(parent, 'read');
  assert.deepEqual(verified.scope, scope);
  assert.equal(verified.assignment.projectId, projectId);
  assert.deepEqual(audits.at(-1), { reason: 'allowed', allowed: true });
  assert.deepEqual((await verifier.verifyOwnScope(parent, 'capture')).scope, scope);
  // A narrowed token reports its own, narrowed project.
  const child = narrow(parent, { project: second, operations: ['read'] });
  const narrowed = await verifier.verifyOwnScope(child, 'read');
  assert.deepEqual(narrowed.scope, alternate);
  assert.equal(narrowed.assignment.projectId, second);
  // The operation is still enforced, and an unknown operation is an invalid request.
  await assert.rejects(verifier.verifyOwnScope(child, 'capture'), error => error.code === 'NOT_FOUND');
  assert.equal(audits.at(-1).reason, 'scope_or_operation_denied');
  await assert.rejects(verifier.verifyOwnScope(parent, 'bogus'), error => error.code === 'NOT_FOUND');
  assert.equal(audits.at(-1).reason, 'invalid_request');
});
test('F3: verifyOwnScope denies expired, revoked and foreign-issuer tokens with the same public error', async () => {
  const uniform = error => error.code === 'NOT_FOUND' && error.message === 'Not found';
  const { verifier, revoked, audits } = fixture();
  await assert.rejects(verifier.verifyOwnScope(mint(assignment({ expiresAt: expires(0) })), 'read'), uniform);
  assert.equal(audits.at(-1).reason, 'expired');
  const a = assignment();
  const root = mint(a), child = narrow(root, { operations: ['read'] });
  await verifier.verifyOwnScope(root, 'read');
  revoked.revoke(a.id);
  await assert.rejects(verifier.verifyOwnScope(root, 'read'), uniform);
  await assert.rejects(verifier.verifyOwnScope(child, 'read'), uniform);
  assert.equal(audits.at(-1).reason, 'revoked');
  // Issuer unknown to the registry.
  const unknown = fixture({ register: false });
  await assert.rejects(unknown.verifier.verifyOwnScope(mint(), 'read'), uniform);
  assert.equal(unknown.audits.at(-1).reason, 'issuer_unregistered');
  // Token signed by a different key under a registered issuer id: the embedded key is not trusted.
  const stranger = generateIssuerKey();
  const forged = issueAssignment(assignment(), stranger);
  const { verifier: strict, audits: strictAudits } = fixture();
  await assert.rejects(strict.verifyOwnScope(forged, 'read'), uniform);
  assert.equal(strictAudits.at(-1).reason, 'issuer_key_mismatch');
  // Issuer registered, but not for the token company.
  const other = randomUUID();
  const foreign = fixture();
  await assert.rejects(foreign.verifier.verifyOwnScope(mint(assignment({ companyId: other })), 'read'), uniform);
  assert.equal(foreign.audits.at(-1).reason, 'issuer_company_denied');
  // Garbage never yields a scope.
  await assert.rejects(verifier.verifyOwnScope('nmm1.not.a.token', 'read'), uniform);
});

test('protected auth locks serialize acknowledged writes despite old-directory lock replacement', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-protected-lock-'));
  const children = [];
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const moduleUrl = new URL('../dist/index.js', import.meta.url).href;
    const script = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { join } from 'node:path';
      const { dir, moduleUrl, file, value, label, pause } = JSON.parse(process.env.NMM_TEST_PROTECTED_LOCK);
      const marker = name => join(dir, label + '-' + name);
      const wait = name => {
        const deadline = Date.now() + 15000;
        while (!fs.existsSync(marker(name))) {
          if (Date.now() >= deadline) throw new Error('Test barrier expired');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
      };
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (pause && to === join(dir, 'owner', file + '.anchor.pending')) {
          fs.writeFileSync(marker('paused'), '');
          wait('release');
        }
        rename(from, to);
      };
      syncBuiltinESMExports();
      const auth = await import(moduleUrl);
      const store = file === 'issuers.json' ? new auth.JsonIssuerRegistry(dir) : new auth.JsonRevocationStore(dir);
      fs.writeFileSync(marker('ready'), '');
      wait('start');
      if (file === 'issuers.json') store.register(value);
      else store.revoke(value);
      fs.writeFileSync(marker('ack'), '');
    `;
    async function until(path) {
      const deadline = Date.now() + 15000;
      while (!existsSync(path)) {
        assert.ok(Date.now() < deadline, 'Test barrier expired: ' + path);
        await delay(15);
      }
    }
    for (const file of ['revocations.json', 'issuers.json']) {
      const values = file === 'issuers.json'
        ? Array.from({ length: 2 }, () => ({ ...issuer, id: randomUUID(), publicKey: generateIssuerKey().publicKey }))
        : [assignment().id, assignment().id];
      const labels = ['a', 'b'].map(label => file + '-' + label);
      const marker = (i, name) => join(dir, labels[i] + '-' + name);
      const writers = values.map((value, i) => {
        const proc = spawn(process.execPath, ['--experimental-wasm-modules', '--input-type=module', '-e', script], {
          env: { ...process.env, NMM_TEST_PROTECTED_LOCK: JSON.stringify({ dir, moduleUrl, file, value, label: labels[i], pause: i === 0 }) },
          stdio: 'ignore', windowsHide: true,
        });
        children.push(proc);
        return once(proc, 'exit');
      });
      await Promise.all(labels.map((_, i) => until(marker(i, 'ready'))));
      writeFileSync(marker(0, 'start'), '');
      await until(marker(0, 'paused'));
      const oldLock = join(dir, file + '.lock');
      rmSync(oldLock, { force: true });
      writeFileSync(oldLock, JSON.stringify({ nonce: randomUUID(), pid: process.pid, timestamp: 0 }));
      writeFileSync(marker(1, 'start'), '');
      // A vulnerable second writer finishes while the first is paused.
      await Promise.race([writers[1], delay(1200)]);
      writeFileSync(marker(0, 'release'), '');
      for (const result of await Promise.all(writers)) assert.equal(result[0], 0);
      assert.ok(labels.every((_, i) => existsSync(marker(i, 'ack'))));
      if (file === 'issuers.json') {
        const registry = new JsonIssuerRegistry(dir);
        for (const value of values) assert.deepEqual(registry.get(value.id), value);
      } else {
        const revoked = new JsonRevocationStore(dir);
        for (const value of values) assert.equal(revoked.hasAny([value]), true);
      }
    }
  } finally {
    for (const proc of children) if (proc.exitCode === null && proc.signalCode === null) {
      const exited = once(proc, 'exit');
      proc.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('an owner directory or state key that is a link to somewhere else is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-owner-link-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'nmm-owner-target-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    assert.equal(new JsonRevocationStore(dir).hasAny([randomUUID()]), false);
    // Move the real owner directory away and leave a junction (a directory link on Windows) in its place.
    renameSync(join(dir, 'owner'), join(elsewhere, 'owner'));
    symlinkSync(join(elsewhere, 'owner'), join(dir, 'owner'), 'junction');
    assert.throws(() => new JsonRevocationStore(dir), /Untrusted owner directory/);
  } finally {
    rmSync(join(dir, 'owner'), { force: true, recursive: false });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    rmSync(elsewhere, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('old primary-directory locks and intents do not block or authorize recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-legacy-lock-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const lock = join(dir, 'revocations.json.lock');
    writeFileSync(lock, JSON.stringify({ nonce: randomUUID(), pid: process.pid, timestamp: Date.now() }));
    const id = randomUUID();
    const store = new JsonRevocationStore(dir);
    const before = readFileSync(join(dir, 'revocations.json'));
    store.revoke(id);
    const after = readFileSync(join(dir, 'revocations.json'));
    writeFileSync(join(dir, 'revocations.json.pending'), JSON.stringify([JSON.parse(before).mac, JSON.parse(after).mac]));
    writeFileSync(join(dir, 'revocations.json'), before);
    assert.throws(() => new JsonRevocationStore(dir), /State generation mismatch/);
    writeFileSync(join(dir, 'revocations.json'), after);
    assert.equal(new JsonRevocationStore(dir).hasAny([id]), true);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('writer losing its protected lease before anchor publication fails and can retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-lost-lease-'));
  try {
    mkdirSync(join(dir, 'owner'));
    initializeJsonStores(dir);
    const id = randomUUID();
    const child = spawnSync(process.execPath, ['--experimental-wasm-modules', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { join } from 'node:path';
      const { dir, id, moduleUrl } = JSON.parse(process.env.NMM_TEST_LOST_LEASE);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        rename(from, to);
        if (to === join(dir, 'owner', 'revocations.json.anchor.pending')) {
          fs.rmSync(join(dir, 'owner', 'revocations.json.lock'), { force: true });
        }
      };
      syncBuiltinESMExports();
      const { JsonRevocationStore } = await import(moduleUrl);
      assert.throws(() => new JsonRevocationStore(dir).revoke(id), /State lock lost; retry operation/);
    `], { env: { ...process.env, NMM_TEST_LOST_LEASE: JSON.stringify({ dir, id, moduleUrl: new URL('../dist/index.js', import.meta.url).href }) },
      encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const store = new JsonRevocationStore(dir);
    assert.equal(store.hasAny([id]), false);
    store.revoke(id);
    assert.equal(store.hasAny([id]), true);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
