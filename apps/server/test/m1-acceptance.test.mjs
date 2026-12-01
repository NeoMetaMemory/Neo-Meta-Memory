import assert from 'node:assert/strict';
import { randomUUID, createDecipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateIssuerKey, issueAssignment, JsonRevocationStore, narrow } from '@nmm/auth';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { countTokens, createMcpServer, createMemoryRuntime, startServer } from '../dist/index.js';
import { reportA, reportB, reportInput, task, owner, condition, outcomeRef, isolation, runM1Scenario, formatTrace } from '../../cli/dist/fixture.js';
import { cleanupDir, runCli, assertWrappedOnly } from './helpers.mjs';

const correction = value => JSON.parse(readFileSync(new URL(`../../../fixtures/company-a-april-correction-${value}.json`, import.meta.url), 'utf8'));
const read = ['read'];
const full = ['read', 'capture', 'correct', 'decide', 'review', 'record_work'];
const evidence = ref => ({ evidenceRef: { ...ref, locator: '$.value' } });
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-m1-test-'));
  t.after(() => cleanupDir(dir));
  runCli(dir, ['issuer', 'init']);
  const companies = [reportA.scope.companyId, reportB.scope.companyId];
  runCli(dir, ['issuer', 'register', '--company', companies.join(',')]);
  writeFileSync(join(dir, 'companies.json'), JSON.stringify(Object.fromEntries(companies.map(id => [id, {
    sourceKinds: ['campaign-system'], ingestionRoles: ['ingestion'],
  }]))));
  const keys = JSON.parse(readFileSync(join(dir, 'owner', 'issuer.json'), 'utf8'));
  const tokens = [];
  function mint(scope, subject, operations, overrides = {}, signingKey = keys) {
    const assignment = { id: randomUUID(), issuerId: keys.id, subject, companyId: scope.companyId,
      teamId: scope.teamId, projectId: scope.projectId, role: 'ingestion', operations,
      tokenBudget: 2000, expiresAt: new Date(Date.now() + 3600000).toISOString(), ...overrides };
    const token = issueAssignment(assignment, signingKey);
    tokens.push(token);
    return { token, assignment };
  }
  return { dir, keys, tokens, mint, issue: (...args) => mint(...args).token };
}
async function withRuntime(t, fn) {
  const f = setup(t);
  const runtime = await createMemoryRuntime({ dataDir: f.dir });
  try { await fn(runtime.service, f); }
  finally { await runtime.close(); }
}
async function seed(service, f) {
  const token = f.issue(reportA.scope, owner, full);
  const first = await service.capture(token, reportInput(reportA, 'seed'));
  const premise = outcomeRef(await service.recall(token, { task }), 12, first.ref);
  const decision = await service.recordDecision(token, { owner, action: 'repeat campaign', alternatives: ['pause campaign'], evidenceRefs: [premise], condition });
  assert.equal(decision.status, 'approved');
  await service.recordWork(token, { done: ['Reviewed April results'], open: ['Confirm campaign cost?'], nextSessionNotes: ['Wait for owner'], referencedRecords: [first.ref] });
  return { token, first, decision };
}
async function current(service, token, ref, value) {
  const recall = await service.recall(token, { task });
  const claim = outcomeRef(recall, value, ref);
  const citation = await service.cite(token, evidence(ref));
  assert.equal(citation.id, ref.id);
  assert.equal(citation.revision, ref.revision);
  assertWrappedOnly(citation.text, `"value":${value}`);
  return claim;
}

test('T1 foreign existence, timing and permitted recall budget', async t => withRuntime(t, async (service, f) => {
  const a = f.issue(reportA.scope, 'client-a', full);
  const b = f.issue(reportB.scope, 'client-b', ['read', 'capture'], { tokenBudget: 700 });
  const local = await service.capture(b, reportInput(reportB, 'b'));
  const before = await service.recall(b, { task: 'b' });
  const foreign = await service.capture(a, reportInput(reportA, 'a'));
  const foreignClaim = outcomeRef(await service.recall(a, { task }), 12, foreign.ref);
  const probes = await isolation(service, b, foreign.ref);
  const missing = await service.recall(b, { task: randomUUID() });
  assert.deepEqual(await service.recall(b, { task: foreignClaim.id }), missing);
  assert.deepEqual(probes.id, missing);
  assert.deepEqual(probes.keyword, missing);
  assert.deepEqual(await service.recall(b, { task: 'b' }), before);
  assert.ok(missing.cards.length > 0);
  assert.ok([...missing.cards.flatMap(card => card.evidenceRefs), ...missing.omittedRefs].every(ref => ref.id === local.ref.id));
  assert.ok(missing.tokensUsed <= 700);
  assert.ok(countTokens(missing.text) <= 700);
  await current(service, b, local.ref, 21);
  const absent = { id: randomUUID(), revision: 1 };
  const timings = [[], []];
  // Alternating paired probes, warmup discarded. Broad tolerance avoids Windows scheduling jitter.
  for (let i = -4; i < 24; i++) {
    for (const index of i % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now();
      await assert.rejects(service.cite(b, evidence(index ? absent : foreign.ref)), { code: 'NOT_FOUND', message: 'Not found' });
      if (i >= 0) timings[index].push(performance.now() - start);
    }
  }
  const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const [foreignMs, missingMs] = timings.map(median);
  assert.ok(Math.abs(foreignMs - missingMs) <= Math.max(10, Math.min(foreignMs, missingMs) * 0.75), 'foreign and missing median timing diverged');
}));

