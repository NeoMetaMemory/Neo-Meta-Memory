import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Event, OperationContext, Scope, SourceRevision } from '@nmm/contracts';
import { LibsqlStorage } from '@nmm/storage-libsql';
import { KeyStore } from '../../storage-libsql/src/keys.js';
import { openV1 } from '../../storage-libsql/test/fixtures/v1.mjs';
import { createCaptureHost, DurableEventDispatcher, ProviderRegistry } from '../src/index.js';
import { canonical } from '../../storage-libsql/src/database.js';
import { assertSubscriberIdempotency } from './helpers/subscriber-conformance.js';

const versions = { 'source.captured': [1] };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const canonicalJson = canonical;
const identity = JSON.stringify(['test-subscriber', 'reader']);

it('subscriber conformance detects duplicate durable effects', async () => {
  const ctx = context();
  const event: Event = { id: randomUUID(), scope: ctx.scope, type: 'source.captured', version: 1,
    recordRef: { id: randomUUID(), revision: 1 } };
  const effects = new Set<string>();
  await assertSubscriberIdempotency({ id: 'reader', eventVersions: versions,
    async handle(entry) { effects.add(entry.id); } }, [event], async () => [...effects]);
  const duplicates: string[] = [];
  await expect(assertSubscriberIdempotency({ id: 'reader', eventVersions: versions,
    async handle(entry) { duplicates.push(entry.id); } }, [event], async () => duplicates)).rejects.toThrow();
});

function context(): OperationContext {
  const companyId = randomUUID(), teamId = randomUUID(), projectId = randomUUID();
  return { scope: { level: 'project', companyId, teamId, projectId },
    assignment: { id: randomUUID(), issuerId: randomUUID(), subject: 'fixture', role: 'person',
      companyId, teamId, projectId, operations: ['read', 'capture'], tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z' } };
}

function register(registry: ProviderRegistry, scope: Scope) {
  registry.register(scope, {
    id: 'test-subscriber', version: '0.1.0', hostApi: '^0.2.0', roles: ['notification'],
    required: { notification: false }, dependencies: {}, capabilities: [], eventVersions: versions,
    stateSchemaVersion: 1, firstParty: true,
  }, { notification: { notifyReview: async () => {} } }, '@nmm/test-subscriber');
}

async function capture(storage: LibsqlStorage, ctx: OperationContext): Promise<Event> {
  const payload = { value: 1 };
  const source: SourceRevision = { id: randomUUID(), revision: 1, scope: ctx.scope, payload,
    hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'), sourceKind: 'report',
    recordedAt: '2026-11-30T00:00:00Z', author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
  const event: Event = { id: randomUUID(), scope: ctx.scope, type: 'source.captured', version: 1,
    recordRef: { id: source.id, revision: 1 } };
  await storage.capture(ctx, source, event, randomUUID(), []);
  return event;
}

function cleanup(directory: string) {
  try { rmSync(directory, { recursive: true, force: true }); }
  catch (error) {
    if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

it('drains committed work on startup, retries in order with bounded backoff and survives subscriber failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-dispatch-'));
  const storage = new LibsqlStorage(directory);
  const ctx = context();
  const registry = new ProviderRegistry({ 'test-subscriber': '@nmm/test-subscriber' });
  register(registry, ctx.scope);
  let now = 100;
  const dispatcher = new DurableEventDispatcher(registry, (consumer, scope) => storage.createConsumer(consumer, scope),
    { clock: () => now, leaseMs: 1000, pollMs: 60_000, retryBaseMs: 10, retryMaxMs: 20 });
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const first = await capture(storage, ctx);
    const second = await capture(storage, ctx);
    const attempts: string[] = [];
    let failures = 3;
    const handle = vi.fn(async (event: Event) => {
      expect(Object.isFrozen(event.scope)).toBe(true);
      attempts.push(event.id);
      if (failures-- > 0) throw new Error('subscriber failure');
    });
    dispatcher.subscribe('test-subscriber', ctx.scope, { id: 'reader', eventVersions: versions, handle });
    await dispatcher.start();
    expect(attempts).toEqual([first.id]);
    expect(await storage.hasProcessed(ctx, identity, first.id)).toBe(false);
    now = 109;
    await dispatcher.trigger(ctx.scope);
    expect(attempts).toHaveLength(1);
    now = 110;
    await dispatcher.trigger(ctx.scope);
    now = 130;
    await dispatcher.trigger(ctx.scope);
    now = 149;
    await dispatcher.trigger(ctx.scope);
    expect(attempts).toEqual([first.id, first.id, first.id]);
    now = 150;
    await dispatcher.trigger(ctx.scope);
    expect(attempts).toEqual([first.id, first.id, first.id, first.id, second.id]);
    expect(await storage.readOutbox(ctx, identity)).toEqual([]);
    await dispatcher.trigger();
    expect(handle).toHaveBeenCalledTimes(5);
    registry.disable(ctx.scope, 'test-subscriber');
    await capture(storage, ctx);
    await dispatcher.trigger();
    expect(handle).toHaveBeenCalledTimes(5);
  } finally { await dispatcher.close(); await storage.close(); cleanup(directory); }
});

it('the composed host triggers dispatch after commits and drains earlier commits when a subscriber registers', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-dispatch-host-'));
  const ctx = context();
  const host = createCaptureHost(directory, {});
  const seen: string[] = [];
  // Register a first-party subscriber using the existing allowlisted manifest.
  const provider = 'decision-review';
  try {
    await host.storage.initializeCompany(ctx.scope.companyId);
    host.registerScope(ctx.scope);
    const manifest = host.registry.subscriptionManifest(ctx.scope, provider);
    expect(manifest?.eventVersions['source.captured']).toContain(1);
    const first = await capture(host.storage, ctx);
    host.dispatcher.subscribe(provider, ctx.scope, { id: 'test-reader', eventVersions: versions,
      async handle(event) { seen.push(event.id); } });
    await host.dispatcher.trigger(ctx.scope);
    expect(seen).toEqual([first.id]);
    const trigger = vi.spyOn(host.dispatcher, 'trigger');
    const second = await capture(host.storage, ctx);
    expect(trigger).toHaveBeenCalledWith(ctx.scope);
    await vi.waitFor(() => expect(seen).toEqual([first.id, second.id]));
    await host.dispatcher.trigger(ctx.scope);
    expect(await host.storage.readOutbox(ctx, JSON.stringify([provider, 'test-reader']))).toEqual([]);
  } finally { await host.close(); cleanup(directory); }
});

