import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { scopeKey } from '@nmm/host';
import { createMemoryRuntime, startServer } from '../dist/index.js';
import { reportA, reportInput, task, owner, condition, outcomeRef } from '../../cli/dist/fixture.js';
import { setupDataDir, cleanupDir, assertWrappedOnly } from './helpers.mjs';

const correction = value => JSON.parse(readFileSync(new URL(`../../../fixtures/company-a-april-correction-${value}.json`, import.meta.url), 'utf8'));
const scope = reportA.scope;
const evidence = ref => ({ evidenceRef: { ...ref, locator: '$.value' } });
const consumer = JSON.stringify(['decision-review', 't7-reader']);
const workerMode = process.env.NMM_TEST_T7_WORKER;

async function context(f) {
  const { AssignmentVerifier, JsonIssuerRegistry, JsonRevocationStore, JsonClockStore } = await import('@nmm/auth');
  return new AssignmentVerifier(new JsonIssuerRegistry(f.dir), new JsonRevocationStore(f.dir),
    new JsonClockStore(f.dir)).verifyOwnScope(f.tokenA, 'read');
}

async function worker() {
  const running = await startServer({ dataDir: process.env.NMM_TEST_T7_DIR, httpPort: 0, enableMcp: false });
  const storage = running.runtime.host.storage;
  if (workerMode === 'race') {
    const correct = storage.correct.bind(storage);
    storage.correct = async (...args) => {
      storage.correct = correct;
      const release = once(process, 'message');
      process.send({ type: 'racing' });
      assert.deepEqual((await release)[0], { type: 'release' });
      return correct(...args);
    };
  }
  if (workerMode === 'crash') {
    // Storage calls this only after the source/claims/outbox/receipt transaction commits.
    // Kill before notification, review reconciliation or the HTTP response.
    storage.notifyOutbox = () => {
      writeFileSync(join(process.env.NMM_TEST_T7_DIR, 't7-committed'), 'committed');
      process.kill(process.pid, 'SIGKILL');
    };
  }
  if (workerMode === 'work-crash') {
    const recordWork = storage.recordWork.bind(storage);
    storage.recordWork = async (...args) => {
      const entry = await recordWork(...args);
      writeFileSync(join(process.env.NMM_TEST_T7_DIR, 't7-work-committed'), entry.id);
      process.kill(process.pid, 'SIGKILL');
    };
  }
  process.on('message', async message => {
    if (message.type === 'close') {
      await running.close();
      process.disconnect();
    }
  });
  process.send({ type: 'ready', url: running.http.baseUrl });
}

async function child(f, mode) {
  const proc = fork(fileURLToPath(import.meta.url), [], {
    execArgv: ['--expose-gc', '--experimental-wasm-modules'],
    env: { ...process.env, NMM_TEST_T7_WORKER: mode, NMM_TEST_T7_DIR: f.dir },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(proc, 'exit');
  const ready = await Promise.race([once(proc, 'message').then(([message]) => message),
    exited.then(() => { throw new Error('Child exited before ready'); })]);
  assert.equal(ready.type, 'ready');
  return { proc, exited, url: ready.url, async close() {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    if (proc.connected) proc.send({ type: 'close' });
    await exited;
  } };
}

async function request(server, f, op, input, status = 200) {
  const response = await fetch(`${server.url}/v1/${op}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.tokenA}` },
    body: JSON.stringify(input), signal: AbortSignal.timeout(30000) });
  const body = await response.json();
  if (status !== null) assert.equal(response.status, status);
  return status === null ? { status: response.status, body } : body;
}

async function withRuntime(f, fn) {
  const runtime = await createMemoryRuntime({ dataDir: f.dir });
  try { return await fn(runtime); } finally { await runtime.close(); }
}

function setup(t) {
  const f = setupDataDir();
  t.after(() => cleanupDir(f.dir));
  return f;
}