test('T2 fresh worker sees 11 with history and owner handoff', async t => withRuntime(t, async (service, f) => {
  const { token, first, decision } = await seed(service, f);
  const eleven = await service.correct(token, reportInput(correction(11), 'eleven', first.ref));
  const fresh = f.issue(reportA.scope, 'fresh-11', read);
  // Keyword/wiki recall recomputes from queryClaims/listSources on read; there is no cached page to hold stale.
  await current(service, fresh, eleven.ref, 11);
  const history = await service.cite(fresh, evidence(first.ref));
  assert.equal(history.id, first.ref.id);
  assert.equal(history.revision, 1);
  assertWrappedOnly(history.text, '"value":12');
  assert.deepEqual(await service.listReviews(token, {}), []);
  const handoff = await service.handoff(fresh, {});
  const recorded = handoff.decisions.find(item => item.id === decision.id);
  assert.equal(recorded.owner, owner);
  assert.equal(recorded.status, 'approved');
  assert.ok(recorded.action.includes('repeat campaign'));
  assert.ok(recorded.alternatives.some(item => item.includes('pause campaign')));
  assert.ok(handoff.openQuestions.some(item => item.includes('Confirm campaign cost?')));
}));

test('T3 replayed correction to 9 opens one owner review without campaign action', async t => withRuntime(t, async (service, f) => {
  const { token, first, decision } = await seed(service, f);
  const eleven = await service.correct(token, reportInput(correction(11), 'eleven', first.ref));
  const input = reportInput(correction(9), 'nine', eleven.ref);
  const nine = await service.correct(token, input);
  for (let i = 0; i < 2; i++) assert.deepEqual(await service.correct(token, input), nine);
  const fresh = f.issue(reportA.scope, 'fresh-9', read);
  const claim = await current(service, fresh, nine.ref, 9);
  const reviews = await service.listReviews(token, {});
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].owner, owner);
  assert.equal(reviews[0].state, 'open');
  assert.equal(reviews[0].decisionId, decision.id);
  assert.equal(reviews[0].entries.length, 1);
  assert.deepEqual(reviews[0].entries[0].triggeringRevision, claim);
  const handoff = await service.handoff(fresh, {});
  assert.equal(handoff.decisions.length, 1);
  assert.equal(handoff.decisions[0].id, decision.id);
  assert.equal(handoff.decisions[0].revision, decision.revision);
  assert.equal(handoff.decisions[0].status, 'approved');
  assert.ok(handoff.decisions[0].action.includes('repeat campaign'));
  const interpretation = await service.recall(fresh, { task: 'landing page change' });
  assert.ok(interpretation.text.includes('"trustStatus":"proposed"'));
  assert.ok(interpretation.text.includes('interpretation'));
}));