function fakeDispatcher(handle: (event: Event) => Promise<void>, hasEvent = true) {
  const ctx = context();
  const registry = new ProviderRegistry({ 'test-subscriber': '@nmm/test-subscriber' });
  register(registry, ctx.scope);
  const event: Event = { id: randomUUID(), scope: ctx.scope, type: 'source.captured', version: 1,
    recordRef: { id: randomUUID(), revision: 1 } };
  const lease = { event, token: randomUUID(), expiresAt: 1000 };
  let claimed = false;
  const consumer = {
    claimCheckpoint: vi.fn(async () => {
      if (!hasEvent || claimed) return { state: 'empty' } as const;
      claimed = true;
      return { state: 'claimed', lease } as const;
    }),
    markProcessed: vi.fn(async () => true),
    release: vi.fn(async () => true),
    renew: vi.fn(async () => true),
  };
  const dispatcher = new DurableEventDispatcher(registry, () => consumer,
    { pollMs: 100, leaseMs: 300, shutdownMs: 50 });
  dispatcher.subscribe('test-subscriber', ctx.scope, { id: 'reader', eventVersions: versions, handle });
  return { dispatcher, consumer };
}

it('keeps polling when triggers arrive at any microtask around drain completion', async () => {
  vi.useFakeTimers();
  try {
    for (let offset = 0; offset < 40; offset++) {
      const { dispatcher, consumer } = fakeDispatcher(async () => {}, false);
      try {
        const start = dispatcher.start();
        for (let i = 0; i < offset; i++) await Promise.resolve();
        await Promise.all([start, dispatcher.trigger()]);
        const before = consumer.claimCheckpoint.mock.calls.length;
        await vi.advanceTimersByTimeAsync(101);
        expect(consumer.claimCheckpoint.mock.calls.length, 'microtask offset ' + offset).toBeGreaterThan(before);
      } finally { await dispatcher.close(); }
    }
  } finally { vi.useRealTimers(); }
});

