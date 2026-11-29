'use strict';

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM'];

/**
 * Start the server as a child process, hand SIGINT and SIGTERM to it so it can close its stores and listener,
 * and exit with the child's status. Dependencies are injected so the behavior can be tested without
 * platform signals.
 *
 * @param {{
 *   spawn: typeof import('node:child_process').spawn,
 *   process: NodeJS.Process,
 *   signals: Record<string, number>,
 *   execPath: string,
 *   entry: string,
 *   argv: string[],
 * }} deps
 */
function launch({ spawn, process: proc, signals, execPath, entry, argv }) {
  const child = spawn(execPath, ['--expose-gc', '--experimental-wasm-modules', entry, ...argv], { stdio: 'inherit', windowsHide: true });

  const handlers = FORWARDED_SIGNALS.map(signal => [signal, () => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
  }]);
  for (const [signal, handler] of handlers) proc.on(signal, handler);
  const detach = () => { for (const [signal, handler] of handlers) proc.off(signal, handler); };

  child.once('error', () => {
    detach();
    console.error('Unable to start nmm-server');
    proc.exit(1);
  });
  child.once('exit', (code, signal) => {
    detach();
    // Killed by a signal: report it the way a shell would (128 + signal number).
    proc.exit(code !== null ? code : 128 + (signals[signal] ?? 1));
  });
  return child;
}

module.exports = { launch, FORWARDED_SIGNALS };
