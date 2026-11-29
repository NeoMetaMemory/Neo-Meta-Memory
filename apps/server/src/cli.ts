import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { startServer } from './index.js';

function usage(): string {
  return [
    'Usage: nmm-server [mcp|http|start] [options]',
    '',
    '  mcp                  Run MCP stdio server (default; optional --port starts HTTP too)',
    '  http                 Run local HTTP JSON API on 127.0.0.1',
    '  start                Run both MCP stdio and local HTTP JSON API',
    '  --data-dir PATH      Data directory (default: NMM_DATA_DIR or ~/.nmm)',
    '  --config PATH        Company configuration JSON file (default: <data-dir>/companies.json)',
    '  --port PORT          Loopback HTTP port (default: NMM_PORT or 4310 in http/start mode)',
    '  --help, -h           Show this help',
    '',
    'MCP stdio reads the assignment bearer token from the environment, never from the command line:',
    '  NMM_ASSIGNMENT_FILE  Path to a file holding the token. Read on every call, so a rotated token takes',
    '                       effect immediately. Wins over NMM_ASSIGNMENT. A missing or unreadable file means',
    '                       no token (every call is denied); there is no fallback to NMM_ASSIGNMENT.',
    '  NMM_ASSIGNMENT       The token itself.',
  ].join('\n');
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error('Invalid port');
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  return port;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(usage() + '\n');
    return;
  }

  let mode: 'mcp' | 'http' | 'start' = 'mcp';
  let args = argv;
  if (argv[0] === 'mcp' || argv[0] === 'http' || argv[0] === 'start') {
    mode = argv[0];
    args = argv.slice(1);
  }

  const { values } = parseArgs({
    args,
    options: {
      'data-dir': { type: 'string' },
      config: { type: 'string' },
      port: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });

  const dataDir = resolve(values['data-dir'] ?? process.env.NMM_DATA_DIR ?? join(homedir(), '.nmm'));
  const portArg = values.port ?? process.env.NMM_PORT;
  const httpPort = portArg !== undefined
    ? parsePort(portArg)
    : mode === 'http' || mode === 'start' ? 4310 : undefined;

  const running = await startServer({
    dataDir,
    ...(values.config !== undefined ? { configPath: resolve(values.config) } : {}),
    ...(httpPort !== undefined ? { httpPort, enableHttp: true } : { enableHttp: false }),
    enableMcp: mode === 'mcp' || mode === 'start',
  });

  if (running.http) {
    process.stderr.write(`nmm-server listening on ${running.http.baseUrl}\n`);
  }

  let closing = false;
  const onSigInt = () => { void shutdown(); };
  const onSigTerm = () => { void shutdown(); };
  const onStdinEnd = () => { void shutdown(); };
  const onStdinClose = () => { void shutdown(); };
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinClose);
    await running.close();
  };

  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  if (mode === 'mcp' || mode === 'start') {
    process.stdin.once('end', onStdinEnd);
    process.stdin.once('close', onStdinClose);
  }
}

main().catch(() => {
  process.stderr.write('Failed to start nmm-server\n');
  process.exitCode = 1;
});