it('bounds close when a handler never settles and leaves its lease intact', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const handle = vi.fn(() => gate);
  const { dispatcher, consumer } = fakeDispatcher(handle);
  const start = dispatcher.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(handle).toHaveBeenCalledOnce();
    let closed = false;
    const closing = dispatcher.close().then(() => { closed = true; });
    await vi.advanceTimersByTimeAsync(51);
    expect(closed).toBe(true);
    expect(consumer.release).not.toHaveBeenCalled();
    finish();
    await closing;
    await start;
    expect(consumer.markProcessed).not.toHaveBeenCalled();
    expect(consumer.release).not.toHaveBeenCalled();
  } finally { finish(); await start; await dispatcher.close(); vi.useRealTimers(); }
});

it('marks a successful handler processed when it settles during graceful close', async () => {
  let finish!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const { dispatcher, consumer } = fakeDispatcher(async () => { entered(); await gate; });
  const start = dispatcher.start();
  await ready;
  const closing = dispatcher.close();
  finish();
  await Promise.all([closing, start]);
  expect(consumer.markProcessed).toHaveBeenCalledOnce();
  expect(consumer.release).not.toHaveBeenCalled();
});

it('renews a running handler beyond its initial lease and stops heartbeats after completion', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const handle = vi.fn(() => gate);
  const { dispatcher, consumer } = fakeDispatcher(handle);
  const start = dispatcher.start();
  try {
    await vi.advanceTimersByTimeAsync(401);
    expect(handle).toHaveBeenCalledOnce();
    expect(consumer.renew.mock.calls.length).toBeGreaterThanOrEqual(3);
    finish();
    await start;
    expect(consumer.markProcessed).toHaveBeenCalledOnce();
    const count = consumer.renew.mock.calls.length;
    await vi.advanceTimersByTimeAsync(400);
    expect(consumer.renew).toHaveBeenCalledTimes(count);
    expect(handle).toHaveBeenCalledOnce();
  } finally { finish(); await start; await dispatcher.close(); vi.useRealTimers(); }
});

it('keeps renewing after one transient renew error', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const { dispatcher, consumer } = fakeDispatcher(vi.fn(() => gate));
  consumer.renew.mockRejectedValueOnce(new Error('database is locked'));
  const start = dispatcher.start();
  try {
    await vi.advanceTimersByTimeAsync(401);
    expect(consumer.renew.mock.calls.length).toBeGreaterThanOrEqual(3);
  } finally { finish(); await start; await dispatcher.close(); vi.useRealTimers(); }
});

it('labels a completion-recording failure after a successful handler as a storage error', async () => {
  const { dispatcher, consumer } = fakeDispatcher(vi.fn(async () => undefined));
  consumer.markProcessed.mockRejectedValueOnce(new Error('disk I/O error'));
  try {
    await dispatcher.start();
    expect(consumer.release).toHaveBeenCalledWith(expect.anything(), expect.any(Number), expect.any(Number), 'STORAGE_ERROR');
  } finally { await dispatcher.close(); }
});

it('records every attempt of an always-failing subscriber and reports it as stuck without skipping it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-poison-'));
  const storage = new LibsqlStorage(directory);
  const ctx = context();
  const registry = new ProviderRegistry({ 'test-subscriber': '@nmm/test-subscriber' });
  register(registry, ctx.scope);
  let now = 100;
  const dispatcher = new DurableEventDispatcher(registry, (consumer, scope) => storage.createConsumer(consumer, scope),
    { clock: () => now, leaseMs: 1000, pollMs: 60_000, retryBaseMs: 10, retryMaxMs: 20, stuckAttempts: 3 });
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const poison = await capture(storage, ctx);
    const later = await capture(storage, ctx);
    const attempts: string[] = [];
    dispatcher.subscribe('test-subscriber', ctx.scope, { id: 'reader', eventVersions: versions,
      async handle(event) { attempts.push(event.id); throw new Error('contains source text and a secret'); } });
    await dispatcher.start();
    expect(await dispatcher.status()).toEqual([]);
    for (let round = 0; round < 3; round++) { now += 1000; await dispatcher.trigger(ctx.scope); }
    // Retried at the capped backoff, in order, and never skipped.
    expect(attempts).toEqual([poison.id, poison.id, poison.id, poison.id]);
    const status = await dispatcher.status();
    expect(status).toEqual([{ providerId: 'test-subscriber', subscriberId: 'reader', scope: ctx.scope,
      eventId: poison.id, attempts: 4, lastError: 'HANDLER_ERROR', state: 'waiting', retryAt: expect.any(Number) }]);
    expect(status[0]!.retryAt - now).toBeLessThanOrEqual(20);
    expect(JSON.stringify(status)).not.toMatch(/secret|source text/);
    expect(await storage.hasProcessed(ctx, identity, later.id)).toBe(false);
    // Below the configured threshold nothing is reported.
    const quiet = new DurableEventDispatcher(registry, (consumer, scope) => storage.createConsumer(consumer, scope),
      { clock: () => now, stuckAttempts: 5 });
    quiet.subscribe('test-subscriber', ctx.scope, { id: 'reader', eventVersions: versions, async handle() {} });
    expect(await quiet.status()).toEqual([]);
    await quiet.close();
  } finally { await dispatcher.close(); await storage.close(); cleanup(directory); }
});

