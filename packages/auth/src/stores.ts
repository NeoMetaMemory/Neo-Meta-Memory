import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { join } from 'node:path';
import { idSchema, issuerSchema } from '@nmm/contracts';
import type { Issuer } from '@nmm/contracts';
import { normalizePublicKey } from './keys.js';

export interface IssuerRegistry {
  get(id: string): Issuer | undefined;
  register(issuer: Issuer): void;
  revoke(id: string): void;
}
export interface RevocationStore {
  hasAny(ids: readonly string[]): boolean;
  revoke(id: string): void;
}
export interface ClockStore {
  observe(now: number, toleranceMs: number): number | undefined;
}

function validateIssuer(value: unknown): Issuer {
  const issuer = issuerSchema.parse(value);
  return { ...issuer, publicKey: normalizePublicKey(issuer.publicKey) };
}
function validateRegistry(value: unknown): Issuer[] {
  if (!Array.isArray(value)) throw new Error('Invalid registry');
  const issuers = value.map(validateIssuer);
  if (new Set(issuers.map(i => i.id)).size !== issuers.length ||
      new Set(issuers.map(i => i.publicKey)).size !== issuers.length) throw new Error('Duplicate issuer ID or key');
  return issuers;
}
function addIssuer(issuers: Issuer[], value: Issuer): Issuer[] {
  return validateRegistry([...issuers, value]);
}
function revokeIssuer(issuers: Issuer[], id: string): Issuer[] {
  const normalized = idSchema.parse(id);
  if (!issuers.some(i => i.id === normalized)) throw new Error('Unknown issuer');
  return issuers.map(i => i.id === normalized ? { ...i, status: 'revoked' } : i);
}
function revocationId(id: unknown): string {
  if (typeof id !== 'string') throw new Error('Invalid revocation ID');
  if (/^[a-f0-9]{128}$/i.test(id)) return id.toLowerCase();
  return idSchema.parse(id);
}
function validateRevocations(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('Invalid revocation store');
  return value.map(revocationId);
}
function validateTime(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid clock');
  return value;
}
function effectiveTime(previous: number, now: number, tolerance: number): number | undefined {
  validateTime(now);
  validateTime(tolerance);
  return previous - now > tolerance ? undefined : Math.max(previous, now);
}

export class MemoryIssuerRegistry implements IssuerRegistry {
  private issuers: Issuer[] = [];
  get(id: string) { return structuredClone(this.issuers.find(i => i.id === idSchema.parse(id))); }
  register(issuer: Issuer) { this.issuers = addIssuer(this.issuers, issuer); }
  revoke(id: string) { this.issuers = revokeIssuer(this.issuers, id); }
}
export class MemoryRevocationStore implements RevocationStore {
  private ids = new Set<string>();
  hasAny(ids: readonly string[]) { return ids.some(id => this.ids.has(revocationId(id))); }
  revoke(id: string) { this.ids.add(revocationId(id)); }
}
export class MemoryClockStore implements ClockStore {
  private latest = 0;
  observe(now: number, toleranceMs: number) {
    const effective = effectiveTime(this.latest, now, toleranceMs);
    if (effective !== undefined) this.latest = effective;
    return effective;
  }
}

// Serialize read-modify-write across processes. Contention or a stale lock fails closed.
// Atomic rename means readers always see a complete snapshot.
class JsonState<T> {
  private readonly filename: string;
  constructor(directory: string, name: string, private readonly initial: T, private readonly parse: (value: unknown) => T) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.filename = join(directory, name);
    try { this.read(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.update(value => value, true);
    }
  }
  read(): T {
    return this.parse(JSON.parse(readFileSync(this.filename, 'utf8')));
  }
  update(transform: (value: T) => T, initialize = false): T {
    const lock = this.filename + '.lock';
    const fd = openSync(lock, 'wx', 0o600);
    const temp = this.filename + '.' + randomUUID() + '.tmp';
    try {
      let current: T;
      try { current = this.read(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // Initialization is allowed only by the constructor, using an explicit initial value.
        if (!initialize) throw error;
        current = this.initial;
      }
      const next = this.parse(transform(current));
      writeFileSync(temp, JSON.stringify(next) + '\n', { mode: 0o600, flag: 'wx' });
      const tempFd = openSync(temp, 'r+');
      try { fsyncSync(tempFd); } finally { closeSync(tempFd); }
      renameSync(temp, this.filename);
      return next;
    } finally {
      try { rmSync(temp, { force: true }); }
      finally { closeSync(fd); rmSync(lock, { force: true }); }
    }
  }
}
export class JsonIssuerRegistry implements IssuerRegistry {
  private readonly state: JsonState<Issuer[]>;
  constructor(directory: string) { this.state = new JsonState(directory, 'issuers.json', [], validateRegistry); }
  get(id: string) { return this.state.read().find(i => i.id === idSchema.parse(id)); }
  register(issuer: Issuer) { this.state.update(values => addIssuer(values, issuer)); }
  revoke(id: string) { this.state.update(values => revokeIssuer(values, id)); }
}
export class JsonRevocationStore implements RevocationStore {
  private readonly state: JsonState<string[]>;
  constructor(directory: string) { this.state = new JsonState(directory, 'revocations.json', [], validateRevocations); }
  hasAny(ids: readonly string[]) {
    const revoked = new Set(this.state.read());
    return ids.some(id => revoked.has(revocationId(id)));
  }
  revoke(id: string) { this.state.update(values => [...new Set([...values, revocationId(id)])]); }
}
export class JsonClockStore implements ClockStore {
  private readonly state: JsonState<number>;
  constructor(directory: string) { this.state = new JsonState(directory, 'clock.json', 0, validateTime); }
  observe(now: number, toleranceMs: number) {
    let effective: number | undefined;
    this.state.update(previous => {
      effective = effectiveTime(previous, now, toleranceMs);
      return effective ?? previous;
    });
    return effective;
  }
}
