import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { DEFAULT_HTTP_LIMITS, MAX_BODY_BYTES, startHttpServer, startServer } from '../dist/index.js';
import { cleanupDir, setupDataDir } from './helpers.mjs';

const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'Not found' } };

/** POST with full control over headers and body. Rejects if the connection fails before a response arrives. */
function rawPost(port, path, { headers = {}, body = Buffer.alloc(0), chunkSize = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    for (let offset = 0; offset < body.length; offset += chunkSize) req.write(body.subarray(offset, offset + chunkSize));
    req.end();
  });
}

async function withServer(options, run) {
  const data = setupDataDir();
  const running = await startServer({ dataDir: data.dir, httpPort: 0, enableHttp: true, enableMcp: false, ...options });
  try {
    await run({ ...data, running, port: running.http.port });
  } finally {
    await running.close();
    cleanupDir(data.dir);
  }
}

test('F4: an oversized body is a 413 for a verifying token and the uniform 404 otherwise, and the response always arrives', async () => {
  await withServer({}, async ({ tokenA, port }) => {
    const sizes = [MAX_BODY_BYTES + 1, 3 * MAX_BODY_BYTES, 12 * MAX_BODY_BYTES];
    const uniform = await rawPost(port, '/v1/handoff', { headers: { Authorization: 'Bearer garbage' }, body: Buffer.from('{}') });
    assert.equal(uniform.status, 404);
    for (const size of sizes) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const body = Buffer.alloc(size, 0x20);
        // Rejects with ECONNRESET / "socket hang up" if the connection is torn down before the response is read.
        const authed = await rawPost(port, '/v1/handoff', { headers: { Authorization: `Bearer ${tokenA}` }, body });
        assert.equal(authed.status, 413, `size ${size}`);
        assert.equal(JSON.parse(authed.text).error.code, 'INVALID');
        for (const authorization of ['Bearer garbage', undefined]) {
          const denied = await rawPost(port, '/v1/handoff', { headers: authorization ? { Authorization: authorization } : {}, body });
          assert.equal(denied.status, 404, `size ${size}`);
          assert.equal(denied.text, uniform.text, 'an oversized body must not distinguish an unauthenticated caller');
        }
      }
    }
    // The server is still healthy afterwards.
    const ok = await rawPost(port, '/v1/handoff', { headers: { Authorization: `Bearer ${tokenA}` }, body: Buffer.from('{}') });
    assert.equal(ok.status, 503);
  });
});

test('F5: invalid UTF-8 is rejected, even where a lenient decoder would produce a valid request', async () => {
  await withServer({}, async ({ tokenA, port }) => {
    const authorization = { Authorization: `Bearer ${tokenA}` };
    const bytes = (...parts) => Buffer.concat(parts.map(part => typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part)));
    // With replacement-character decoding this would be a valid recall request and reach the host (503).
    for (const invalid of [[0xff], [0xc3], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf8, 0x88, 0x80, 0x80, 0x80]]) {
      const res = await rawPost(port, '/v1/recall', { headers: authorization, body: bytes('{"task":"a', invalid, 'b"}') });
      assert.equal(res.status, 400, `bytes ${invalid.map(b => b.toString(16)).join(' ')}`);
      assert.equal(JSON.parse(res.text).error.code, 'INVALID');
    }
    const garbage = await rawPost(port, '/v1/recall', { headers: { Authorization: 'Bearer garbage' }, body: bytes('{"task":"a', [0xff], 'b"}') });
    assert.equal(garbage.status, 404);
    // Valid multi-byte text, with or without a BOM, still passes.
    for (const body of [bytes('{"task":"café € 😀"}'), bytes([0xef, 0xbb, 0xbf], '{"task":"x"}')]) {
      assert.equal((await rawPost(port, '/v1/recall', { headers: authorization, body })).status, 503);
    }
  });
});

test('F4: a declared Content-Length over the limit is handled the same way, without waiting for a body that never arrives', async () => {
  await withServer({}, async ({ tokenA, port }) => {
    const send = (authorization) => new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/v1/handoff', method: 'POST', agent: false,
        headers: { 'Content-Type': 'application/json', Authorization: authorization, 'Content-Length': String(MAX_BODY_BYTES * 4) } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.write('{');
      // The promised body never arrives; the server answers after its short discard wait instead of hanging.
      setTimeout(() => req.destroy(), 8000).unref();
    });
    assert.equal((await send(`Bearer ${tokenA}`)).status, 413);
    assert.deepEqual(JSON.parse((await send('Bearer garbage')).text), NOT_FOUND);
  });
});

