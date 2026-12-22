// Shared test support: throwaway homes, guarded tmux sockets, a git repo factory and waitFor.
//
// Importing this file points process.env at a throwaway "world" (state root, CODEX_HOME, HOME, tmux socket). node:test
// runs each test file in its own process, so every file gets its own world, and code that falls back to process.env
// can't reach the operator's real fleet, login or tmux server. The world is removed when the process ends.
//
//   import { world, createRepo, waitFor } from '../helpers.mjs';
//   const repo = createRepo(world, { files: { 'a.txt': 'a\n' } });
//
//   CODEX_SOMA_TEST_KEEP=1   keep the worlds and print where they are
//   CODEX_SOMA_TEST_TMP=DIR  create them under DIR instead of the system's temp folder
//   CODEX_SOMA_ANY_CODEX=1   run the contract tests on whatever codex is installed
//   CODEX_SOMA_NET_TESTS=1   run the one contract test that needs the real internet
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const CLI = path.join(PACKAGE_ROOT, 'bin/codex-soma.mjs');
export const BUS = path.join(PACKAGE_ROOT, 'bin/codex-soma-bus.mjs');
export const FAKE_CODEX = path.join(PACKAGE_ROOT, 'test/fixtures/fake-codex.mjs');

/** The operator's home, read from the user database: $HOME is one of the values the tests replace. */
export const REAL_HOME = os.userInfo().homedir;

const ORIGINAL_PATH = process.env.PATH ?? '/usr/bin:/bin';
const FORBIDDEN_DIRS = ['.codex-soma', '.codex', '.soma'].map((name) => path.join(REAL_HOME, name));
/** Every throwaway tmux socket starts like this. Real fleets and people's own servers have other names. */
const SOCKET_PREFIX = 'cslt-';

// ---------------------------------------------------------------------------------------------------------------- guard

/** Where a path really points: symlinks resolved for as much of it as exists. */
function resolveReal(target) {
  let head = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail);
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.join(head, ...tail);
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

const isInside = (child, parent) => {
  // Case-insensitive on purpose: the default macOS file system is.
  const [c, p] = [child.toLowerCase(), parent.toLowerCase()];
  return c === p || c.startsWith(p + path.sep);
};

/** Throws if `target` is, or lies inside, the operator's ~/.codex-soma, ~/.codex or ~/.soma. */
export function assertSafePath(target, name = 'path') {
  if (typeof target !== 'string' || !path.isAbsolute(target)) {
    throw new Error(`test guard: ${name} must be an absolute path, got ${JSON.stringify(target)}`);
  }
  for (const dir of FORBIDDEN_DIRS) {
    for (const seen of [path.resolve(target), resolveReal(target)]) {
      if (isInside(seen, dir) || isInside(seen, resolveReal(dir))) {
        throw new Error(`test guard: ${name} resolves to ${seen}, inside the operator's real ${dir}`);
      }
    }
  }
  return target;
}

/** Throws unless `name` is a throwaway tmux socket: not that of a real fleet, and not tmux's default one. */
export function assertSafeSocket(name) {
  if (typeof name !== 'string' || !name.startsWith(SOCKET_PREFIX) || name.includes('/')) {
    throw new Error(`test guard: ${JSON.stringify(name)} is not a throwaway tmux socket`);
  }
  return name;
}

/** Checks an environment the way the product would read it, defaults included. Returns it, so it can wrap a spawn. */
export function assertSafeEnv(env) {
  const home = env.HOME ?? REAL_HOME;
  assertSafePath(env.CODEX_SOMA_HOME ?? path.join(home, '.codex-soma'), 'CODEX_SOMA_HOME');
  assertSafePath(env.CODEX_HOME ?? path.join(home, '.codex'), 'CODEX_HOME');
  assertSafeSocket(env.CODEX_SOMA_TMUX_SOCKET ?? 'codex_soma');
  if (env.HOME !== undefined && resolveReal(env.HOME) === resolveReal(REAL_HOME)) {
    throw new Error(`test guard: HOME is the operator's real home ${REAL_HOME}`);
  }
  return env;
}

