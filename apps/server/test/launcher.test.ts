import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { constants } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

const { launch } = createRequire(import.meta.url)('../launcher.cjs') as {
  launch: (deps: unknown) => unknown;
};

function harness() {
  const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, signalCode: null as string | null, kill: vi.fn() });
  const spawn = vi.fn(() => child);
  const proc = Object.assign(new EventEmitter(), { exit: vi.fn() });
  launch({ spawn, process: proc, signals: constants.signals, execPath: 'node', entry: 'cli.js', argv: ['mcp', '--data-dir', 'd'] });
  return { child, spawn, proc };
}

describe('F8: nmm-server wrapper', () => {
  it('starts the server asynchronously with the caller arguments and inherited stdio', () => {
    const { spawn } = harness();
    expect(spawn).toHaveBeenCalledWith('node', ['--expose-gc', '--experimental-wasm-modules', 'cli.js', 'mcp', '--data-dir', 'd'],
      expect.objectContaining({ stdio: 'inherit' }));
  });

  it('forwards SIGINT and SIGTERM to the server instead of dying with it unclosed', () => {
    const { child, proc } = harness();
    proc.emit('SIGINT');
    proc.emit('SIGTERM');
    expect(child.kill.mock.calls).toEqual([['SIGINT'], ['SIGTERM']]);
    expect(proc.exit).not.toHaveBeenCalled();
  });

  it('does not signal a server that has already exited', () => {
    const { child, proc } = harness();
    child.exitCode = 0;
    proc.emit('SIGTERM');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('exits with the exit code of the server, including non-zero codes', () => {
    for (const code of [0, 1, 2, 70]) {
      const { child, proc } = harness();
      child.emit('exit', code, null);
      expect(proc.exit).toHaveBeenCalledWith(code);
    }
  });

  it('reports a server killed by a signal as 128 + the signal number', () => {
    const { child, proc } = harness();
    child.emit('exit', null, 'SIGTERM');
    expect(proc.exit).toHaveBeenCalledWith(128 + constants.signals.SIGTERM);
  });

  it('exits 1 when the server cannot be started, and stops listening for signals once it has exited', () => {
    const failed = harness();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failed.child.emit('error', new Error('spawn failed'));
    expect(failed.proc.exit).toHaveBeenCalledWith(1);
    quiet.mockRestore();
    const done = harness();
    done.child.emit('exit', 0, null);
    expect(done.proc.listenerCount('SIGINT')).toBe(0);
    expect(done.proc.listenerCount('SIGTERM')).toBe(0);
  });
});
