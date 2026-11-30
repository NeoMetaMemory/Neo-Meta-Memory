import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { LibsqlStorage } from '../dist/index.js';
import { DurableEventDispatcher, ProviderRegistry } from '../../host/dist/index.js';

const identity = JSON.stringify(['test-subscriber', 'reader']);
const versions = { 'source.captured': [1] };
const leaseMs = 100_000;

function context() {
  const companyId = randomUUID(), teamId = randomUUID(), projectId = randomUUID();
  return { scope: { level: 'project', companyId, teamId, projectId },
    assignment: { id: randomUUID(), issuerId: randomUUID(), subject: 'fixture', role: 'person',
      companyId, teamId, projectId, operations: ['read', 'capture'], tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z' } };
}

async function capture(storage, ctx) {
  const payload = { value: 1 };
  const source = { id: randomUUID(), revision: 1, scope: ctx.scope, payload,
    hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex'), sourceKind: 'report',
    recordedAt: '2026-11-30T00:00:00Z', author: { kind: 'person', subject: ctx.assignment.subject, assignmentId: ctx.assignment.id } };
  const event = { id: randomUUID(), scope: ctx.scope, type: 'source.captured', version: 1,
    recordRef: { id: source.id, revision: 1 } };
  await storage.capture(ctx, source, event, randomUUID(), []);
  return event;
}

// Each child uses the real host dispatcher and the encrypted company database.
// An exclusive file creation is the test subscriber's durable idempotent effect.
function worker() {
  let storage, dispatcher, releaseHold;
  process.on('message', async message => {
    try {
      if (message.type === 'init') {
        const { directory, scope, effects, now, hold } = message;
        storage = new LibsqlStorage(directory);
        const registry = new ProviderRegistry({ 'test-subscriber': '@nmm/test-subscriber' });
        registry.register(scope, {
          id: 'test-subscriber', version: '0.1.0', hostApi: '^0.2.0', roles: ['notification'],
          required: { notification: false }, dependencies: {}, capabilities: [], eventVersions: versions,
          stateSchemaVersion: 1, firstParty: true,
        }, { notification: { notifyReview: async () => {} } }, '@nmm/test-subscriber');
        dispatcher = new DurableEventDispatcher(registry, (id, selected) => storage.createConsumer(id, selected),
          { clock: () => now, leaseMs, pollMs: 60_000 });
        let held = false;
        dispatcher.subscribe('test-subscriber', scope, { id: 'reader', eventVersions: versions, async handle(event) {
          let created = true;
          try { writeFileSync(join(effects, event.id), event.id, { flag: 'wx', flush: true }); }
          catch (error) { if (error.code !== 'EEXIST') throw error; created = false; }
          if (hold && !held) {
            held = true;
            const gate = new Promise(resolve => { releaseHold = resolve; });
            process.send({ type: 'handled', id: event.id, created, held: true });
            await gate;
          } else process.send({ type: 'handled', id: event.id, created, held: false });
        } });
        process.send({ type: 'ready' });
      } else if (message.type === 'drain') {
        await dispatcher.start();
        process.send({ type: 'drained' });
      } else if (message.type === 'release') {
        releaseHold?.();
      } else if (message.type === 'close') {
        await dispatcher.close();
        await storage.close();
        process.disconnect();
      }
    } catch (error) {
      process.send({ type: 'error', message: String(error?.message ?? error) });
      process.exitCode = 1;
      process.disconnect();
    }
  });
}

function launch(children, options) {
  const child = fork(fileURLToPath(import.meta.url), ['--worker'], {
    execArgv: ['--expose-gc', '--experimental-wasm-modules'],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true,
  });
  children.push(child);
  const messages = [];
  let wake;
  let failure;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.on('message', message => {
    messages.push(message);
    if (message.type === 'error') failure = new Error(message.message);
    wake?.();
  });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => {
    failure ??= new Error('Worker exited (' + code + ', ' + signal + '): ' + stderr);
    wake?.();
    resolve({ code, signal });
  }));
  child.on('error', error => { failure = error; wake?.(); });
  child.send({ type: 'init', ...options });
  async function next(type) {
    const deadline = AbortSignal.timeout(20_000);
    while (true) {
      if (failure) throw failure;
      const index = messages.findIndex(message => message.type === type);
      if (index >= 0) return messages.splice(index, 1)[0];
      await new Promise((resolve, reject) => {
        const abort = () => { wake = undefined; reject(new Error('Timed out waiting for ' + type + ': ' + stderr)); };
        wake = () => { deadline.removeEventListener('abort', abort); wake = undefined; resolve(); };
        deadline.addEventListener('abort', abort, { once: true });
        if (deadline.aborted) abort();
      });
    }
  }
  return { child, messages, next, exited, send: type => child.send({ type }) };
}

