// Support for the contract tests: the real `codex` binary against test/fixtures/fake-provider.mjs on 127.0.0.1, with a
// scratch CODEX_HOME. No login, no quota, no live model.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, waitFor } from '../helpers.mjs';

export const STUB_BUS = path.join(PACKAGE_ROOT, 'test/fixtures/stub-bus.mjs');

/** The release these tests were measured against. Others may differ in ways that make a failure meaningless. */
const TESTED = '0.174.';

const which = spawnSync('/bin/sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim();
const version = which ? spawnSync(which, ['--version'], { encoding: 'utf8' }).stdout.trim() : '';
/** Absolute path of the real binary, or '' when it is not installed. */
export const CODEX = which;
/** For `test(name, needsCodex, fn)`. */
export const needsCodex = {
  skip: !which ? 'codex is not installed' : !version.includes(TESTED) && `${version} is not ${TESTED}x: re-measure before trusting these tests`,
};
if (needsCodex.skip) console.error(`contract tests skipped: ${needsCodex.skip}`);

/**
 * Starts `bin` and collects what it prints: {child, pid, events, stdout, stderr, code, signal, ms} plus `ended`, a
 * promise for the same object. Async on purpose: the provider lives in this process and must keep answering.
 */
export function start(bin, argv, { cwd, env, stdio = ['ignore', 'pipe', 'pipe'], detached = false }) {
  const child = spawn(bin, argv, { cwd, env, stdio, detached });
  const run = { child, pid: child.pid, events: [], stdout: '', stderr: '', code: undefined, signal: undefined };
  const began = Date.now();
  child.stdout?.on('data', (chunk) => {
    run.stdout += chunk;
    run.events = run.stdout.split('\n').slice(0, -1).filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
  });
  child.stderr?.on('data', (chunk) => { run.stderr += chunk; });
  run.ended = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      Object.assign(run, { code, signal, ms: Date.now() - began });
      // `close` says all output has arrived, but it never comes while an orphan still holds the pipe.
      child.once('close', () => resolve(run));
      setTimeout(resolve, 500, run);
    });
  });
  return run;
}

export const threadOf = (run) => run.events.find((event) => event.type === 'thread.started')?.thread_id;

/** Puts flags in front of the `--` that starts the prompt. */
export function withFlags(argv, flags) {
  const cut = argv.lastIndexOf('--');
  return [...argv.slice(0, cut), ...flags, ...argv.slice(cut)];
}

/** Pids of processes whose whole command line matches. */
export const pgrep = (pattern) => spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);

/** Waits for a process, and makes sure the test doesn't leave it behind. */
export async function seen(t, pattern) {
  t.after(() => { for (const pid of pgrep(pattern)) process.kill(pid, 'SIGKILL'); });
  return waitFor(() => pgrep(pattern)[0], { what: `a process matching ${pattern}` });
}

/** The rollout of a thread as parsed lines. */
export function rollout(codexHome, thread) {
  const [file] = fs.globSync(`sessions/*/*/*/rollout-*-${thread}.jsonl`, { cwd: codexHome });
  return fs.readFileSync(path.join(codexHome, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

export const readLog = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
