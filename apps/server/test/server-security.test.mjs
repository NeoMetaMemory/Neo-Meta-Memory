import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startServer } from '../dist/index.js';
import { aprilFixture, cleanupDir, processTreeCommandLines, setupDataDir, wrapper } from './helpers.mjs';

test('F7: closing an in-process server releases every database file so the data directory can be deleted', async () => {
  for (let round = 0; round < 3; round++) {
    const { dir, tokenA } = setupDataDir();
    const running = await startServer({ dataDir: dir, enableHttp: false, enableMcp: false });
    const { service } = running.runtime;
    const cap = await service.capture(tokenA, { requestKey: `f7-${round}`, sourceKind: aprilFixture.sourceKind, payload: aprilFixture.payload });
    await service.cite(tokenA, { evidenceRef: { ...cap.ref, locator: '$.value' } });
    await running.close();
    // No retry and no tolerated error code: a lingering lock on the company or audit database throws EBUSY here.
    rmSync(dir, { recursive: true });
    assert.equal(existsSync(dir), false);
  }
});

test('F2: the token is read from the environment or a file, never from argv, and a rotated file takes effect on the next call', async () => {
  const { dir, tokenA, tokenB } = setupDataDir();
  const tokenFile = join(dir, 'assignment.token');
  writeFileSync(tokenFile, tokenA + '\n');

  const rejected = spawnSync(process.execPath, [wrapper, 'mcp', '--data-dir', dir, '--assignment', tokenA], { encoding: 'utf8', windowsHide: true });
  assert.equal(rejected.status, 1, '--assignment is no longer an option');
  assert.equal(rejected.stdout, '');
  assert.equal(rejected.stderr.includes(tokenA), false);
  const help = spawnSync(process.execPath, [wrapper, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.equal(help.stdout.includes('--assignment'), false);
  assert.match(help.stdout, /NMM_ASSIGNMENT_FILE/);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [wrapper, 'mcp', '--data-dir', dir],
    // Both are set: the file wins, so the valid token in NMM_ASSIGNMENT must not rescue a rotated-away file.
    env: { ...process.env, NMM_ASSIGNMENT: tokenA, NMM_ASSIGNMENT_FILE: tokenFile },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'f2', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    const cap = await client.callTool({ name: 'memory_capture', arguments: {
      requestKey: 'f2', sourceKind: aprilFixture.sourceKind, payload: aprilFixture.payload } });
    assert.notEqual(cap.isError, true, JSON.stringify(cap));
    const cite = () => client.callTool({ name: 'memory_cite', arguments: { evidenceRef: { ...cap.structuredContent.ref, locator: '$.value' } } });

    // Wrapper plus server: nothing about the token is on any command line.
    const lines = processTreeCommandLines(transport.pid);
    assert.ok(lines.length >= 2, `expected the wrapper and the server in the process tree, saw ${lines.length}`);
    for (const line of lines) {
      assert.equal(line.includes(tokenA), false, 'token on a command line');
      assert.equal(line.includes(tokenA.slice(0, 40)), false, 'token prefix on a command line');
      assert.equal(/nmm1\./.test(line), false, 'token material on a command line');
    }

    assert.notEqual((await cite()).isError, true);
    writeFileSync(tokenFile, tokenB);
    const foreign = await cite();
    assert.equal(foreign.isError, true, 'rotated token takes effect without a restart');
    assert.equal(JSON.parse(foreign.content[0].text).code, 'NOT_FOUND');
    writeFileSync(tokenFile, tokenA);
    assert.notEqual((await cite()).isError, true, 'rotating back takes effect too');
    rmSync(tokenFile);
    const missing = await cite();
    assert.equal(missing.isError, true, 'a missing file fails closed, with no fallback to NMM_ASSIGNMENT');
    assert.equal(JSON.parse(missing.content[0].text).code, 'NOT_FOUND');
    assert.equal(missing.content[0].text, foreign.content[0].text);
  } finally {
    await client.close();
  }
  cleanupDir(dir);
});

test('F8: the wrapper exits with the exit code of the server it started', () => {
  const { dir } = setupDataDir();
  const ok = spawnSync(process.execPath, [wrapper, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(ok.status, 0);
  const badPort = spawnSync(process.execPath, [wrapper, 'http', '--data-dir', dir, '--port', 'not-a-port'], { encoding: 'utf8', windowsHide: true });
  assert.equal(badPort.status, 1);
  const unknown = spawnSync(process.execPath, [wrapper, 'mcp', '--no-such-flag'], { encoding: 'utf8', windowsHide: true });
  assert.equal(unknown.status, 1);
  cleanupDir(dir);
});

test('F8: SIGTERM sent to the wrapper reaches the server, which shuts down cleanly', { skip: process.platform === 'win32' && 'Windows has no signal delivery to forward' }, async () => {
  const { dir } = setupDataDir();
  const child = spawn(process.execPath, [wrapper, 'http', '--data-dir', dir, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10_000);
    child.stderr.on('data', () => { if (/listening on/.test(stderr)) { clearTimeout(timer); resolve(); } });
  });
  child.kill('SIGTERM');
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(code, 0, 'the server handled SIGTERM itself and exited 0');
  cleanupDir(dir);
});

test('F4: with a verifying token a malformed body is a 400, without one it is the uniform 404', async () => {
  const { dir, tokenA, tokenB } = setupDataDir();
  const running = await startServer({ dataDir: dir, httpPort: 0, enableHttp: true, enableMcp: false });
  try {
    const post = async (token, body, { path = '/v1/handoff', contentType = 'application/json' } = {}) => {
      const headers = {};
      if (contentType) headers['Content-Type'] = contentType;
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${running.http.baseUrl}${path}`, { method: 'POST', headers, body });
      return { status: res.status, text: await res.text() };
    };
    const bodies = [['bad json', '{nope'], ['bad utf-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])], ['empty', '']];
    const unauthenticated = await post(undefined, '{}');
    assert.equal(unauthenticated.status, 404);
    for (const [name, body] of bodies) {
      for (const token of [undefined, 'garbage']) {
        const res = await post(token, body);
        assert.equal(res.status, 404, name);
        assert.equal(res.text, unauthenticated.text, `${name} must look like any other denial`);
      }
      // tokenB verifies, but holds no `review` grant, so it is not an authenticated caller of review routes.
      for (const reviewPath of ['/v1/list-reviews', '/v1/confirm-claim']) {
        const lacking = await post(tokenB, body, { path: reviewPath });
        assert.equal(lacking.status, 404, `${reviewPath}: ${name}`);
        assert.equal(lacking.text, unauthenticated.text);
        const reviewAuthed = await post(tokenA, body, { path: reviewPath });
        if (reviewPath === '/v1/confirm-claim') {
          // tokenA is an agent role. Only a person may confirm, so an agent is not told its body is malformed.
          assert.equal(reviewAuthed.status, 404, `${reviewPath}: ${name}`);
          assert.equal(reviewAuthed.text, unauthenticated.text);
          continue;
        }
        assert.equal(reviewAuthed.status, 400, `${reviewPath}: ${name}`);
        assert.equal(JSON.parse(reviewAuthed.text).error.code, 'INVALID');
      }
      const authed = await post(tokenA, body);
      assert.equal(authed.status, 400, name);
      assert.equal(JSON.parse(authed.text).error.code, 'INVALID');
      // The same token is an authenticated caller where it does hold the grant.
      assert.equal((await post(tokenB, body)).status, 400, name);
    }
    const wrongType = await post(tokenA, '{}', { contentType: 'text/plain' });
    assert.equal(wrongType.status, 400);
    assert.equal((await post(tokenA, '{}', { contentType: false })).status, 400);
    assert.equal((await post('garbage', '{}', { contentType: 'text/plain' })).text, unauthenticated.text);
    // A charset parameter is allowed; the body is then used as sent. 200: authorized and served.
    assert.equal((await post(tokenA, '{}', { contentType: 'application/json; charset=utf-8' })).status, 200);
    assert.equal((await post(tokenA, '{}', { contentType: 'Application/JSON;charset="UTF-8"' })).status, 200);
    assert.equal((await post(tokenA, '{}', { contentType: 'application/json; charset=latin1' })).status, 400);
    assert.equal((await post(tokenA, '{}', { contentType: 'application/jsonx' })).status, 400);
  } finally {
    await running.close();
    cleanupDir(dir);
  }
});

test('closing an embedded server leaves new VM contexts without exposed GC', () => {
  const { dir, tokenA } = setupDataDir();
  const probe = fileURLToPath(new URL('./close-probe.mjs', import.meta.url));
  try {
    const result = spawnSync(process.execPath, ['--experimental-wasm-modules', probe, dir, 'embed'], {
      env: { ...process.env, NODE_OPTIONS: '', NMM_ASSIGNMENT: tokenA },
      encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    cleanupDir(dir);
  }
});

test('launcher-owned child releases database handles before it exits', () => {
  const { dir, tokenA } = setupDataDir();
  const probe = fileURLToPath(new URL('./close-probe.mjs', import.meta.url));
  const launcher = fileURLToPath(new URL('../launcher.cjs', import.meta.url));
  const script = "require(process.argv[1]).launch({ spawn: require('node:child_process').spawn, process, "
    + "signals: require('node:os').constants.signals, execPath: process.execPath, "
    + "entry: process.argv[2], argv: process.argv.slice(3) });";
  try {
    const result = spawnSync(process.execPath, ['-e', script, launcher, probe, dir, 'delete'], {
      env: { ...process.env, NODE_OPTIONS: '', NMM_ASSIGNMENT: tokenA },
      encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(dir), false);
  } finally {
    if (existsSync(dir)) cleanupDir(dir);
  }
});

test('MCP client documentation passes only assignment file paths and describes current outputs', () => {
  for (const path of ['../README.md', '../../../docs/research/mcp-and-budgets.md']) {
    const doc = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.doesNotMatch(doc, /NMM_ASSIGNMENT_TOKEN|renderedContext/);
    const clientConfigs = [...doc.matchAll(/```(?:json|toml|powershell)\r?\n([\s\S]*?)```/g)]
      .map(match => match[1]).filter(block => /mcpServers|mcp_servers\.neo-memory/.test(block));
    assert.equal(clientConfigs.length, 3, path);
    for (const config of clientConfigs) {
      assert.match(config, /\bNMM_ASSIGNMENT_FILE\b/, path);
      assert.doesNotMatch(config, /\bNMM_ASSIGNMENT\b|bearer_token_env_var|<issued-token>|<assignment-token>/, path);
      assert.match(config, /apps\/server\/nmm-server\.cjs/, path);
    }
  }
  const research = readFileSync(new URL('../../../docs/research/mcp-and-budgets.md', import.meta.url), 'utf8');
  assert.match(research, /cards: \{ evidenceRefs, overviewRef\? \}\[\], omittedRefs, credentials/);
  assert.match(research, /decisions, stalePremises, openQuestions, openWork, workLog, pendingUpdate/);
});
