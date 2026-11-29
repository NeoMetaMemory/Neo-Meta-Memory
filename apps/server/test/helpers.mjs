import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWrappedUntrustedContent } from '../dist/index.js';

export const cliEntry = fileURLToPath(new URL('../../cli/nmm.cjs', import.meta.url));
export const serverCli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
export const wrapper = fileURLToPath(new URL('../nmm-server.cjs', import.meta.url));
export const aprilFixture = JSON.parse(readFileSync(new URL('../../../fixtures/company-a-april.json', import.meta.url), 'utf8'));
export const companyA = aprilFixture.scope.companyId;
export const teamA = aprilFixture.scope.teamId;
export const projectA = aprilFixture.scope.projectId;

export function runCli(dir, args) {
  const res = spawnSync(process.execPath, [cliEntry, ...args, '--data-dir', dir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `CLI ${args.slice(0, 2).join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** The text is one or more untrusted-source blocks that contain `expected`, and nothing else. */
export function assertWrappedOnly(text, expected) {
  assert.equal(typeof text, 'string');
  assert.ok(text.length > 0 && isWrappedUntrustedContent(text), 'output is not solely wrapped untrusted content: ' + text);
  assert.ok(text.includes(expected), `wrapped text should contain ${expected}`);
}

export function setupDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-server-e2e-'));
  const companyB = randomUUID();
  const teamB = randomUUID();
  const projectB = randomUUID();

  runCli(dir, ['issuer', 'init']);
  runCli(dir, ['issuer', 'register', '--company', `${companyA},${companyB}`]);

  const tokenA = runCli(dir, [
    'assignment', 'issue',
    '--company', companyA, '--team', teamA, '--project', projectA,
    '--role', 'ingestion', '--ops', 'read,capture,correct,record_work,decide,review',
    '--budget', '1000', '--ttl', '1h', '--subject', 'server-test-a',
  ]);
  const tokenB = runCli(dir, [
    'assignment', 'issue',
    '--company', companyB, '--team', teamB, '--project', projectB,
    '--role', 'worker', '--ops', 'read,capture',
    '--budget', '1000', '--ttl', '1h', '--subject', 'server-test-b',
  ]);

  writeFileSync(join(dir, 'companies.json'), JSON.stringify({
    [companyA]: {
      sourceKinds: ['campaign-system'],
      ingestionRoles: ['ingestion'],
    },
  }));

  return { dir, tokenA, tokenB, companyB, teamB, projectB };
}

// Deliberately strict: a database file that stays locked after close() must fail the test, not be tolerated.
export function cleanupDir(dir) {
  rmSync(dir, { recursive: true });
}

/** Command lines of the process and its direct children, read from the operating system. */
export function processTreeCommandLines(rootPid) {
  if (process.platform === 'win32') {
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq ${rootPid} -or $_.ParentProcessId -eq ${rootPid} } | ForEach-Object { $_.CommandLine }`;
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    assert.ifError(res.error);
    return res.stdout.split(/\r?\n/).filter(Boolean);
  }
  const res = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' });
  assert.ifError(res.error);
  return res.stdout.split('\n').filter(line => {
    const [pid, ppid] = line.trim().split(/\s+/);
    return Number(pid) === rootPid || Number(ppid) === rootPid;
  });
}