it('reports stuck deliveries past ten attempts by default and honors the configured threshold', async () => {
  const ctx = context();
  const registry = new ProviderRegistry({ 'test-subscriber': '@nmm/test-subscriber' });
  register(registry, ctx.scope);
  const stuck = vi.fn(async () => []);
  const consumer = { claimCheckpoint: vi.fn(), renew: vi.fn(), markProcessed: vi.fn(), release: vi.fn(), stuck };
  const make = (stuckAttempts?: number) => {
    const dispatcher = new DurableEventDispatcher(registry, () => consumer as never, stuckAttempts ? { stuckAttempts } : {});
    dispatcher.subscribe('test-subscriber', ctx.scope, { id: 'reader' + String(stuckAttempts), eventVersions: versions, async handle() {} });
    return dispatcher;
  };
  await make().status();
  await make(3).status();
  expect(stuck.mock.calls).toEqual([[10], [3]]);
  expect(() => new DurableEventDispatcher(registry, () => consumer as never, { stuckAttempts: 0 })).toThrow();
});

it('replays each historical event once to a subscriber registered after a v1 to v2 migration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-replay-'));
  const ctx = context();
  const scopeKey = canonicalJson(ctx.scope);
  const keys = new KeyStore(directory);
  const key = keys.get(ctx.scope.companyId, true);
  const history: Event[] = [0, 1, 2].map(() => ({ id: randomUUID(), scope: ctx.scope, type: 'source.captured',
    version: 1, recordRef: { id: randomUUID(), revision: 1 } }));
  const old = await openV1(keys.database(ctx.scope.companyId), key);
  try {
    for (const entry of history) await old.put('outbox_events', scopeKey, entry.id, 1, entry);
    // v1 recorded a claim as completion, so this event looks handled but may never have been.
    await old.put('consumer_checkpoints', scopeKey, sha256(canonicalJson([identity, history[0]!.id])), 1,
      { consumer: identity, eventId: history[0]!.id });
  } finally { old.close(); keys.close(); key.fill(0); }
  const storage = new LibsqlStorage(directory);
  const registry = new ProviderRegistry({ 'test-subscriber': '@nmm/test-subscriber' });
  register(registry, ctx.scope);
  const dispatcher = new DurableEventDispatcher(registry, (consumer, scope) => storage.createConsumer(consumer, scope),
    { pollMs: 60_000 });
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    const calls: string[] = [];
    const effects = new Map<string, number>();
    // The effect is keyed by event.id, so a repeated delivery changes nothing.
    const subscriber = { id: 'reader', eventVersions: versions, async handle(entry: Event) {
      calls.push(entry.id);
      effects.set(entry.id, 1);
    } };
    dispatcher.subscribe('test-subscriber', ctx.scope, subscriber);
    await dispatcher.start();
    expect(calls).toEqual(history.map(entry => entry.id));
    await dispatcher.trigger(ctx.scope);
    expect(calls).toHaveLength(history.length);
    expect(await storage.readOutbox(ctx, identity)).toEqual([]);
    await assertSubscriberIdempotency(subscriber, history, async () => [...effects.entries()]);
    expect([...effects.keys()]).toEqual(history.map(entry => entry.id));
  } finally { await dispatcher.close(); await storage.close(); cleanup(directory); }
});
