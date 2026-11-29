import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs';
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
      const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "(Get-Acl -LiteralPath $env:NMM_TEST_KEY_FILE).Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }"],
        { encoding: 'utf8', windowsHide: true, env: { ...process.env, NMM_TEST_KEY_FILE: keyFile } });
      assert.equal(ps.status, 0);
      assert.deepEqual([...new Set(ps.stdout.trim().split(/\r?\n/))], [sid.match(/S-1-[0-9-]+/)[0]]);
      console.log('issuer key ACL -> current Windows user only');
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
