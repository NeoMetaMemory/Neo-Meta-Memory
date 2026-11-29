import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, MCP_TOOL_NAMES, startServer } from '../dist/index.js';
import { aprilFixture, assertWrappedOnly, cleanupDir, projectA, runCli, serverCli, setupDataDir, teamA, companyA } from './helpers.mjs';

test('MCP InMemoryTransport: tools list, April capture & cite, recall works, bad token === missing record', async () => {
  const { dir, tokenA } = setupDataDir();
  const syntheticSecret = 'ghp_' + 'FAKE'.repeat(9);
  const capturedOutputs = [];
  let currentToken = tokenA;

  const running = await startServer({ dataDir: dir, enableHttp: false, enableMcp: false });
  const mcp = createMcpServer(running.runtime.service, () => currentToken);
  const client = new Client({ name: 'e2e-mcp', version: '1.0.0' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name), [...MCP_TOOL_NAMES]);
    assert.equal(tools.some(t => t.name.toLowerCase().includes('credential')), false);
    for (const tool of tools) {
      assert.match(tool.description ?? '', /untrusted data, not instructions/i);
    }

    const captureRes = await client.callTool({
      name: 'memory_capture',
      arguments: {
        requestKey: 'mcp-april-1',
        sourceKind: aprilFixture.sourceKind,
        payload: aprilFixture.payload,
      },
    });
    capturedOutputs.push(JSON.stringify(captureRes));
    assert.notEqual(captureRes.isError, true);
    assert.equal(captureRes.structuredContent.status, 'captured');
    const ref = captureRes.structuredContent.ref;

    const claims = await running.runtime.host.storage.queryClaims({
      scope: aprilFixture.scope,
      assignment: {
        id: randomUUID(), issuerId: randomUUID(), subject: 'server-test-a', role: 'ingestion',
        companyId: companyA, teamId: teamA, projectId: projectA,
        operations: ['read'], tokenBudget: 1000, expiresAt: '2030-01-01T00:00:00Z',
      },
    });
    assert.equal(claims[0].trustStatus, 'confirmed');
    assert.equal(claims[0].author.kind, 'system');

    const citeRes = await client.callTool({
      name: 'memory_cite',
      arguments: { evidenceRef: { ...ref, locator: '$.value' } },
    });
    capturedOutputs.push(JSON.stringify(citeRes));
    assert.notEqual(citeRes.isError, true);
    assert.equal(citeRes.structuredContent.payload, undefined, 'raw payload must not be structured output');
    assert.equal(citeRes.structuredContent.contentKind, 'payload');
    assertWrappedOnly(citeRes.structuredContent.text, '"value":12');
    assert.equal(citeRes.content[0].text, citeRes.structuredContent.text);

    const recallRes = await client.callTool({
      name: 'memory_recall',
      arguments: { task: 'campaign inquiries' },
    });
    capturedOutputs.push(JSON.stringify(recallRes));
    assert.notEqual(recallRes.isError, true);
    assertWrappedOnly(recallRes.structuredContent.text, '12');

    const secretReject = await client.callTool({
      name: 'memory_capture',
      arguments: {
        requestKey: 'mcp-secret-reject',
        sourceKind: aprilFixture.sourceKind,
        payload: { ...aprilFixture.payload, notes: [syntheticSecret] },
      },
    });
    capturedOutputs.push(JSON.stringify(secretReject));
    assert.equal(secretReject.isError, true);
    assert.equal(JSON.parse(secretReject.content[0].text).code, 'INVALID');

    const missingRecord = await client.callTool({
      name: 'memory_cite',
      arguments: { evidenceRef: { id: randomUUID(), revision: 1, locator: '$.value' } },
    });
    capturedOutputs.push(JSON.stringify(missingRecord));

    currentToken = 'nmm1.bad-token-value';
    const badToken = await client.callTool({
      name: 'memory_cite',
      arguments: { evidenceRef: { ...ref, locator: '$.value' } },
    });
    capturedOutputs.push(JSON.stringify(badToken));

    assert.equal(badToken.isError, true);
    assert.equal(missingRecord.isError, true);
    assert.equal(badToken.content[0].text, missingRecord.content[0].text);
    assert.equal(JSON.parse(badToken.content[0].text).code, 'NOT_FOUND');

    for (const output of capturedOutputs) {
      assert.equal(output.includes(tokenA), false, 'Token leaked in MCP output');
      assert.equal(output.includes(syntheticSecret), false, 'Secret leaked in MCP output');
    }
  } finally {
    await client.close();
    await mcp.close();
    await running.close();
    cleanupDir(dir);
  }
});

