import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync, fsyncSync, statSync } from 'node:fs';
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

// The protected owner directory holds a separate MAC key and the last accepted
// snapshot for each store. Losing either file denies access; initialization is explicit.
type Snapshot<T> = { generation: number; value: T; mac: string };
const waitCell = new Int32Array(new SharedArrayBuffer(4));
const lockTimeoutMs = 10_000;
const staleLockMs = 60_000;

function mac(key: Buffer, name: string, generation: number, value: unknown): string {
  return createHmac('sha256', key).update(JSON.stringify([name, generation, value])).digest('hex');
}
function sealed<T>(key: Buffer, name: string, generation: number, value: T): Snapshot<T> {
  return { generation, value, mac: mac(key, name, generation, value) };
}
function writeExclusive(filename: string, contents: string | Buffer): void {
  const fd = openSync(filename, 'wx', 0o600);
  try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
}
function atomicWrite(filename: string, contents: string): void {
  const temp = filename + '.' + randomUUID() + '.tmp';
  try {
    writeExclusive(temp, contents);
    renameSync(temp, filename);
  } finally { rmSync(temp, { force: true }); }
}
function stateKey(directory: string): Buffer {
  const key = readFileSync(join(directory, 'owner', 'state.key'));
  if (key.length !== 32) throw new Error('Invalid state key');
  return key;
}
const initialStates = { 'issuers.json': [], 'revocations.json': [], 'clock.json': 0 };

/** Called once by issuer init, after protecting both directories. */
export function initializeJsonStores(directory: string): void {
  const key = randomBytes(32);
  writeExclusive(join(directory, 'owner', 'state.key'), key);
  for (const [name, value] of Object.entries(initialStates)) {
    const state = sealed(key, name, 0, value);
    writeExclusive(join(directory, name), JSON.stringify(state) + '\n');
    writeExclusive(join(directory, 'owner', name + '.anchor'), JSON.stringify(state) + '\n');
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
function staleLock(filename: string): boolean {
  try {
    const stat = statSync(filename);
    const age = Date.now() - stat.mtimeMs;
    try {
      const owner = JSON.parse(readFileSync(filename, 'utf8')) as { pid: number; timestamp: number };
      if (Number.isSafeInteger(owner.pid) && owner.pid > 0 && Number.isFinite(owner.timestamp)) {
        // A live writer must never lose its lock merely for being slow.
        return !pidAlive(owner.pid);
      }
    } catch { /* An interrupted lock creation can leave malformed metadata. */ }
    return age > staleLockMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// Recovery is serialized with a separate gate so competing recoverers cannot
// unlink a replacement lock. A live writer is never displaced.
function recoverLock(filename: string, depth = 0): void {
  if (depth >= 4) throw new Error('State recovery chain exhausted');
  const gate = filename + '.recovery';
  try { writeExclusive(gate, JSON.stringify({ pid: process.pid, timestamp: Date.now() })); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (staleLock(gate)) recoverLock(gate, depth + 1);
    return;
  }
  try { if (staleLock(filename)) rmSync(filename, { force: true }); }
  finally { rmSync(gate, { force: true }); }
}
function withLock<T>(filename: string, action: () => T): T {
  const lock = filename + '.lock';
  const deadline = performance.now() + lockTimeoutMs;
  let delay = 5;
  for (;;) {
    try { writeExclusive(lock, JSON.stringify({ pid: process.pid, timestamp: Date.now() })); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (staleLock(lock)) recoverLock(lock);
      if (performance.now() >= deadline) throw new Error('State lock timeout');
      Atomics.wait(waitCell, 0, 0, delay);
      delay = Math.min(delay * 2, 100);
    }
  }
  try { return action(); }
  finally { rmSync(lock, { force: true }); }
}

class JsonState<T> {
  private readonly filename: string;
  private readonly anchor: string;
  private readonly key: Buffer;
  constructor(directory: string, private readonly name: string, private readonly parse: (value: unknown) => T) {
    this.filename = join(directory, name);
    this.anchor = join(directory, 'owner', name + '.anchor');
    this.key = stateKey(directory);
    this.read();
  }
  private snapshot(filename: string): Snapshot<T> {
    const data = JSON.parse(readFileSync(filename, 'utf8')) as Snapshot<unknown>;
    if (!Number.isSafeInteger(data.generation) || data.generation < 0 ||
        typeof data.mac !== 'string' || !/^[a-f0-9]{64}$/.test(data.mac)) throw new Error('Invalid state snapshot');
    const expected = mac(this.key, this.name, data.generation, data.value);
    if (!timingSafeEqual(Buffer.from(data.mac, 'hex'), Buffer.from(expected, 'hex'))) {
      throw new Error('Invalid state MAC');
    }
    return { generation: data.generation, value: this.parse(data.value), mac: data.mac };
  }
  private checked(): Snapshot<T> {
    const state = this.snapshot(this.filename);
    const anchor = this.snapshot(this.anchor);
    if (state.generation !== anchor.generation || state.mac !== anchor.mac) {
      throw new Error('State generation mismatch');
    }
    return state;
  }
  read(): T { return withLock(this.filename, () => this.checked().value); }
  update(transform: (value: T) => T): T {
    return withLock(this.filename, () => {
      const current = this.checked();
      const next = this.parse(transform(current.value));
      if (JSON.stringify(next) === JSON.stringify(current.value)) return current.value;
      const generation = current.generation + 1;
      if (!Number.isSafeInteger(generation)) throw new Error('State generation exhausted');
      const state = sealed(this.key, this.name, generation, next);
      const contents = JSON.stringify(state) + '\n';
      // Advance the protected anchor first. An interrupted pair of writes fails closed.
      atomicWrite(this.anchor, contents);
      atomicWrite(this.filename, contents);
      return next;
    });
  }
}

export class JsonIssuerRegistry implements IssuerRegistry {
  private readonly state: JsonState<Issuer[]>;
  constructor(directory: string) { this.state = new JsonState(directory, 'issuers.json', validateRegistry); }
  get(id: string) { return this.state.read().find(i => i.id === idSchema.parse(id)); }
  register(issuer: Issuer) { this.state.update(values => addIssuer(values, issuer)); }
  revoke(id: string) { this.state.update(values => revokeIssuer(values, id)); }
}
export class JsonRevocationStore implements RevocationStore {
  private readonly state: JsonState<string[]>;
  constructor(directory: string) { this.state = new JsonState(directory, 'revocations.json', validateRevocations); }
  hasAny(ids: readonly string[]) {
    const revoked = new Set(this.state.read());
    return ids.some(id => revoked.has(revocationId(id)));
  }
  revoke(id: string) { this.state.update(values => [...new Set([...values, revocationId(id)])]); }
}
export class JsonClockStore implements ClockStore {
  private readonly state: JsonState<number>;
  constructor(directory: string) { this.state = new JsonState(directory, 'clock.json', validateTime); }
  observe(now: number, toleranceMs: number) {
    let effective: number | undefined;
    this.state.update(previous => {
      effective = effectiveTime(previous, now, toleranceMs);
      return effective ?? previous;
    });
    return effective;
  }
}
