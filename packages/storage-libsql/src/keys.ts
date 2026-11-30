import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { idSchema, MemoryError } from '@nmm/contracts';
import { protectKeyPath } from './key-permissions.js';

export function companyId(value: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new MemoryError('INVALID', 'Invalid company identifier');
  return parsed.data.toLowerCase();
}

/** Publish a fully written key with no second hard-linked name. Caller holds the key lock. */
function publish(path: string, content: Buffer): void {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      protectKeyPath(temporary);
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, path);
    if (process.platform !== 'win32') {
      const directory = openSync(resolve(path, '..'), 'r');
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    if (existsSync(temporary)) destroy(temporary);
  }
}

function destroy(path: string, retained?: string): void {
  if (!existsSync(path)) return;
  const info = lstatSync(path);
  if (!info.isFile()) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Unexpected key file');
  // A legacy hard link aliases the retained key; unlink it without overwriting that key.
  const original = retained && existsSync(retained) ? statSync(retained) : undefined;
  if (!original || info.dev !== original.dev || info.ino !== original.ino) {
    protectKeyPath(path);
    const fd = openSync(path, 'r+');
    try {
      writeSync(fd, Buffer.alloc(info.size), 0, info.size, 0);
      fsyncSync(fd);
    } finally { closeSync(fd); }
  }
  unlinkSync(path);
}

export class KeyStore {
  readonly directory: string;
  private readonly root: Buffer;

  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    protectKeyPath(this.directory, true);
    this.root = this.lock(() => {
      const rootPath = join(this.directory, 'root.key');
      for (const file of readdirSync(this.directory)) {
        const match = /^(root|audit|[0-9a-f-]+)\.key\..+\.tmp$/i.exec(file);
        if (match) destroy(join(this.directory, file), this.keyPath(match[1]!));
      }
      for (const file of readdirSync(this.directory)) {
        if (file.endsWith('.purged')) this.finishPurge(companyId(file.slice(0, -7)));
      }
      if (!existsSync(rootPath)) {
        if (readdirSync(this.directory).some(name => /\.(key|db|purged)(?:$|-)/.test(name))) {
          throw new MemoryError('PROVIDER_UNAVAILABLE', 'Root key is missing');
        }
        const generated = randomBytes(32);
        try { publish(rootPath, generated); } finally { generated.fill(0); }
      }
      for (const file of readdirSync(this.directory)) {
        if (/^(root|audit|[0-9a-f-]+)\.key$/i.test(file)) {
          const path = join(this.directory, file);
          if (!lstatSync(path).isFile()) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Unexpected key file');
          protectKeyPath(path);
        }
      }
      const root = readFileSync(rootPath);
      if (root.length !== 32) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Invalid root key');
      return root;
    });
  }

  // Serialize key creation, startup sweeping and destruction across local processes.
  private lock<T>(operation: () => T): T {
    const path = join(this.directory, '.keys.lock');
    const token = randomUUID();
    const candidate = path + '.' + token;
    mkdirSync(candidate, { mode: 0o700 });
    try {
      writeFileSync(join(candidate, 'owner'), JSON.stringify({ pid: process.pid, token }), { mode: 0o600, flush: true });
      for (let attempt = 0; ; attempt++) {
        try { renameSync(candidate, path); break; }
        catch (error) {
          if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
          try {
            const owner = JSON.parse(readFileSync(join(path, 'owner'), 'utf8')) as { pid: number; token: string };
            if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !idSchema.safeParse(owner.token).success) throw new Error('Invalid key lock owner');
            try { process.kill(owner.pid, 0); }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
                // Keep the nonempty quarantine directory. Other contenders that observed
                // this dead owner cannot accidentally rename a newly acquired lock over it.
                const abandoned = path + '.abandoned.' + owner.token;
                try { renameSync(path, abandoned); }
                catch (error) {
                  if (!['ENOENT','EEXIST','ENOTEMPTY','EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
                }
              }
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
          if (attempt >= 250) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Key storage is locked');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      }
      try { return operation(); }
      finally {
        const released = path + '.released.' + token;
        // On Windows a contender reading the owner file briefly pins the directory.
        // Retry so a successful operation is not failed by releasing its lock.
        for (let attempt = 0; ; attempt++) {
          try { renameSync(path, released); break; }
          catch (error) {
            if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '') || attempt >= 250) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          }
        }
        rmSync(released, { recursive: true, force: true });
      }
    } finally { rmSync(candidate, { recursive: true, force: true }); }
  }

  database(name: string): string { return join(this.directory, name + '.db'); }
  private keyPath(name: string): string { return join(this.directory, name + '.key'); }
  private marker(name: string): string { return join(this.directory, name + '.purged'); }
  private temporaryKeys(name: string): string[] {
    return readdirSync(this.directory).filter(file => file.startsWith(name + '.key.') && file.endsWith('.tmp'));
  }

  has(name: string): boolean {
    return this.lock(() => {
      if (existsSync(this.marker(name))) { this.finishPurge(name); return false; }
      return existsSync(this.keyPath(name));
    });
  }

  get(name: string, create = false): Buffer {
    if (name !== 'audit') name = companyId(name);
    return this.lock(() => {
      if (existsSync(this.marker(name))) {
        this.finishPurge(name);
        throw new MemoryError('NOT_FOUND');
      }
      const path = this.keyPath(name);
      if (!existsSync(path)) {
        if (!create || existsSync(this.database(name))) throw new MemoryError('NOT_FOUND');
        const key = randomBytes(32);
        try {
          const nonce = randomBytes(12);
          const cipher = createCipheriv('aes-256-gcm', this.root, nonce);
          cipher.setAAD(Buffer.from('nmm-key-v1:' + name));
          const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
          publish(path, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]));
        } finally { key.fill(0); }
      }
      protectKeyPath(path);
      try {
        const wrapped = readFileSync(path);
        if (wrapped.length !== 60) throw new Error('Invalid wrapped key');
        const decipher = createDecipheriv('aes-256-gcm', this.root, wrapped.subarray(0, 12));
        decipher.setAAD(Buffer.from('nmm-key-v1:' + name));
        decipher.setAuthTag(wrapped.subarray(12, 28));
        return Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]);
      } catch {
        throw new MemoryError('PROVIDER_UNAVAILABLE', 'Company key cannot be opened');
      }
    });
  }

  private finishPurge(name: string): void {
    destroy(this.keyPath(name));
    for (const file of this.temporaryKeys(name)) destroy(join(this.directory, file));
    if (existsSync(this.keyPath(name)) || this.temporaryKeys(name).length) {
      throw new MemoryError('PROVIDER_UNAVAILABLE', 'Company key destruction is pending');
    }
    if (readFileSync(this.marker(name), 'utf8') !== 'purged\n') {
      publish(this.marker(name), Buffer.from('purged\n'));
    }
  }

  purge(id: string): void {
    const name = companyId(id);
    this.lock(() => {
      if (!existsSync(this.marker(name))) {
        if (!existsSync(this.keyPath(name))) throw new MemoryError('NOT_FOUND');
        publish(this.marker(name), Buffer.from('purge pending\n'));
      }
      this.finishPurge(name);
    });
  }

  close(): void { this.root.fill(0); }
}
