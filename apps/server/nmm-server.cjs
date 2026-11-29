#!/usr/bin/env node
const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const { join } = require('node:path');
const { launch } = require('./launcher.cjs');

launch({
  spawn,
  process,
  signals: constants.signals,
  execPath: process.execPath,
  entry: join(__dirname, 'dist', 'cli.js'),
  argv: process.argv.slice(2),
});