test('F8: only loopback Host names of this listener are served; anything else, and any Origin, is the uniform 404', async () => {
  await withServer({}, async ({ tokenA, port }) => {
    const authorization = { Authorization: `Bearer ${tokenA}` };
    const body = Buffer.from('{}');
    // 503 means the request was authorized and reached the host, where no providers are configured.
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) {
      const res = await rawPost(port, '/v1/handoff', { headers: { ...authorization, Host: host }, body });
      assert.equal(res.status, 503, host);
    }
    const reference = await rawPost(port, '/v1/handoff', { headers: { Authorization: 'Bearer garbage' }, body });
    for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`, `localhost.evil.example:${port}`,
      `127.0.0.1.evil.example:${port}`, `localhost:${port}@evil.example`, `[::2]:${port}`, `0.0.0.0:${port}`, `localhost.:${port}`]) {
      const res = await rawPost(port, '/v1/handoff', { headers: { ...authorization, Host: host }, body });
      assert.equal(res.status, 404, host);
      assert.equal(res.text, reference.text, `${host} must look like any other denial`);
    }
    for (const origin of ['http://evil.example', 'null', `http://127.0.0.1:${port}`, `http://localhost:${port}`, '']) {
      const res = await rawPost(port, '/v1/handoff', { headers: { ...authorization, Origin: origin }, body });
      assert.equal(res.status, 404, `Origin: ${origin}`);
      assert.equal(res.text, reference.text);
    }
  });
});

test('F8: connection limit and request timeouts are set, with sane defaults', async () => {
  await withServer({}, async ({ running }) => {
    const { server } = running.http;
    assert.ok(DEFAULT_HTTP_LIMITS.maxConnections > 0 && DEFAULT_HTTP_LIMITS.headersTimeout > 0 && DEFAULT_HTTP_LIMITS.requestTimeout >= DEFAULT_HTTP_LIMITS.headersTimeout);
    assert.equal(server.maxConnections, DEFAULT_HTTP_LIMITS.maxConnections);
    assert.equal(server.headersTimeout, DEFAULT_HTTP_LIMITS.headersTimeout);
    assert.equal(server.requestTimeout, DEFAULT_HTTP_LIMITS.requestTimeout);
    assert.ok(server.requestTimeout <= 60_000, 'the Node default of 300 s is far too long for a loopback API');
  });
});

test('F8: a client that never finishes its headers is cut off, and connections beyond the limit are dropped', async () => {
  const data = setupDataDir();
  const runtime = await startServer({ dataDir: data.dir, enableHttp: false, enableMcp: false });
  const http = await startHttpServer(runtime.runtime.service, 0, { maxConnections: 2, headersTimeout: 400, requestTimeout: 800 });
  const sockets = [];
  try {
    const open = () => new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: http.port }, () => resolve(socket));
      socket.on('error', () => undefined);
      socket.once('error', reject);
      // A socket nobody reads never reports that the peer closed it.
      socket.resume();
      sockets.push(socket);
    });
    const closed = socket => new Promise(resolve => socket.once('close', resolve));

    // Slow headers: the request line starts and then stalls.
    const slow = await open();
    slow.write('POST /v1/handoff HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    const timer = setTimeout(() => assert.fail('a stalled request was not cut off within 5 s'), 5000);
    await closed(slow);
    clearTimeout(timer);

    // Connection limit: two idle connections fill the server, so the third is dropped without a response.
    const first = await open();
    const second = await open();
    const third = await open().catch(() => undefined);
    if (third) {
      let received = 0;
      third.on('data', chunk => { received += chunk.length; });
      await Promise.race([closed(third), new Promise(resolve => setTimeout(resolve, 3000))]);
      assert.ok(third.destroyed, 'the connection beyond maxConnections is closed');
      assert.equal(received, 0);
    }
    first.destroy();
    second.destroy();
  } finally {
    for (const socket of sockets) socket.destroy();
    await http.close();
    await runtime.close();
    cleanupDir(data.dir);
  }
});
