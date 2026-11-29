import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer, MCP_TOOL_NAMES, startServer } from '../dist/index.js';

const cliEntry = fileURLToPath(new URL('../../cli/nmm.cjs', import.meta.url));
const serverCli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const aprilFixture = JSON.parse(readFileSync(new URL('../../../fixtures/company-a-april.json', import.meta.url), 'utf8'));
const companyA = aprilFixture.scope.companyId;
const teamA = aprilFixture.scope.teamId;
const projectA = aprilFixture.scope.projectId;

function runCli(dir, args) {
  const res = spawnSync(process.execPath, [cliEntry, ...args, '--data-dir', dir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `CLI ${args.slice(0, 2).join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function setupDataDir() {
  const dir = mkdtempSync(join(tmpdir(), 'nmm-server-e2e-'));
  const companyB = randomUUID();
  const teamB = randomUUID();
  const projectB = randomUUID();

  runCli(dir, ['issuer', 'init']);
  runCli(dir, ['issuer', 'register', '--company', `${companyA},${companyB}`]);

  const tokenA = runCli(dir, [
    'assignment', 'issue',
    '--company', companyA, '--team', teamA, '--project', projectA,
    '--role', 'ingestion', '--ops', 'read,capture,correct,record_work,decide,review',
    '--budget', '1000', '--ttl', '1h', '--subject', 'server-test-a',
  ]);
  const tokenB = runCli(dir, [
    'assignment', 'issue',
    '--company', companyB, '--team', teamB, '--project', projectB,
    '--role', 'worker', '--ops', 'read,capture',
    '--budget', '1000', '--ttl', '1h', '--subject', 'server-test-b',
  ]);

  writeFileSync(join(dir, 'companies.json'), JSON.stringify({
    [companyA]: {
      sourceKinds: ['campaign-system'],
      ingestionRoles: ['ingestion'],
    },
  }));

  return { dir, tokenA, tokenB, companyB, teamB, projectB };
}

function cleanupDir(dir, strict = false) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    if (strict || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code ?? '')) {
      throw error;
    }
  }
}

test('MCP InMemoryTransport: tools list, April capture & cite, recall PROVIDER_UNAVAILABLE, bad token === missing record', async () => {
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
    assert.equal(citeRes.structuredContent.payload.value, 12);
    assert.match(citeRes.content[0].text, /<untrusted-source>/);

    const recallRes = await client.callTool({
      name: 'memory_recall',
      arguments: { task: 'campaign inquiries' },
    });
    capturedOutputs.push(JSON.stringify(recallRes));
    assert.equal(recallRes.isError, true);
    assert.equal(JSON.parse(recallRes.content[0].text).code, 'PROVIDER_UNAVAILABLE');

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
    assert.equal(cite.json.payload.value, 12);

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
      const unavailable = await callHttp(path, tokenA, body);
      assert.equal(unavailable.status, 503, `${path} should return 503`);
      assert.equal(unavailable.json.error.code, 'PROVIDER_UNAVAILABLE');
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
    assert.equal(cite.structuredContent.payload.value, 12);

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
    assert.equal(JSON.parse(httpCiteText).payload.value, 12);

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
  cleanupDir(dir, true);
});
