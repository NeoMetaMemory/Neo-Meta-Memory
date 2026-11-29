import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { startServer } from '../dist/index.js';
import { aprilFixture } from './helpers.mjs';

const [dir, mode] = process.argv.slice(2);
const before = runInNewContext('typeof gc');
assert.equal(before, mode === 'delete' ? 'function' : 'undefined');
const running = await startServer({ dataDir: dir, enableHttp: false, enableMcp: false });
try {
  const { service } = running.runtime;
  const captured = await service.capture(process.env.NMM_ASSIGNMENT, {
    requestKey: 'close-probe', sourceKind: aprilFixture.sourceKind, payload: aprilFixture.payload,
  });
  await service.cite(process.env.NMM_ASSIGNMENT, { evidenceRef: { ...captured.ref, locator: '$.value' } });
} finally {
  await running.close();
}
assert.equal(runInNewContext('typeof gc'), before, 'close changed V8 configuration');
if (mode === 'delete') {
  rmSync(dir, { recursive: true });
  assert.equal(existsSync(dir), false);
}
