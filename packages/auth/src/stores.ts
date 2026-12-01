import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync, fsyncSync, fstatSync, linkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { threadId } from 'node:worker_threads';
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
const lockLeaseMs = 30_000;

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
function atomicWrite(filename: string, contents: string, assertOwner: () => void): void {
  const temp = filename + '.' + randomUUID() + '.tmp';
  try {
    writeExclusive(temp, contents);
    assertOwner();
    renameSync(temp, filename);
    assertOwner();
  } finally { rmSync(temp, { force: true }); }
}
/** The owner directory and its key must be real entries, never a symlink or junction redirected elsewhere. */
function assertTrustedOwner(directory: string): void {
  const owner = lstatSync(join(directory, 'owner'));
  if (owner.isSymbolicLink() || !owner.isDirectory()) throw new Error('Untrusted owner directory');
  const key = lstatSync(join(directory, 'owner', 'state.key'));
  if (key.isSymbolicLink() || !key.isFile()) throw new Error('Untrusted owner directory');
}
function stateKey(directory: string): Buffer {
  assertTrustedOwner(directory);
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
type LockOwner = { nonce: string; pid: number; threadId: number; timestamp: number };
// Locks this thread currently holds. Locking is synchronous, so a lock naming this process and thread that is not
// held here was abandoned: its release failed, for example because a scanner kept the file open on Windows.
// Without this, a long-running server would wait out the whole lease on its own leftover lock and deny every request.
const heldLocks = new Set<string>();
type LockSnapshot = { contents: string; stale: boolean };
// Windows reports a lock file that another process is deleting or renaming
// (delete pending) as EPERM, EACCES or EBUSY. Treat those as contention and retry.
const contentionCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);
function contended(error: unknown): boolean {
  return contentionCodes.has((error as NodeJS.ErrnoException).code ?? '');
}

function newLockOwner(): LockOwner {
  return { nonce: randomUUID(), pid: process.pid, threadId, timestamp: Date.now() };
}
function readLock(filename: string): LockSnapshot | undefined {
  let fd: number;
  try { fd = openSync(filename, 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const contents = readFileSync(fd, 'utf8');
    const age = Date.now() - fstatSync(fd).mtimeMs;
    let owner: Partial<LockOwner> | undefined;
    try { owner = JSON.parse(contents) ?? undefined; } catch { /* Incomplete lock creation. */ }
    if (owner && typeof owner.pid === 'number' && Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
        typeof owner.timestamp === 'number' && Number.isFinite(owner.timestamp)) {
      // Also recognize legacy PID/timestamp locks left behind by older CLI versions.
      const abandonedHere = owner.pid === process.pid && owner.threadId === threadId &&
        typeof owner.nonce === 'string' && !heldLocks.has(owner.nonce);
      return { contents, stale: abandonedHere || age > lockLeaseMs ||
        Date.now() - owner.timestamp > lockLeaseMs || !pidAlive(owner.pid) };
    }
    return { contents, stale: age > lockLeaseMs };
  } finally { closeSync(fd); }
}
function releaseLock(filename: string, owner: LockOwner): void {
  for (let attempt = 0; ; attempt++) {
    try {
      const current = readLock(filename);
      // Expired holders leave recovery to the next acquirer. Never remove a replacement.
      if (current?.contents === JSON.stringify(owner) && !current.stale) rmSync(filename, { force: true });
      return;
    } catch (error) {
      // A lock left behind is recovered by the next acquirer, so giving up here is safe. Retry for about a second
      // first, since an on-access scanner can hold a just-written file for a while under load.
      if (!contended(error) || attempt >= 100) return;
      Atomics.wait(waitCell, 0, 0, 10);
    }
  }
}

// Serialize competing recoverers and recheck the stale candidate inside the gate.
function recoverLock(filename: string, depth = 0): void {
  if (depth >= 4) throw new Error('State recovery chain exhausted');
  const gate = filename + '.recovery';
  const owner = newLockOwner();
  try { writeExclusive(gate, JSON.stringify(owner)); }
  catch (error) {
    if (contended(error)) return;
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try { if (readLock(gate)?.stale) recoverLock(gate, depth + 1); }
    catch (inner) { if (!contended(inner)) throw inner; }
    return;
  }
  heldLocks.add(owner.nonce);
  try {
    const candidate = readLock(filename);
    if (!candidate?.stale) return;
    const displaced = filename + '.' + randomUUID() + '.stale';
    try { renameSync(filename, displaced); }
    catch (error) {
      // Another process is replacing or deleting the lock. The caller retries.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || contended(error)) return;
      throw error;
    }
    if (readFileSync(displaced, 'utf8') !== candidate.contents) {
      // Restore an unexpected replacement without overwriting another claimant.
      linkSync(displaced, filename);
      rmSync(displaced);
      throw new Error('State lock changed during recovery');
    }
    rmSync(displaced);
  } finally {
    releaseLock(gate, owner);
    heldLocks.delete(owner.nonce);
  }
}
function withLock<T>(lock: string, action: (assertOwner: () => void) => T): T {
  const deadline = performance.now() + lockTimeoutMs;
  let delay = 5;
  for (;;) {
    const owner = newLockOwner();
    try { writeExclusive(lock, JSON.stringify(owner)); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && !contended(error)) throw error;
      if (code === 'EEXIST') {
        try { if (readLock(lock)?.stale) recoverLock(lock); }
        catch (inner) { if (!contended(inner)) throw inner; }
      }
      if (performance.now() >= deadline) throw new Error('State lock timeout');
      Atomics.wait(waitCell, 0, 0, delay);
      delay = Math.min(delay * 2, 100);
      continue;
    }
    const assertOwner = () => {
      const current = readLock(lock);
      if (current?.contents !== JSON.stringify(owner) || current.stale ||
          Date.now() - owner.timestamp >= lockLeaseMs) {
        throw new Error('State lock lost; retry operation');
      }
    };
    heldLocks.add(owner.nonce);
    try {
      assertOwner();
      const result = action(assertOwner);
      assertOwner();
      return result;
    }
    finally {
      // Release while still marked as held, so the release does not mistake this lock for an abandoned one.
      releaseLock(lock, owner);
      heldLocks.delete(owner.nonce);
    }
  }
}

