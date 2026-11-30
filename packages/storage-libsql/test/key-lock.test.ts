import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({ blocked: 0, lock: '' }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync(from: string, to: string) {
    // A contender reading the owner file makes Windows refuse the release rename.
    if (fs.blocked > 0 && from === fs.lock) {
      fs.blocked--;
      throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
    }
    return actual.renameSync(from, to);
  } };
});

import { KeyStore } from '../src/keys.js';

it('releases the key lock after a transient rename refusal instead of failing the operation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-key-lock-'));
  try {
    const keys = new KeyStore(directory);
    fs.lock = join(keys.directory, '.keys.lock');
    fs.blocked = 3;
    expect(keys.has('00000000-0000-4000-8000-000000000000')).toBe(false);
    expect(fs.blocked).toBe(0);
    expect(readdirSync(directory).filter(name => name.startsWith('.keys.lock'))).toEqual([]);
    keys.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