// ----------------------------------------------------------------------------------------------------------- processes

export const hasTmux = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;
/** For `test(name, needsTmux, fn)`: skips when tmux is missing. */
export const needsTmux = { skip: hasTmux ? false : 'tmux is not installed' };

const ownSockets = new Set();
const assertOwnSocket = (socket) => {
  if (!ownSockets.has(assertSafeSocket(socket))) throw new Error(`test guard: ${socket} was not made by this process`);
};

/** A tmux socket name no other test and no real fleet uses. */
export function uniqueSocket() {
  const name = assertSafeSocket(`${SOCKET_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`);
  ownSockets.add(name);
  return name;
}

/** Runs tmux on a socket this process made. Returns {status, stdout, stderr}. */
export function tmux(socket, ...args) {
  assertOwnSocket(socket);
  const run = spawnSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', timeout: 10_000 });
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
}

/** Kills the tmux server behind a socket this process made, and nothing else. */
export function killTmux(socket) {
  assertOwnSocket(socket);
  if (!hasTmux) return;
  tmux(socket, 'kill-server');
  const file = path.join(process.env.TMUX_TMPDIR ?? '/tmp', `tmux-${process.getuid()}`, socket);
  fs.rmSync(file, { force: true });
}

/** Processes started with `needle` (a throwaway path) in their arguments or environment: [{pid, command}]. */
export function processesOf(needle) {
  assertSafePath(needle, 'process filter');
  const args = process.platform === 'darwin' ? ['-AEww', '-o', 'pid=,command='] : ['axeww', '-o', 'pid=,args='];
  const listing = spawnSync('ps', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).stdout ?? '';
  return listing.split('\n').flatMap((line) => {
    const found = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!found || Number(found[1]) === process.pid || !found[2].includes(needle)) return [];
    return [{ pid: Number(found[1]), command: found[2] }];
  });
}

/** True while a process with this pid exists. */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// -------------------------------------------------------------------------------------------------------------- worlds

function scratchBase() {
  const base = process.env.CODEX_SOMA_TEST_TMP ?? path.join(os.tmpdir(), 'codex-soma-lite');
  fs.mkdirSync(base, { recursive: true });
  return fs.realpathSync(base);
}

const worlds = new Set();

/**
 * One throwaway world. Every path is real (no symlinks) and exists.
 *   dir        parent of everything below
 *   home       CODEX_SOMA_HOME      codexHome  CODEX_HOME        userHome  HOME, with its own .gitconfig
 *   tmp        TMPDIR               bin        first on PATH     socket    CODEX_SOMA_TMUX_SOCKET
 *              `linger NAME` in it runs until it is killed. Use it, not `sleep`, for a command that must not survive:
 *              macOS hides the environment of its own programs, so nobody could tell whose `sleep` it is
 *   env        the complete environment for a child process: nothing of the caller's leaks in
 *   toasts()   the desktop notifications somebody tried to show, as [title, body]: none ever reaches the screen
 *   cleanup()  kills this world's tmux server and leftover processes, then deletes `dir`
 * With `t`, the world is cleaned up when that test ends; otherwise when the process does.
 */
