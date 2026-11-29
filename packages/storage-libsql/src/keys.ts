import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { idSchema, MemoryError } from '@nmm/contracts';

export function companyId(value: string): string {
  const parsed = idSchema.safeParse(value);
  if (!parsed.success) throw new MemoryError('INVALID', 'Invalid company identifier');
  return parsed.data.toLowerCase();
}

/** Publish a fully written file without overwriting an existing key. */
function createOnce(path: string, content: Buffer): void {
  const temporary = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
  try {
    linkSync(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    unlinkSync(temporary);
  }
}

export class KeyStore {
  readonly directory: string;
  private readonly root: Buffer;

  constructor(directory: string) {
    this.directory = resolve(directory);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const rootPath = join(this.directory, 'root.key');
    if (!existsSync(rootPath)) {
      if (readdirSync(this.directory).some(name => /\.(key|db|purged)(?:$|-)/.test(name))) {
        throw new MemoryError('PROVIDER_UNAVAILABLE', 'Root key is missing');
      }
      const generated = randomBytes(32);
      try { createOnce(rootPath, generated); } finally { generated.fill(0); }
    }
    this.root = readFileSync(rootPath);
    if (this.root.length !== 32) throw new MemoryError('PROVIDER_UNAVAILABLE', 'Invalid root key');
  }

  database(name: string): string { return join(this.directory, name + '.db'); }
  private keyPath(name: string): string { return join(this.directory, name + '.key'); }
  private marker(name: string): string { return join(this.directory, name + '.purged'); }

  has(name: string): boolean {
    return !existsSync(this.marker(name)) && existsSync(this.keyPath(name));
  }

  get(name: string, create = false): Buffer {
    if (name !== 'audit') name = companyId(name);
    if (existsSync(this.marker(name))) throw new MemoryError('NOT_FOUND');
    const path = this.keyPath(name);
    if (!existsSync(path)) {
      if (!create || existsSync(this.database(name))) throw new MemoryError('NOT_FOUND');
      const key = randomBytes(32);
      try {
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.root, nonce);
        cipher.setAAD(Buffer.from('nmm-key-v1:' + name));
        const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
        createOnce(path, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]));
      } finally { key.fill(0); }
    }
    if (existsSync(this.marker(name))) throw new MemoryError('NOT_FOUND');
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
  }

  purge(id: string): void {
    const name = companyId(id);
    // Keep the marker permanently, including when a crash interrupts key deletion.
    createOnce(this.marker(name), Buffer.from('purged\n'));
    const path = this.keyPath(name);
    if (existsSync(path)) unlinkSync(path);
  }

  close(): void { this.root.fill(0); }
}