async function fixture(run) {
  const directory = mkdtempSync(join(tmpdir(), 'nmm-multiprocess-outbox-'));
  const effects = join(directory, 'effects');
  mkdirSync(effects);
  const storage = new LibsqlStorage(directory);
  const ctx = context();
  const children = [];
  try {
    await storage.initializeCompany(ctx.scope.companyId);
    await run({ storage, ctx, effects, start: (now, hold = false) => launch(children, { directory, scope: ctx.scope, effects, now, hold }) });
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }));
    await storage.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

if (process.argv[2] === '--worker') worker();
else {
  test('two dispatcher processes contend on one company outbox and commit each effect once', { timeout: 60_000 }, async () => {
    await fixture(async ({ storage, ctx, effects, start }) => {
      const events = [];
      for (let i = 0; i < 6; i++) events.push(await capture(storage, ctx));
      const a = start(100, true);
      const b = start(100);
      await Promise.all([a.next('ready'), b.next('ready')]);
      a.send('drain');
      assert.deepEqual(await a.next('handled'), { type: 'handled', id: events[0].id, created: true, held: true });
      b.send('drain');
      await b.next('drained');
      assert.equal(b.messages.filter(message => message.type === 'handled').length, 0);
      assert.equal(await storage.hasProcessed(ctx, identity, events[0].id), false);
      a.send('release');
      await a.next('drained');
      assert.deepEqual(a.messages.filter(message => message.type === 'handled').map(message => [message.id, message.created]),
        events.slice(1).map(event => [event.id, true]));
      // Both workers stay alive. The second drains a new commit on the same company.
      const last = await capture(storage, ctx);
      events.push(last);
      b.send('drain');
      assert.deepEqual(await b.next('handled'), { type: 'handled', id: last.id, created: true, held: false });
      await b.next('drained');
      a.send('drain');
      await a.next('drained');
      assert.equal(a.messages.filter(message => message.type === 'handled').length, 5);
      assert.deepEqual(readdirSync(effects).sort(), events.map(event => event.id).sort());
      assert.deepEqual(await storage.readOutbox(ctx, identity), []);
      a.send('close'); b.send('close');
      assert.deepEqual(await a.exited, { code: 0, signal: null });
      assert.deepEqual(await b.exited, { code: 0, signal: null });
    });
  });

  test('a killed claimant is reclaimed after lease expiry without duplicating its committed effect', { timeout: 60_000 }, async () => {
    await fixture(async ({ storage, ctx, effects, start }) => {
      const event = await capture(storage, ctx);
      const next = await capture(storage, ctx);
      const a = start(100, true);
      await a.next('ready');
      a.send('drain');
      assert.deepEqual(await a.next('handled'), { type: 'handled', id: event.id, created: true, held: true });
      a.child.kill('SIGKILL');
      await a.exited;
      assert.equal(await storage.hasProcessed(ctx, identity, event.id), false);
      const before = start(100 + leaseMs - 1);
      await before.next('ready');
      before.send('drain');
      await before.next('drained');
      assert.equal(before.messages.filter(message => message.type === 'handled').length, 0);
      before.send('close');
      await before.exited;
      const after = start(100 + leaseMs);
      await after.next('ready');
      after.send('drain');
      assert.deepEqual(await after.next('handled'), { type: 'handled', id: event.id, created: false, held: false });
      assert.deepEqual(await after.next('handled'), { type: 'handled', id: next.id, created: true, held: false });
      await after.next('drained');
      assert.deepEqual(await storage.readOutbox(ctx, identity), []);
      assert.deepEqual(readdirSync(effects).sort(), [event.id, next.id].sort());
      after.send('close');
      assert.deepEqual(await after.exited, { code: 0, signal: null });
    });
  });
}