if (workerMode) {
  await worker();
} else {
  test('T7 two server processes race corrections, reread and retry', { timeout: 90000 }, async t => {
    const f = setup(t);
    const first = await withRuntime(f, ({ service }) => service.capture(f.tokenA, reportInput(reportA, 'seed')));
    const servers = [];
    try {
      servers.push(await child(f, 'race'));
      servers.push(await child(f, 'race'));
      assert.notEqual(servers[0].proc.pid, servers[1].proc.pid);
      const values = [11, 9];
      const inputs = values.map(value => reportInput(correction(value), `race-${value}`, first.ref));
      const barriers = servers.map(server => once(server.proc, 'message'));
      const pending = servers.map((server, i) => request(server, f, 'correct', inputs[i], null));
      // Both independent processes reach the storage write before either can proceed.
      for (const [message] of await Promise.all(barriers)) assert.equal(message.type, 'racing');
      for (const server of servers) server.proc.send({ type: 'release' });
      const results = await Promise.all(pending);
      assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
      const loser = results.findIndex(result => result.status === 409);
      assert.equal(results[loser].body.error.code, 'CONFLICT');
      const winner = results[1 - loser].body.ref;
      assert.equal(winner.revision, 2);
      outcomeRef(await request(servers[loser], f, 'recall', { task }), values[1 - loser], winner);
      const retried = await request(servers[loser], f, 'correct', { ...inputs[loser], previous: winner });
      assert.deepEqual(retried.ref, { id: first.ref.id, revision: 3 });
      outcomeRef(await request(servers[loser], f, 'recall', { task }), values[loser], retried.ref);
      for (const [ref, value] of [[first.ref, 12], [winner, values[1 - loser]], [retried.ref, values[loser]]]) {
        assertWrappedOnly((await request(servers[loser], f, 'cite', evidence(ref))).text, `"value":${value}`);
      }
    } finally { await Promise.all(servers.map(server => server.close())); }
    await withRuntime(f, async ({ host }) => {
      const events = await host.storage.readOutbox(await context(f), 't7-race-observer');
      assert.deepEqual(events.map(event => event.recordRef.revision), [1, 2, 3]);
    });
  });

  test('T7 killed after commit preserves correction and delivers durable outbox once', { timeout: 90000 }, async t => {
    const f = setup(t);
    const first = await withRuntime(f, async ({ service }) => {
      const saved = await service.capture(f.tokenA, reportInput(reportA, 'seed'));
      const premise = outcomeRef(await service.recall(f.tokenA, { task }), 12, saved.ref);
      await service.recordDecision(f.tokenA, { owner, action: 'repeat campaign', alternatives: ['pause campaign'], evidenceRefs: [premise], condition });
      await service.recordWork(f.tokenA, { done: ['Reviewed April results'], open: [], nextSessionNotes: [], referencedRecords: [saved.ref] });
      return saved;
    });
    const input = reportInput(correction(9), 'crash-correction', first.ref);
    const server = await child(f, 'crash');
    try {
      await assert.rejects(request(server, f, 'correct', input), TypeError);
      const [code, signal] = await server.exited;
      assert.ok(signal === 'SIGKILL' || code === 1);
      assert.equal(readFileSync(join(f.dir, 't7-committed'), 'utf8'), 'committed');
    } finally { await server.close(); }
    const ref = { id: first.ref.id, revision: 2 };
    const seen = [];
    async function subscribe(host, ctx) {
      host.dispatcher.subscribe('decision-review', scope, { id: 't7-reader',
        eventVersions: { 'source.captured': [1], 'source.corrected': [1] }, async handle(event) {
          // Persistent effect and exclusive creation expose unexpected duplicate delivery.
          writeFileSync(join(f.dir, `t7-delivery-${event.id}`), String(event.recordRef.revision), { flag: 'wx' });
          seen.push(event.id);
        } });
      await host.dispatcher.trigger(scope);
      assert.deepEqual(await host.storage.readOutbox(ctx, consumer), []);
    }
    await withRuntime(f, async ({ host, service }) => {
      const ctx = await context(f);
      outcomeRef(await service.recall(f.tokenA, { task }), 9, ref);
      assertWrappedOnly((await service.cite(f.tokenA, evidence(first.ref))).text, '"value":12');
      const events = await host.storage.readOutbox(ctx, 't7-crash-observer');
      assert.deepEqual(events.filter(event => event.type.startsWith('source.')).map(event => event.recordRef), [first.ref, ref]);
      await subscribe(host, ctx);
      assert.equal(seen.length, 2);
      // NMM-14 covers automatic review recovery in m2-reconcile.test.mjs ("reconcile after restart"). Until that lands,
      // replaying the committed receipt is the existing recovery path for reviews.
      for (let i = 0; i < 2; i++) assert.deepEqual((await service.correct(f.tokenA, input)).ref, ref);
      const reviews = await service.listReviews(f.tokenA, {});
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].entries.length, 1);
      assert.equal((await host.storage.listWorkLog(ctx)).length, 1);
    });
    await withRuntime(f, async ({ host, service }) => {
      await service.recall(f.tokenA, { task });
      await subscribe(host, await context(f));
      assert.equal(seen.length, 2);
      assert.equal(readdirSync(f.dir).filter(name => name.startsWith('t7-delivery-')).length, 2);
      assert.equal((await service.listReviews(f.tokenA, {})).length, 1);
    });
  });

  test('T7 killed after work-log commit preserves entry and replay is idempotent', { timeout: 90000 }, async t => {
    const f = setup(t);
    const input = { requestKey: 'work-crash-replay', done: ['Reviewed April results'],
      open: [], nextSessionNotes: [], referencedRecords: [] };
    const server = await child(f, 'work-crash');
    try {
      await assert.rejects(request(server, f, 'record-work', input), TypeError);
      const [code, signal] = await server.exited;
      assert.ok(signal === 'SIGKILL' || code === 1);
    } finally { await server.close(); }
    const committedId = readFileSync(join(f.dir, 't7-work-committed'), 'utf8');
    await withRuntime(f, async ({ host, service }) => {
      const ctx = await context(f);
      const before = await host.storage.listWorkLog(ctx);
      assert.equal(before.length, 1);
      assert.equal(before[0].id, committedId);
      for (let i = 0; i < 2; i++) {
        assert.equal((await service.recordWork(f.tokenA, input)).id, committedId);
      }
      await assert.rejects(service.recordWork(f.tokenA, { ...input, done: ['Different work'] }), { code: 'CONFLICT' });
      assert.deepEqual(await host.storage.listWorkLog(ctx), before);
    });
    await withRuntime(f, async ({ host, service }) => {
      assert.equal((await service.recordWork(f.tokenA, input)).id, committedId);
      assert.equal((await host.storage.listWorkLog(await context(f))).length, 1);
    });
  });

  test('T7 throwing required scanner leaves every database table unchanged', async t => {
    const f = setup(t);
    const input = reportInput(reportA, 'seed');
    const first = await withRuntime(f, async ({ host, service }) => {
      const saved = await service.capture(f.tokenA, input);
      // Inspect all persisted columns, including receipt, revision and checkpoint state.
      // Audit is stored in a separate encrypted database.
      const snapshot = async () => {
        const databases = {};
        for (const name of [scope.companyId, 'audit']) {
          const db = await host.storage.open(name);
          databases[name] = await db.run(async () => {
            const tables = await db.sql("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
            const contents = {};
            for (const { name: table } of tables) {
              const quoted = '"' + table.replaceAll('"', '""') + '"';
              contents[table] = (await db.sql(`SELECT * FROM ${quoted}`)).map(row => JSON.stringify(row)).sort();
            }
            return contents;
          });
        }
        return databases;
      };
      const before = await snapshot();
      const registration = host.registry.scopes.get(scopeKey(scope)).get('capture-secret-scanner');
      const original = registration.providers.secretScanner;
      let scans = 0;
      registration.providers.secretScanner = { ...original, async scan(...args) {
        scans++;
        // Allow metadata scanning, then fail during source scanning.
        if (scans % 2 === 0) throw new Error('Test scanner unavailable');
        return original.scan(...args);
      } };
      await assert.rejects(service.capture(f.tokenA, reportInput(reportA, 'failed-capture')), { code: 'PROVIDER_UNAVAILABLE' });
      assert.equal(scans, 2);
      assert.deepEqual(await snapshot(), before);
      await assert.rejects(service.correct(f.tokenA, reportInput(correction(11), 'failed-correction', saved.ref)), { code: 'PROVIDER_UNAVAILABLE' });
      assert.equal(scans, 4);
      assert.deepEqual(await snapshot(), before);
      return saved;
    });
    await withRuntime(f, async ({ service }) => {
      assert.equal((await service.correct(f.tokenA, reportInput(correction(11), 'failed-correction', first.ref))).ref.revision, 2);
      assert.equal((await service.capture(f.tokenA, reportInput(reportA, 'failed-capture'))).ref.revision, 1);
    });
  });

  test('T7 failing optional retriever preserves keyword recall', async t => {
    const f = setup(t);
    await withRuntime(f, async ({ host, service }) => {
      const saved = await service.capture(f.tokenA, reportInput(reportA, 'seed'));
      const baseline = await service.recall(f.tokenA, { task });
      outcomeRef(baseline, 12, saved.ref);
      let calls = 0;
      const id = 't7-optional-retriever';
      const packageName = '@nmm/t7-optional-retriever';
      // Test-only trusted loader entry, with no new production provider or configuration.
      host.registry.trusted.set(id, { packageName });
      host.registry.register(scope, { id, version: '0.1.0', hostApi: '^0.2.0', roles: ['retrieval'],
        required: { retrieval: false }, dependencies: {}, capabilities: [], eventVersions: {},
        stateSchemaVersion: 1, firstParty: true }, { retrieval: { async retrieve() {
          calls++;
          throw new Error('Test retriever unavailable');
        } } }, packageName);
      assert.deepEqual(await service.recall(f.tokenA, { task }), baseline);
      assert.deepEqual(await service.recall(f.tokenA, { task }), baseline);
      assert.equal(calls, 1);
    });
  });
}