test('T9 uniform rejection across MCP and HTTP and valid narrowed grant', async t => {
  const f = setup(t);
  const running = await startServer({ dataDir: f.dir, httpPort: 0, enableHttp: true, enableMcp: false });
  let active;
  const mcp = createMcpServer(running.runtime.service, () => active);
  const client = new Client({ name: 'm1-acceptance', version: '1.0.0' }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([mcp.connect(st), client.connect(ct)]);
    const scope = reportA.scope;
    const a = f.mint(scope, 'owner', full);
    const captured = await running.runtime.service.capture(a.token, reportInput(reportA, 'a'));
    const body = evidence(captured.ref);
    async function both(token, op, input) {
      active = token;
      const mc = await client.callTool({ name: `memory_${op}`, arguments: input });
      const res = await fetch(`${running.http.baseUrl}/v1/${op.replaceAll('_', '-')}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(input),
      });
      return { mc, status: res.status, http: await res.text() };
    }
    async function allowed(token, op, input) {
      const out = await both(token, op, input);
      assert.equal(out.status, 200);
      assert.notEqual(out.mc.isError, true);
    }
    const denied = await both(a.token, 'cite', evidence({ id: randomUUID(), revision: 1 }));
    assert.equal(denied.status, 404);
    assert.equal(denied.mc.isError, true);
    assert.equal(denied.mc.content[0].text, '{"code":"NOT_FOUND","message":"Not found"}');
    assert.equal(denied.http, '{"error":{"code":"NOT_FOUND","message":"Not found"}}');
    // The two transports have distinct framing; each public denial is byte-identical within its transport.
    async function reject(token, op, input) {
      const out = await both(token, op, input);
      assert.deepEqual(out, denied);
      assert.equal(out.mc.content[0].text, JSON.stringify(JSON.parse(out.http).error));
    }
    const expired = f.issue(scope, 'expired', read, { expiresAt: new Date(Date.now() - 60000).toISOString() });
    await reject(expired, 'cite', body);
    const revoked = f.mint(scope, 'revoked', read);
    await allowed(revoked.token, 'cite', body);
    new JsonRevocationStore(f.dir).revoke(revoked.assignment.id);
    await reject(revoked.token, 'cite', body);
    const unknown = f.issue(scope, 'unknown', read, { issuerId: randomUUID() }, generateIssuerKey());
    await reject(unknown, 'cite', body);
    const broader = f.issue(scope, 'broader', full, { readScopes: [{ level: 'company', companyId: scope.companyId }] });
    const child = narrow(broader, { project: scope.projectId, operations: read, tokenBudget: 700 });
    await allowed(child, 'cite', body);
    await reject(child, 'recall', { task, scope: { level: 'company', companyId: scope.companyId } });
    const readOnly = f.issue(scope, 'read-only', read);
    await reject(readOnly, 'capture', reportInput(reportA, 'denied-write'));

    // confirmClaim is HTTP-only (never exposed in MCP) and shares the identical NOT_FOUND denial matrix.
    const { tools } = await client.listTools();
    assert.equal(tools.some(tool => tool.name.includes('confirm')), false);
    const httpConfirm = async (token, payload) => {
      const headers = { 'Content-Type': 'application/json' };
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${running.http.baseUrl}/v1/confirm-claim`, {
        method: 'POST', headers, body: JSON.stringify(payload),
      });
      return { status: res.status, text: await res.text() };
    };
    const missingClaim = await httpConfirm(a.token, { claimId: randomUUID(), verdict: 'confirm' });
    assert.equal(missingClaim.status, 404);
    assert.equal(missingClaim.text, denied.http);
    for (const badToken of [undefined, 'nmm1.bad', expired, revoked.token, unknown, child, readOnly]) {
      for (const payload of [
        { claimId: randomUUID(), verdict: 'confirm' },
        { claimId: 'not-a-uuid', verdict: 'bogus', scope },
      ]) {
        assert.deepEqual(await httpConfirm(badToken, payload), missingClaim);
      }
    }
    // An agent holding `review` is not a person: a malformed body gets the very answer a valid one does.
    assert.deepEqual(await httpConfirm(a.token, { claimId: 'not-a-uuid', verdict: 'bogus' }), missingClaim);
    assert.deepEqual(await httpConfirm(a.token, { claimId: 'not-a-uuid', verdict: 'bogus', scope }), missingClaim);
    const person = f.issue(scope, 'maria', ['read', 'review'], { role: 'human' });
    const invalidConfirm = await httpConfirm(person, { claimId: 'not-a-uuid', verdict: 'bogus' });
    assert.equal(invalidConfirm.status, 400);
    assert.equal(JSON.parse(invalidConfirm.text).error.code, 'INVALID');
  } finally {
    await client.close();
    await mcp.close();
    await running.close();
  }
});

test('M1 fixture trace and logs contain no issued tokens or encryption keys', async t => withRuntime(t, async (service, f) => {
  const logs = [];
  const saved = Object.fromEntries(['log', 'info', 'warn', 'error', 'debug'].map(name => [name, console[name]]));
  let trace;
  try {
    for (const name of Object.keys(saved)) console[name] = (...args) => logs.push(args.map(String).join(' '));
    trace = await runM1Scenario(service, f.issue);
  } finally { Object.assign(console, saved); }
  const output = Buffer.from([formatTrace(trace), JSON.stringify(trace), ...logs].join('\n'));
  assert.equal(f.tokens.length, 4);
  for (const token of f.tokens) assert.equal(output.includes(token), false, 'assignment token leaked');
  const root = readFileSync(join(f.dir, 'root.key'));
  const secrets = [root, readFileSync(join(f.dir, 'owner', 'state.key')), Buffer.from(f.keys.privateKey, 'hex'), Buffer.from(f.keys.publicKey, 'hex')];
  for (const company of [reportA.scope.companyId, reportB.scope.companyId]) {
    const wrapped = readFileSync(join(f.dir, company + '.key'));
    const decipher = createDecipheriv('aes-256-gcm', root, wrapped.subarray(0, 12));
    decipher.setAAD(Buffer.from('nmm-key-v1:' + company));
    decipher.setAuthTag(wrapped.subarray(12, 28));
    secrets.push(wrapped, Buffer.concat([decipher.update(wrapped.subarray(28)), decipher.final()]));
  }
  for (const secret of secrets) {
    assert.ok(secret.length >= 32);
    for (const encoding of [secret, secret.toString('hex'), secret.toString('hex').toUpperCase(), secret.toString('base64'), secret.toString('base64url')]) {
      assert.equal(output.includes(encoding), false, 'key material leaked');
    }
  }
}));