class JsonState<T> {
  private readonly filename: string;
  private readonly anchor: string;
  private readonly lock: string;
  private readonly pending: string;
  private readonly key: Buffer;
  constructor(private readonly directory: string, private readonly name: string, private readonly parse: (value: unknown) => T) {
    this.filename = join(directory, name);
    this.anchor = join(directory, 'owner', name + '.anchor');
    this.lock = join(directory, 'owner', name + '.lock');
    this.pending = this.anchor + '.pending';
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
  private intentMatches(intent: string, generation: number, from: string, to: string): boolean {
    // Only an intent sealed with the store key authorizes recovery. No released version wrote unsigned intents,
    // so an unsigned one is never accepted and the store fails closed.
    const expected = sealed(this.key, this.name + ':intent', generation, [from, to]);
    return intent === JSON.stringify(expected);
  }
  private checked(assertOwner: () => void): Snapshot<T> {
    if (!timingSafeEqual(this.key, stateKey(this.directory))) throw new Error('State key changed');
    const state = this.snapshot(this.filename);
    const anchor = this.snapshot(this.anchor);
    if (state.generation !== anchor.generation || state.mac !== anchor.mac) {
      // Only a protected, outstanding write intent can explain a mismatch.
      // An older authenticated primary alone is not evidence of an interrupted write.
      let intent: string;
      try { intent = readFileSync(this.pending, 'utf8'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        throw new Error('State generation mismatch');
      }
      if (anchor.generation !== state.generation + 1 ||
          !this.intentMatches(intent, anchor.generation, state.mac, anchor.mac)) throw new Error('State generation mismatch');
      atomicWrite(this.filename, readFileSync(this.anchor, 'utf8'), assertOwner);
      assertOwner();
      rmSync(this.pending, { force: true });
      return anchor;
    }
    // A crash before advancing the anchor or after publishing the primary leaves
    // matching snapshots. The outstanding intent is no longer needed.
    assertOwner();
    rmSync(this.pending, { force: true });
    return state;
  }
  read(): T { return withLock(this.lock, assertOwner => this.checked(assertOwner).value); }
  update(transform: (value: T) => T): T {
    return withLock(this.lock, assertOwner => {
      const current = this.checked(assertOwner);
      const next = this.parse(transform(current.value));
      if (JSON.stringify(next) === JSON.stringify(current.value)) return current.value;
      const generation = current.generation + 1;
      if (!Number.isSafeInteger(generation)) throw new Error('State generation exhausted');
      const state = sealed(this.key, this.name, generation, next);
      const contents = JSON.stringify(state) + '\n';
      // Record the exact transition in the protected directory before advancing
      // the anchor. Recovery can then finish the same write under the store lock.
      atomicWrite(this.pending, JSON.stringify(sealed(this.key, this.name + ':intent', generation, [current.mac, state.mac])), assertOwner);
      atomicWrite(this.anchor, contents, assertOwner);
      atomicWrite(this.filename, contents, assertOwner);
      assertOwner();
      rmSync(this.pending, { force: true });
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
/**
 * Every verification observes the clock. Persisting each observation costs several fsync'd writes under the
 * cross-process store lock, which under load starves other verifiers into the lock timeout. Advances smaller than
 * this are therefore kept in memory only. Another process may see a stored high-water mark that lags by less than
 * this, well inside the rollback tolerance; this process always uses its own exact high-water mark.
 */
const clockPersistGranularityMs = 1000;
export class JsonClockStore implements ClockStore {
  private readonly state: JsonState<number>;
  private latest = 0;
  constructor(directory: string) { this.state = new JsonState(directory, 'clock.json', validateTime); }
  observe(now: number, toleranceMs: number) {
    let effective: number | undefined;
    this.state.update(previous => {
      effective = effectiveTime(Math.max(previous, this.latest), now, toleranceMs);
      return effective !== undefined && effective - previous >= clockPersistGranularityMs ? effective : previous;
    });
    if (effective !== undefined) this.latest = effective;
    return effective;
  }
}