export function createWorld({ t, label = 'world' } = {}) {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'world';
  const dir = fs.mkdtempSync(path.join(scratchBase(), `${slug}-`));
  const at = (name) => {
    const sub = path.join(dir, name);
    fs.mkdirSync(sub, { recursive: true });
    return sub;
  };
  const world = {
    dir, home: at('state'), codexHome: at('codex-home'), userHome: at('user-home'), tmp: at('tmp'), bin: at('bin'),
    socket: uniqueSocket(),
  };
  fs.writeFileSync(path.join(world.userHome, '.gitconfig'), [
    '[user]', '\tname = Test Operator', '\temail = operator@example.invalid', '[commit]', '\tgpgsign = false',
    '[init]', '\tdefaultBranch = main', '[gc]', '\tauto = 0', '[maintenance]', '\tauto = false', '',
  ].join('\n'));
  const toastLog = path.join(dir, 'toasts.ndjson');
  for (const program of ['osascript', 'notify-send']) {
    fs.writeFileSync(path.join(world.bin, program), [
      '#!/usr/bin/env node',
      `import('node:fs').then((fs) => fs.appendFileSync(${JSON.stringify(toastLog)}, JSON.stringify(process.argv.slice(-2)) + '\\n'));`, '',
    ].join('\n'), { mode: 0o755 });
  }
  fs.writeFileSync(path.join(world.bin, 'linger'), '#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n', { mode: 0o755 });
  world.toasts = () => (fs.existsSync(toastLog) ? fs.readFileSync(toastLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  const user = os.userInfo().username;
  world.env = assertSafeEnv({
    HOME: world.userHome,
    PATH: [world.bin, path.dirname(process.execPath), ORIGINAL_PATH].join(path.delimiter),
    SHELL: process.env.SHELL ?? '/bin/sh', USER: user, LOGNAME: user, LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
    TMPDIR: world.tmp,
    CODEX_HOME: world.codexHome, CODEX_SOMA_HOME: world.home, CODEX_SOMA_TMUX_SOCKET: world.socket,
  });
  world.cleanup = () => {
    if (!worlds.delete(world)) return;
    for (let round = 0; round < 5; round += 1) {
      const left = processesOf(world.dir);
      if (left.length === 0) break;
      for (const { pid } of left) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ }
      }
      spawnSync('sleep', ['0.05']);
    }
    killTmux(world.socket); // last, because a watchdog that is still alive would start a new server
    if (process.env.CODEX_SOMA_TEST_KEEP) console.error(`kept test world ${world.dir}`);
    else fs.rmSync(world.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  worlds.add(world);
  t?.after(world.cleanup);
  return world;
}

// --------------------------------------------------------------------------------------------------------- git and wait

/** The caller's environment without the GIT_* variables a git hook would leave behind. */
const gitEnv = (home) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  HOME: home, GIT_TERMINAL_PROMPT: '0',
});

/**
 * A git repository with one commit: {dir, branch, head, git(...args), commit(files, message), signingKey}.
 * It has its own user and signs nothing, whatever the machine's git config says. `sign: true` makes a temporary ssh key
 * and signs every commit with it, in worktrees too, so `%G?` reads `G`.
 */
