import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, statSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../nmm.cjs', import.meta.url));
test('CLI smoke: init, register, issue, narrow, verify, revoke', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-cli-'));
  const company = randomUUID(), team = randomUUID(), project = randomUUID();
  const scope = ['--company', company, '--team', team, '--project', project];
  const call = (args, input, status = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--data-dir', dir], {
      input, encoding: 'utf8', windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, 'CLI command ' + args.slice(0, 2).join(' ') + ' exit status');
    // Report only command name and status. Neither keys nor bearer tokens enter the test log.
    console.log(args.slice(0, 2).join(' ') + ' -> exit ' + result.status);
    return { output: result.stdout.trim(), error: result.stderr };
  };
  try {
    if (process.platform === 'win32') {
      const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      const grant = spawnSync(join(system32, 'icacls.exe'), [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { encoding: 'utf8', windowsHide: true });
      assert.equal(grant.status, 0);
    }
    const publicKey = call(['issuer', 'init']).output;
    assert.match(publicKey, /^[a-f0-9]{64}$/);
    const keyFile = join(dir, 'owner', 'issuer.json');
    const key = JSON.parse(readFileSync(keyFile, 'utf8'));
    assert.equal(publicKey, key.publicKey);
    assert.notEqual(publicKey, key.privateKey);
    if (process.platform === 'win32') {
      const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      const acl = spawnSync(join(system32, 'icacls.exe'), [keyFile], { encoding: 'utf8', windowsHide: true });
      assert.equal(acl.status, 0);
      const sid = spawnSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).stdout;
      assert.match(sid, /S-1-[0-9-]+/);
      // Inspect the ACL with PowerShell as SIDs, independent of localized user names.
      for (const path of [dir, join(dir, 'owner'), keyFile, join(dir, 'owner', 'state.key'),
        ...['issuers.json', 'revocations.json', 'clock.json'].flatMap(name => [join(dir, name), join(dir, 'owner', name + '.anchor')])]) {
        const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          "(Get-Acl -LiteralPath $env:NMM_TEST_KEY_FILE).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }"],
          { encoding: 'utf8', windowsHide: true, env: { ...process.env, NMM_TEST_KEY_FILE: path } });
        assert.equal(ps.status, 0);
        assert.deepEqual([...new Set(ps.stdout.trim().split(/\r?\n/))], [sid.match(/S-1-[0-9-]+/)[0]], 'ACL for ' + path);
      }
      console.log('pre-created data directory, key and store ACLs -> current Windows user only');
    } else assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    const issuerId = call(['issuer', 'register', '--company', company]).output;
    assert.equal(issuerId, key.id);
    const token = call(['assignment', 'issue', ...scope, '--role', 'worker', '--ops', 'read,capture', '--budget', '100', '--ttl', '1h']).output;
    assert.match(token, /^nmm1\./);
    const child = call(['assignment', 'narrow', '--project', project, '--ops', 'read', '--budget', '10', '--ttl', '10m'], token).output;
    const verified = JSON.parse(call(['assignment', 'verify', ...scope, '--op', 'read'], child).output);
    assert.deepEqual(verified.operations, ['read']);
    assert.equal(verified.tokenBudget, 10);
    const failure = call(['assignment', 'verify', ...scope, '--op', 'capture'], child, 1);
    assert.equal(failure.output, '');
    call(['assignment', 'revoke', '--id', verified.id]);
    const revoked = call(['assignment', 'verify', ...scope, '--op', 'read'], child, 1);
    assert.equal(revoked.output, '');
    assert.equal(revoked.error.replace(/\(node:\d+\)/g, '(node)'), failure.error.replace(/\(node:\d+\)/g, '(node)'));
    call(['assignment', 'verify', ...scope, '--op', 'capture'], token);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI refuses uninitialized directories and supplies static help without state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-cli-empty-'));
  try {
    const call = args => spawnSync(process.execPath, [cli, ...args, '--data-dir', dir], { encoding: 'utf8' });
    assert.equal(call(['issuer', 'register', '--company', randomUUID()]).status, 1);
    assert.deepEqual(readdirSync(dir), []);
    for (const args of [['-h'], ['--help'], ['assignment', 'issue', '--help']]) {
      const result = call(args);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /Usage: nmm/);
    }
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI limits TTL and budget, supports configured caps, and persists four parallel revokes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-cli-parallel-'));
  const company = randomUUID(), team = randomUUID(), project = randomUUID();
  const base = ['assignment', 'issue', '--company', company, '--team', team, '--project', project, '--role', 'worker', '--ops', 'read'];
  const call = (args, env = {}) => spawnSync(process.execPath, [cli, ...args, '--data-dir', dir], {
    encoding: 'utf8', env: { ...process.env, ...env }, windowsHide: true,
  });
  try {
    assert.equal(call(['issuer', 'init']).status, 0);
    assert.equal(call(['issuer', 'register', '--company', company]).status, 0);
    assert.equal(call([...base, '--budget', '1000001', '--ttl', '1h']).status, 1);
    assert.equal(call([...base, '--budget', '100', '--ttl', '31d']).status, 1);
    assert.equal(call([...base, '--budget', '11', '--ttl', '1h'], { NMM_MAX_BUDGET: '10' }).status, 1);
    assert.equal(call([...base, '--budget', '10', '--ttl', '61s'], { NMM_MAX_TTL_SECONDS: '60' }).status, 1);
    assert.equal(call([...base, '--budget', '10', '--ttl', '60s'], { NMM_MAX_BUDGET: '10', NMM_MAX_TTL_SECONDS: '60' }).status, 0);
    const ids = Array.from({ length: 4 }, () => randomUUID());
    await Promise.all(ids.map(id => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'assignment', 'revoke', '--id', id, '--data-dir', dir], { stdio: 'ignore', windowsHide: true });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('Parallel revoke failed: ' + code)));
    })));
    const snapshot = JSON.parse(readFileSync(join(dir, 'revocations.json'), 'utf8'));
    assert.equal(snapshot.generation, 4);
    assert.deepEqual(new Set(snapshot.value), new Set(ids));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parallel CLI breakers recover one stale lease and serialize every revoke', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-cli-breakers-'));
  try {
    const init = spawnSync(process.execPath, [cli, 'issuer', 'init', '--data-dir', dir], { stdio: 'ignore' });
    assert.equal(init.status, 0);
    const lock = join(dir, 'owner', 'revocations.json.lock');
    writeFileSync(lock, JSON.stringify({ nonce: randomUUID(), pid: process.pid, timestamp: Date.now() - 600_000 }));
    const ids = Array.from({ length: 8 }, () => randomUUID());
    await Promise.all(ids.map(id => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'assignment', 'revoke', '--id', id, '--data-dir', dir], { stdio: 'ignore', windowsHide: true });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('Parallel revoke failed: ' + code)));
    })));
    const snapshot = JSON.parse(readFileSync(join(dir, 'revocations.json'), 'utf8'));
    assert.equal(snapshot.generation, ids.length);
    assert.deepEqual(new Set(snapshot.value), new Set(ids));
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(lock + '.recovery'), false);
    assert.equal(readdirSync(dir).some(name => name.endsWith('.stale')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