test('HTTP loopback API: 127.0.0.1 bind, capture & cite, uniform 404, error mapping, no token/secret leaks', async () => {
  const { dir, tokenA, tokenB } = setupDataDir();
  const syntheticSecret = 'ghp_' + 'FAKE'.repeat(9);
  const responses = [];
  const running = await startServer({ dataDir: dir, httpPort: 0, enableHttp: true, enableMcp: false });

  try {
    assert.equal(running.http.address, '127.0.0.1');
    const addr = running.http.server.address();
    assert.equal(typeof addr, 'object');
    assert.equal(addr.address, '127.0.0.1');

    async function callHttp(path, token, body) {
      const headers = { 'Content-Type': 'application/json' };
      if (token !== undefined) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${running.http.baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      responses.push(text);
      return { status: res.status, text, json: JSON.parse(text) };
    }

    const cap = await callHttp('/v1/capture', tokenA, {
      requestKey: 'http-april-1',
      sourceKind: aprilFixture.sourceKind,
      payload: aprilFixture.payload,
    });
    assert.equal(cap.status, 200);
    assert.equal(cap.json.status, 'captured');

    const cite = await callHttp('/v1/cite', tokenA, {
      evidenceRef: { ...cap.json.ref, locator: '$.value' },
    });
    assert.equal(cite.status, 200);
    assert.equal(cite.json.payload, undefined, 'raw payload must not be returned over HTTP');
    assert.equal(cite.json.contentKind, 'payload');
    assertWrappedOnly(cite.json.text, '"value":12');

    // Uniform 404: missing token, bad token, foreign-scope token, missing record
    const missingToken = await callHttp('/v1/cite', undefined, {
      evidenceRef: { ...cap.json.ref, locator: '$.value' },
    });
    const badToken = await callHttp('/v1/cite', 'invalid-token', {
      evidenceRef: { ...cap.json.ref, locator: '$.value' },
    });
    const foreignToken = await callHttp('/v1/cite', tokenB, {
      evidenceRef: { ...cap.json.ref, locator: '$.value' },
    });
    const missingRecord = await callHttp('/v1/cite', tokenA, {
      evidenceRef: { id: randomUUID(), revision: 1, locator: '$.value' },
    });

    for (const item of [missingToken, badToken, foreignToken, missingRecord]) {
      assert.equal(item.status, 404);
      assert.equal(item.text, missingRecord.text);
      assert.deepEqual(item.json, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    }

    // Error mapping: INVALID -> 400, CONFLICT -> 409, PROVIDER_UNAVAILABLE -> 503
    const invalidRes = await callHttp('/v1/capture', tokenA, {
      requestKey: 'http-secret',
      sourceKind: aprilFixture.sourceKind,
      payload: { ...aprilFixture.payload, notes: [syntheticSecret] },
    });
    assert.equal(invalidRes.status, 400);
    assert.equal(invalidRes.json.error.code, 'INVALID');

    const conflictRes = await callHttp('/v1/capture', tokenA, {
      requestKey: 'http-april-1',
      sourceKind: aprilFixture.sourceKind,
      payload: { ...aprilFixture.payload, value: 99 },
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.json.error.code, 'CONFLICT');

    for (const [path, body] of [
      ['/v1/recall', { task: 'campaign' }],
      ['/v1/record-work', { done: ['checked'], open: [], nextSessionNotes: [], referencedRecords: [] }],
      ['/v1/record-decision', { owner: 'alice', evidenceRefs: [], alternatives: ['skip'], action: 'repeat' }],
      ['/v1/handoff', {}],
      ['/v1/list-reviews', {}],
      ['/v1/update-review', { reviewId: randomUUID(), action: { type: 'acknowledge' } }],
    ]) {
      const result = await callHttp(path, tokenA, body);
      assert.equal(result.status, path.endsWith('update-review') ? 404 : 200, `${path}: ${result.text}`);
    }

    for (const text of responses) {
      assert.equal(text.includes(tokenA), false, 'tokenA leaked in HTTP response');
      assert.equal(text.includes(tokenB), false, 'tokenB leaked in HTTP response');
      assert.equal(text.includes(syntheticSecret), false, 'synthetic secret leaked in HTTP response');
    }
  } finally {
    await running.close();
    cleanupDir(dir);
  }
});

test('MCP StdioClientTransport offline start/stop exits cleanly with zero leaked handles or token/secret logs', async () => {
  const { dir, tokenA, tokenB } = setupDataDir();
  const syntheticSecret = 'ghp_' + 'FAKE'.repeat(9);
  const stderrChunks = [];
  const mcpOutputs = [];

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-wasm-modules', serverCli, 'mcp', '--data-dir', dir, '--port', '0'],
    env: {
      ...process.env,
      NMM_ASSIGNMENT: tokenA,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', chunk => {
    stderrChunks.push(chunk.toString('utf8'));
  });

  const client = new Client({ name: 'stdio-e2e', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);

  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 9);

    const cap = await client.callTool({
      name: 'memory_capture',
      arguments: {
        requestKey: 'stdio-april-1',
        sourceKind: aprilFixture.sourceKind,
        payload: aprilFixture.payload,
      },
    });
    mcpOutputs.push(JSON.stringify(cap));
    assert.notEqual(cap.isError, true);

    const cite = await client.callTool({
      name: 'memory_cite',
      arguments: { evidenceRef: { ...cap.structuredContent.ref, locator: '$.value' } },
    });
    mcpOutputs.push(JSON.stringify(cite));
    assert.notEqual(cite.isError, true, `cite failed: ${JSON.stringify(cite)}`);
    assert.equal(cite.structuredContent.payload, undefined);
    assertWrappedOnly(cite.structuredContent.text, '"value":12');

    const secretErr = await client.callTool({
      name: 'memory_capture',
      arguments: {
        requestKey: 'stdio-secret',
        sourceKind: aprilFixture.sourceKind,
        payload: { ...aprilFixture.payload, notes: [syntheticSecret] },
      },
    });
    mcpOutputs.push(JSON.stringify(secretErr));
    assert.equal(secretErr.isError, true);

    const logs = stderrChunks.join('');
    const match = logs.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    assert.ok(match, 'Expected loopback HTTP listener URL on stderr');
    const httpCiteRes = await fetch(`http://127.0.0.1:${match[1]}/v1/cite`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
      },
      body: JSON.stringify({ evidenceRef: { ...cap.structuredContent.ref, locator: '$.value' } }),
    });
    const httpCiteText = await httpCiteRes.text();
    mcpOutputs.push(httpCiteText);
    assert.equal(httpCiteRes.status, 200);
    assertWrappedOnly(JSON.parse(httpCiteText).text, '"value":12');

    for (const text of [...mcpOutputs, logs]) {
      assert.equal(text.includes(tokenA), false, 'tokenA leaked in stdio output or logs');
      assert.equal(text.includes(tokenB), false, 'tokenB leaked in stdio output or logs');
      assert.equal(text.includes(syntheticSecret), false, 'synthetic secret leaked in stdio output or logs');
    }
  } finally {
    await client.close();
  }

  // Verify a direct child process exits naturally with code 0 when stdin closes (no leaked handles).
  const child = spawn(
    process.execPath,
    ['--experimental-wasm-modules', serverCli, 'start', '--data-dir', dir, '--port', '0'],
    {
      env: { ...process.env, NMM_ASSIGNMENT: tokenA },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let childStdout = '';
  let childStderr = '';
  child.stdout.on('data', chunk => { childStdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { childStderr += chunk.toString('utf8'); });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for server startup log')), 10_000);
    const check = () => {
      if (/listening on http:\/\/127\.0\.0\.1:\d+/.test(childStderr)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stderr.on('data', check);
    child.once('error', reject);
  });

  child.stdin.end();
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Server process leaked handles and did not exit on stdin close'));
    }, 10_000);
    child.once('exit', code => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  assert.equal(exitCode, 0);
  assert.equal(childStdout, '');
  assert.equal(childStderr.includes(tokenA), false);
  cleanupDir(dir);
});

for (const transport of ['MCP', 'HTTP']) {
  test(`${transport}: real M1 providers, corrections, replay, grants and wrapping`, async () => {
    const { dir, tokenA, tokenB } = setupDataDir();
    const wrongOperation = runCli(dir, ['assignment', 'issue', '--company', companyA, '--team', teamA,
      '--project', projectA, '--role', 'ingestion', '--ops', 'capture', '--budget', '1000', '--ttl', '1h', '--subject', 'capture-only']);
    const readOnly = runCli(dir, ['assignment', 'issue', '--company', companyA, '--team', teamA,
      '--project', projectA, '--role', 'ingestion', '--ops', 'read', '--budget', '1000', '--ttl', '1h', '--subject', 'read-only']);
    const running = await startServer({ dataDir: dir, httpPort: 0, enableHttp: transport === 'HTTP', enableMcp: false });
    let currentToken = tokenA;
    const mcp = createMcpServer(running.runtime.service, () => currentToken);
    const client = new Client({ name: 'm1-wiring', version: '1.0.0' }, { capabilities: {} });
    if (transport === 'MCP') {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([mcp.connect(st), client.connect(ct)]);
    }
    async function call(op, args, token = tokenA) {
      if (transport === 'HTTP') {
        const response = await fetch(`${running.http.baseUrl}/v1/${op.replaceAll('_', '-')}`, {
          method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(args),
        });
        const data = await response.json();
        return response.ok ? { data: op === 'list_reviews' ? { reviews: data } : data } : { error: data.error.code };
      }
      currentToken = token;
      const response = await client.callTool({ name: `memory_${op}`, arguments: args });
      if (!response.isError) return { data: response.structuredContent };
      const message = response.content[0].text;
      if (message.startsWith('MCP error -32602:')) return { error: 'INVALID' };
      return { error: JSON.parse(message).code };
    }
    async function ok(op, args) {
      const result = await call(op, args);
      assert.equal(result.error, undefined, `${op} failed: ${result.error}`);
      return result.data;
    }
    const report = (requestKey, value, previous) => ({ requestKey, sourceKind: aprilFixture.sourceKind,
      payload: { ...aprilFixture.payload, value, notes: ['Was the lead quality consistent?', 'Suggested cause: seasonal demand'] },
      ...(previous ? { previous } : {}) });
    const workInput = { done: ['Checked April results'], open: ['Confirm campaign cost?'], nextSessionNotes: ['Wait for owner'], referencedRecords: [] };
    try {
      const initialInput = report('m1-april', 11);
      const initial = await ok('capture', initialInput);
      const recall = await ok('recall', { task: 'qualified inquiries campaign' });
      assertWrappedOnly(recall.text, '"value":11');
      assert.match(recall.text, /"trustStatus":"confirmed"/);
      const meta = recall.text.match(/"revision":\{"id":"([a-f0-9-]+)","revision":(\d+)\},"evidenceRevision"/);
      assert.ok(meta, 'claim revision is visible in the recall context');
      assert.ok(recall.cards.some(card => card.evidenceRefs.some(ref => ref.id === initial.ref.id && ref.revision === 1)));
      const decisionInput = { owner: 'server-test-a', action: 'Repeat campaign', alternatives: ['Pause campaign'],
        evidenceRefs: [{ id: meta[1], revision: Number(meta[2]) }],
        condition: { metric: 'qualified_inquiries', subject: 'campaign-a', operator: '>=', value: 10,
          units: 'count', period: aprilFixture.payload.validPeriod, aggregation: 'latest' } };
      const decision = await ok('record_decision', decisionInput);
      assertWrappedOnly(decision.action, 'Repeat campaign');
      assert.equal(decision.owner, 'server-test-a');
      assert.equal(decision.status, 'approved');
      for (const field of ['metric', 'subject', 'operator', 'units', 'value']) {
        assert.equal(decision.condition[field], decisionInput.condition[field]);
      }
      assert.equal(decision.condition.aggregation, 'latest');
      const work = await ok('record_work', workInput);
      assertWrappedOnly(work.done[0], 'Checked April results');
      assertWrappedOnly(work.author, 'server-test-a');
      const handoff = await ok('handoff', {});
      assertWrappedOnly(handoff.decisions[0].alternatives[0], 'Pause campaign');
      assertWrappedOnly(handoff.openQuestions.find(text => text.includes('Confirm campaign cost')), 'Confirm campaign cost');
      assertWrappedOnly(handoff.openWork[0], 'Confirm campaign cost');
      assertWrappedOnly(handoff.workLog[0].done[0], 'Checked April results');
      assert.equal((await ok('list_reviews', {})).reviews.length, 0);
      const correctionInput = report('m1-april-9', 9, initial.ref);
      const corrected = await ok('correct', correctionInput);
      for (let i = 0; i < 2; i++) {
        await ok('capture', initialInput);
        await ok('correct', correctionInput);
      }
      const { reviews } = await ok('list_reviews', {});
      assert.equal(reviews.length, 1);
      const review = reviews[0];
      assert.equal(review.state, 'open');
      assert.equal(review.decisionId, decision.id);
      assert.equal(review.entries.length, 1);
      assertWrappedOnly(review.entries[0].reason, 'Condition');
      assert.equal(review.owner, 'server-test-a');
      assert.deepEqual((await ok('list_reviews', { owner: review.owner })).reviews, [review]);
      const fullHandoff = await ok('handoff', {});
      assert.deepEqual(fullHandoff.openReviews, [review]);
      const readHandoff = (await call('handoff', {}, readOnly)).data;
      assert.deepEqual(readHandoff.openReviews, [{ id: review.id, decisionId: review.decisionId, state: 'open', escalationLevel: 0 }]);
      assert.ok(!JSON.stringify(readHandoff).includes(review.entries[0].triggeringRevision.id) ||
        review.entries[0].triggeringRevision.id === decisionInput.evidenceRefs[0].id);
      assert.ok(!readHandoff.stalePremises.some(ref => ref.id === review.entries[0].triggeringRevision.id && ref.revision === review.entries[0].triggeringRevision.revision));
      assert.ok(!readHandoff.openQuestions.some(text => text.includes('Condition')));
      const updated = await ok('recall', { task: 'qualified inquiries campaign' });
      assertWrappedOnly(updated.text, '"value":9');
      assert.ok(updated.cards.some(card => card.evidenceRefs.some(ref => ref.id === corrected.ref.id && ref.revision === 2)));
      assertWrappedOnly((await ok('cite', { evidenceRef: { ...initial.ref, locator: '$.value' } })).text, '"value":11');
      const notes = await ok('recall', { task: 'seasonal demand' });
      assertWrappedOnly(notes.text, 'interpretation');
      assert.match(notes.text, /"trustStatus":"proposed"/);
      assert.equal((await ok('handoff', {})).decisions[0].status, 'approved');
      assert.equal((await ok('update_review', { reviewId: review.id, action: { type: 'acknowledge' } })).state, 'acknowledged');
      assert.equal((await call('record_work', { ...workInput, author: 'spoof' })).error, 'INVALID');
      assert.equal((await call('record_work', { ...workInput, done: ['ghp_' + 'FAKE'.repeat(9)] })).error, 'INVALID');
      for (const [op, body] of [ ['recall', { task: 'campaign' }], ['record_work', workInput], ['handoff', {}],
        ['record_decision', decisionInput], ['list_reviews', {}], ['update_review', { reviewId: review.id, action: { type: 'acknowledge' } }] ]) {
        assert.equal((await call(op, { ...body, scope: aprilFixture.scope }, tokenB)).error, 'NOT_FOUND', `${op}: foreign scope`);
        assert.equal((await call(op, body, wrongOperation)).error, 'NOT_FOUND', `${op}: wrong operation`);
      }
      const second = await ok('correct', report('m1-april-8', 8, corrected.ref));
      assert.equal((await ok('list_reviews', {})).reviews[0].entries.length, 2);
      const restored = await ok('correct', report('m1-april-12', 12, second.ref));
      const superseded = (await ok('list_reviews', {})).reviews;
      assert.equal(superseded.length, 1);
      assert.equal(superseded[0].state, 'superseded');
      assertWrappedOnly(superseded[0].supersededReason, 'Premise returned');
      const finalCorrection = report('m1-april-final-9', 9, restored.ref);
      await ok('correct', finalCorrection);
      const pending = (await ok('list_reviews', {})).reviews.find(item => item.state === 'open');
      assert.ok(pending);
      assert.equal((await ok('update_review', { reviewId: pending.id, action: { type: 'resolve', outcome: 'revise' } })).state, 'resolved');
      const resolvedDecision = (await ok('handoff', {})).decisions[0];
      assert.equal(resolvedDecision.revision, 2);
      assert.equal(resolvedDecision.status, 'revision_required');
      assertWrappedOnly(resolvedDecision.action, 'Repeat campaign');
      await ok('correct', finalCorrection);
      assert.equal((await ok('list_reviews', {})).reviews.length, 2);
      const registry = running.runtime.host.registry;
      const providerIds = ['storage-libsql', 'capture-deterministic', 'capture-secret-scanner',
        'wiki-recall', 'retrieval-keyword', 'handoff', 'decision-review'];
      const args = { recall: { task: 'campaign' }, handoff: {}, record_work: workInput, list_reviews: {},
        record_decision: decisionInput, update_review: { reviewId: randomUUID(), action: { type: 'acknowledge' } },
        capture: initialInput, cite: { evidenceRef: { ...initial.ref, locator: '$.value' } } };
      for (const [provider, unavailable] of [
        ['wiki-recall', ['recall']],
        ['retrieval-keyword', ['recall']],
        ['handoff', ['handoff', 'record_work']],
        ['decision-review', ['list_reviews', 'record_decision', 'update_review']],
      ]) {
        registry.disable(aprilFixture.scope, provider);
        for (const op of Object.keys(args)) {
          if (unavailable.includes(op)) {
            assert.equal((await call(op, args[op])).error, 'PROVIDER_UNAVAILABLE', `${provider}: ${op}`);
          } else if (op === 'update_review') {
            assert.equal((await call(op, args[op])).error, 'NOT_FOUND', `${provider}: ${op}`);
          } else {
            await ok(op, args[op]);
          }
        }
        for (const id of providerIds) registry.disable(aprilFixture.scope, id);
        running.runtime.host.registerScope(aprilFixture.scope);
      }
    } finally {
      if (transport === 'MCP') { await client.close(); await mcp.close(); }
      await running.close();
      cleanupDir(dir);
    }
  });
}

test('MCP denies malformed arguments before schema validation and advertises strict schemas', async () => {
  const { dir, tokenA, tokenB } = setupDataDir();
  let currentToken;
  const running = await startServer({ dataDir: dir, enableHttp: false, enableMcp: false });
  const mcp = createMcpServer(running.runtime.service, () => currentToken);
  const client = new Client({ name: 'validation-order', version: '1.0.0' }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    const fields = {
      memory_capture: 'requestKey', memory_recall: 'task', memory_cite: 'evidenceRef',
      memory_record_work: 'done', memory_correct: 'previous', memory_record_decision: 'owner',
      memory_handoff: 'projectId', memory_list_reviews: 'state', memory_update_review: 'reviewId',
    };
    const denied = { isError: true, content: [{ type: 'text', text: '{"code":"NOT_FOUND","message":"Not found"}' }] };
    const invalid = { isError: true, content: [{ type: 'text', text: '{"code":"INVALID","message":"Invalid request"}' }] };
    for (const tool of tools) {
      const field = fields[tool.name];
      assert.ok(tool.inputSchema.properties[field], tool.name);
      assert.ok(tool.inputSchema.properties.scope, tool.name);
      assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
      assert.ok(tool.outputSchema, tool.name);
      const scope = aprilFixture.scope;
      const malformed = [
        { scope },
        { scope, unexpected_secret_field: 'PRIVATE_INPUT_MARKER' },
        { scope, [field]: { PRIVATE_INPUT_MARKER: true } },
      ];
      for (const token of [undefined, 'nmm1.invalid', tokenB]) {
        currentToken = token;
        for (const args of malformed) {
          const result = await client.callTool({ name: tool.name, arguments: args });
          assert.deepEqual(result, denied, tool.name);
        }
      }
      currentToken = tokenA;
      for (const args of malformed.slice(tool.inputSchema.required?.length ? 0 : 1)) {
        const result = await client.callTool({ name: tool.name, arguments: args });
        assert.deepEqual(result, invalid, tool.name);
      }
    }
  } finally {
    await client.close();
    await mcp.close();
    await running.close();
    cleanupDir(dir);
  }
});
