import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryError } from '@nmm/contracts';

const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');

export function protectKeyPath(path: string, directory = false): void {
  try {
    if (process.platform !== 'win32') {
      chmodSync(path, directory ? 0o700 : 0o600);
      return;
    }
    const options = { encoding: 'utf8' as const, windowsHide: true };
    const sid = execFileSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options).match(/S-1-[0-9-]+/)?.[0];
    if (!sid) throw new Error('Cannot determine owner SID');
    const icacls = (args: string[]) => execFileSync(join(system32, 'icacls.exe'), args, options);
    const verify = () => {
      const temporary = mkdtempSync(join(tmpdir(), 'nmm-acl-'));
      try {
        const file = join(temporary, 'acl.txt');
        icacls([path, '/save', file]);
        const acl = readFileSync(file, 'utf16le').split(/\r?\n/).find(line => line.startsWith('D:'));
        const expected = '(A;' + (directory ? 'OICI' : '') + ';FA;;;' + sid + ')';
        return !!acl && /^D:P[A-Z]*\(/.test(acl) && acl.slice(acl.indexOf('(')) === expected;
      } finally { rmSync(temporary, { recursive: true, force: true }); }
    };
    if (!verify()) {
      icacls([path, '/reset']);
      icacls([path, '/grant:r', '*' + sid + ':' + (directory ? '(OI)(CI)' : '') + 'F', '/inheritance:r']);
      if (!verify()) throw new Error('Key ACL verification failed');
    }
  } catch {
    throw new MemoryError('PROVIDER_UNAVAILABLE', 'Cannot protect key storage permissions');
  }
}
