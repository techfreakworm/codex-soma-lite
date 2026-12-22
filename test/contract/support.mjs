// Support for the contract tests: the real `codex` binary against test/fixtures/fake-provider.mjs on 127.0.0.1, with a
// scratch CODEX_HOME. No login, no quota, no live model.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, waitFor } from '../helpers.mjs';
import { toolOutputs } from '../fixtures/fake-provider.mjs';
import { createFleet } from '../integration/support.mjs';

export const STUB_BUS = path.join(PACKAGE_ROOT, 'test/fixtures/stub-bus.mjs');

/**
 * The release these tests were measured against. Others may differ, so a failure there may only mean that something has
 * changed. To see what, run them on whatever is installed with CODEX_SOMA_ANY_CODEX=1.
 */
const TESTED = '0.174.';
const anyCodex = process.env.CODEX_SOMA_ANY_CODEX === '1';

const which = spawnSync('/bin/sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim();
const version = which ? spawnSync(which, ['--version'], { encoding: 'utf8' }).stdout.trim() : '';
/** Absolute path of the real binary, or '' when it is not installed. */
export const CODEX = which;
/** For `test(name, needsCodex, fn)`. */
export const needsCodex = {
  skip: !which ? 'codex is not installed' : !anyCodex && !version.includes(TESTED) && `${version} is not ${TESTED}x, for which these tests were written. CODEX_SOMA_ANY_CODEX=1 runs them anyway`,
};
if (needsCodex.skip) console.error(`contract tests skipped: ${needsCodex.skip}`);
else if (!version.includes(TESTED)) console.error(`contract tests on ${version}, not ${TESTED}x: a failure shows what has changed`);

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

/** For commands whose success is the question: the answer is `yes` or `no`. */
export const works = (command) => `( ${command}\n) >/dev/null 2>&1 && echo yes || echo no`;
/** Opens a file without reading from it. */
export const opens = (file) => works(`exec 3< "${file}"`);

/** Those of `commands` that work outside every sandbox. What works here and not for a lead was stopped by its sandbox. */
export async function outside(commands, { cwd, env }) {
  const names = Object.keys(commands);
  const runs = await Promise.all(names.map((name) => start('/bin/sh', ['-c', commands[name]], { cwd, env }).ended));
  return names.filter((_, i) => runs[i].stdout.trim() === 'yes');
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

let fleets = 0;
/**
 * A fleet like that of the integration tests, but with the real codex. Its `codex` is a wrapper that puts the
 * provider's flags, and `flags`, behind the runner's own, and then becomes the real binary: pids, signals, sandbox and
 * rollouts are the real ones. `replies` is the script of the model for the whole fleet, across leads and turns.
 * Adds to the fleet:
 *   requests()   the bodies codex sent       outputs()   what the model saw of its commands and tools, in order
 *   argvs()      the command lines of `codex exec`, as the runner wrote them
 */
export function realFleet(t, provider, { replies, flags = [], config = {}, ...options }) {
  fleets += 1;
  const name = `fleet${fleets}`;
  provider.script(name, replies);
  const quote = (word) => `'${word.replaceAll("'", "'\\''")}'`;
  let log;
  const fleet = createFleet(t, {
    ...options,
    // The built-in model list of 0.174 has no gpt-6.3-astra; without a login codex would give it other tools.
    config: { lead: { model: 'gpt-6-luna', effort: 'low' }, orch: { model: 'gpt-6-luna', effort: 'low', tokens: 3_000_000 }, ...config },
    install(world) {
      log = path.join(world.dir, 'argv');
      fs.mkdirSync(log);
      fs.writeFileSync(path.join(world.bin, 'codex'), [
        '#!/bin/sh',
        `[ "$1" = exec ] || exec ${quote(CODEX)} "$@"`,
        `printf '%s\\0' "$@" > ${quote(log)}/$$`,
        'left=$#',
        'while [ "$left" -gt 0 ]; do',
        '  word=$1; shift; left=$((left - 1))',
        `  [ "$word" = -- ] && set -- "$@" ${[...provider.flags(name), ...flags].map(quote).join(' ')}`,
        '  set -- "$@" "$word"',
        'done',
        `exec ${quote(CODEX)} "$@"`, '',
      ].join('\n'), { mode: 0o755 });
      return { log: () => [], assertClean() {} };
    },
  });
  fleet.name = name;
  fleet.requests = () => provider.requests(name);
  fleet.outputs = () => toolOutputs(fleet.requests().at(-1));
  fleet.argvs = () => fs.readdirSync(log).map((file) => path.join(log, file)).sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
    .map((file) => fs.readFileSync(file, 'utf8').split('\0').slice(0, -1));
  return fleet;
}

/** The values of `-c` in a command line. */
export const overrides = (argv) => argv.flatMap((word, i) => (argv[i - 1] === '-c' ? [word] : []));

/** Asks `codex app-server` one question over stdio. It drops what it is doing when stdin closes, so wait for the answer. */
export async function askAppServer(method, params, { env, cwd }) {
  const run = start(CODEX, ['app-server', '--listen', 'stdio://'], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  for (const message of [
    { id: 0, method: 'initialize', params: { clientInfo: { name: 'test', version: '0' }, capabilities: { experimentalApi: true } } },
    { method: 'initialized' }, { id: 1, method, params },
  ]) run.child.stdin.write(`${JSON.stringify(message)}\n`);
  try {
    return (await waitFor(() => run.events.find((message) => message.id === 1), { what: `codex app-server to answer ${method}` })).result;
  } finally {
    run.child.kill();
  }
}