export function createRepo(world, { name = 'repo', branch = 'main', files = { 'README.md': '# fixture\n' }, sign = false } = {}) {
  const dir = assertSafePath(path.join(world.dir, name), 'repo');
  fs.mkdirSync(dir, { recursive: true });
  const git = (...args) => {
    const run = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv(world.userHome) });
    if (run.status !== 0) throw new Error(`git ${args.join(' ')} exited ${run.status}: ${run.stderr.trim()}`);
    return run.stdout.trimEnd();
  };
  git('init', '--quiet', '--initial-branch', branch);
  git('config', 'user.name', 'Test Operator');
  git('config', 'user.email', 'operator@example.invalid');
  git('config', 'commit.gpgsign', String(sign));
  let signingKey = null;
  if (sign) {
    signingKey = path.join(world.dir, `${name}-signing-key`);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test key', '-f', signingKey]);
    const signers = path.join(world.dir, `${name}-allowed-signers`);
    fs.writeFileSync(signers, `operator@example.invalid ${fs.readFileSync(`${signingKey}.pub`, 'utf8')}`);
    git('config', 'gpg.format', 'ssh');
    git('config', 'user.signingkey', signingKey);
    git('config', 'gpg.ssh.allowedSignersFile', signers);
  }
  const commit = (changes, message) => {
    for (const [file, text] of Object.entries(changes)) {
      const target = path.join(dir, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
      git('add', '--', file);
    }
    git('commit', '--quiet', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const head = commit(files, 'chore: fixture');
  return { dir, branch, head, git, commit, signingKey };
}

/**
 * Puts test/fixtures/fake-codex.mjs first on this world's PATH as `codex`, playing `script` (the format is described
 * there). Returns a controller:
 *   script(next)              replaces the script; turns already played stay played
 *   log(type)                 everything it logged, or only entries of one type, oldest first
 *   invocations(filter)       its `invocation` entries, e.g. invocations({ command: 'resume', lead: 'a' })
 *   toolCalls(lead, tool)     bus calls with their arguments and replies
 *   release(name)             lets a turn go on that waits at { hold: name }
 *   assertClean()             throws if it refused a command line, ran out of script or crashed
 */
export function installFakeCodex(world, script = {}) {
  const dir = path.join(world.dir, 'fake-codex');
  fs.mkdirSync(path.join(dir, 'released'), { recursive: true });
  const setScript = (next) => {
    fs.writeFileSync(path.join(dir, 'script.next'), JSON.stringify(next));
    fs.renameSync(path.join(dir, 'script.next'), path.join(dir, 'script.json'));
  };
  setScript(script);
  fs.writeFileSync(path.join(world.bin, 'codex'), [
    '#!/usr/bin/env node', `process.env.FAKE_CODEX_DIR = ${JSON.stringify(dir)};`,
    `import(${JSON.stringify(pathToFileURL(FAKE_CODEX).href)}).then((fake) => fake.main());`, '',
  ].join('\n'), { mode: 0o755 });
  const log = (type) => {
    const file = path.join(dir, 'log.ndjson');
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return type ? lines.filter((entry) => entry.type === type) : lines;
  };
  return {
    dir, script: setScript, log,
    invocations: (filter = {}) => log('invocation').filter((entry) => Object.entries(filter).every(([key, value]) => entry[key] === value)),
    toolCalls: (lead, tool) => log('tool').filter((entry) => entry.lead === lead && (!tool || entry.tool === tool)),
    release: (name) => fs.writeFileSync(path.join(dir, 'released', name), ''),
    assertClean() {
      const bad = log().filter((entry) => entry.refused || entry.type === 'unscripted' || entry.type === 'crash');
      if (bad.length > 0) throw new Error(`fake-codex: ${bad.map((entry) => entry.refused ?? entry.error ?? `turn ${entry.turn} of ${entry.lead} has no script; prompt: ${entry.prompt}`).join('\n')}`);
    },
  };
}

export const sleep = (ms) => delay(ms);

/**
 * Polls `predicate` (sync or async) until it returns something truthy, and returns that. A predicate that throws counts
 * as "not yet". On timeout it throws, naming `what` (a string, or a function that describes the state it got stuck in).
 */
export async function waitFor(predicate, { timeout = 10_000, interval = 50, what = 'the condition' } = {}) {
  const deadline = Date.now() + timeout;
  let failure = null;
  for (;;) {
    try {
      const value = await predicate();
      if (value) return value;
      failure = null;
    } catch (error) {
      failure = error;
    }
    if (Date.now() >= deadline) break;
    await delay(Math.min(interval, Math.max(1, deadline - Date.now())));
  }
  const stuck = typeof what === 'function' ? await what() : what;
  throw new Error(`timed out after ${timeout} ms waiting for ${stuck}${failure ? ` (last error: ${failure.message})` : ''}`);
}

// ----------------------------------------------------------------------------------------------- this process's own world

/** The world of this test file. process.env already points at it. */
export const world = createWorld({ label: path.basename(process.argv[1] ?? 'tests').replace(/(\.test)?\.mjs$/, '') });
const SWITCHES = /^CODEX_SOMA_(TEST_\w+|ANY_CODEX|NET_TESTS)$/;
for (const name of Object.keys(process.env)) {
  if (/^(CODEX|GIT_|TMUX|SOMA)/.test(name) && !SWITCHES.test(name)) delete process.env[name];
}
Object.assign(process.env, world.env);

const cleanupAll = () => { for (const each of [...worlds]) each.cleanup(); };
process.on('exit', cleanupAll);
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => { cleanupAll(); process.exit(code); }); // not `once`, or a second signal ends us while we tidy up
}
