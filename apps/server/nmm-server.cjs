#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const result = spawnSync(
  process.execPath,
  ['--experimental-wasm-modules', join(__dirname, 'dist', 'cli.js'), ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
if (result.error) {
  console.error('Unable to start nmm-server');
  process.exitCode = 1;
} else {
  process.exitCode = result.status ?? 1;
}
