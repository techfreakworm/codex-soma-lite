// Where everything lives. Every path of the state layout comes from here, so no module builds one itself.
import { lstatSync, mkdirSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

/** An expected refusal or a broken state, told apart by `code`. */
export class SomaError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'SomaError';
    this.code = code;
  }
}

const ID = /^[a-z][a-z0-9-]{0,63}$/;
const RESERVED = new Set(['orch', 'watchdog', 'fleet']);
// A repo key becomes one folder name: no separator, no leading dot or dash, so it can be neither `..` nor an option.
const REPO_KEY = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A task id names a branch, a tmux session, an event stream and two folders, so only plain names pass. */
export const isValidId = (id) => typeof id === 'string' && ID.test(id) && !RESERVED.has(id);

export const isValidRepoKey = (key) => typeof key === 'string' && REPO_KEY.test(key);

const badName = (what, value) => new SomaError('E_BAD_ID', `${JSON.stringify(value) ?? String(value)} is not a valid ${what}`);

function absolute(home) {
  // Resolving a relative root would give each process its own state, locks included, depending on where it was started.
  if (typeof home !== 'string' || !isAbsolute(home)) {
    throw new SomaError(
      'E_HOME_RELATIVE',
      `CODEX_SOMA_HOME must be an absolute path, got ${JSON.stringify(home)}. A quoted "~" is not expanded by the shell; spell the path out.`,
    );
  }
  return resolve(home);
}

/** `path` without symbolic links, as far as it exists. */
export function realPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return join(realPath(dirname(path)), basename(path));
  }
}

/**
 * The state root: `CODEX_SOMA_HOME`, or `~/.codex-soma` when that is unset or empty. It is the real place, because codex starts
 * no sandbox for a lead when a path that it may write goes through a link.
 */
export function resolveHome(env) {
  const home = realPath(absolute(env.CODEX_SOMA_HOME || join(env.HOME || homedir(), '.codex-soma')));
  const look = (path) => lstatSync(path, { throwIfNoEntry: false }) ?? null;
  let nearest = home;
  while (look(nearest) === null) nearest = dirname(nearest);
  if (look(nearest).isSymbolicLink()) {
    throw new SomaError('E_ENV', `the state folder can't be reached: ${nearest} is a link to ${readlinkSync(nearest)}, which leads nowhere. If that is on another disk, connect it first.`);
  }
  return home;
}

export function paths(root) {
  const home = absolute(root);
  const at = (...parts) => join(home, ...parts);
  const stream = (name, ext) => {
    if (name !== 'fleet' && !isValidId(name)) throw badName('event stream', name);
    return at('events', `${name}.${ext}`);
  };
  const agentFiles = (dir) => ({
    dir,
    task: join(dir, 'task.json'),
    instructions: join(dir, 'instructions.md'),
    runner: join(dir, 'runner.json'),
    runnerLock: join(dir, 'runner.lock'),
    usage: join(dir, 'usage.json'),
    mailbox: join(dir, 'mailbox.ndjson'),
    mailboxLock: join(dir, 'mailbox.lock'),
    delivered: join(dir, 'delivered.json'),
    turns: join(dir, 'turns.jsonl'),
    stderr: join(dir, 'stderr.log'),
    gate: join(dir, 'gate.json'),
    gateLock: join(dir, 'gate.lock'),
    tree: join(dir, 'tree.json'),
    setupFiles: join(dir, 'setup-files.json'),
    aside: join(dir, 'aside'),
    budgetTripped: join(dir, 'BUDGET_TRIPPED'),
    stop: join(dir, 'STOP'),
    tmp: join(dir, 'tmp'),
  });
  return {
    home,
    config: at('codex-soma.json'),
    fleet: at('state', 'fleet.json'),
    fleetLock: at('state', 'fleet.lock'),
    lease: at('state', 'orch.lease'),
    queuePaused: at('state', 'queue.paused'),
    halt: at('state', 'halted.json'), // from `down --all` until the next start: whatever is just starting ends again
    backpressure: at('state', 'backpressure.json'),
    watchdog: at('state', 'watchdog.json'),
    watchdogLock: at('state', 'watchdog.lock'),
    cursors: at('state', 'cursors.json'),
    cursorsLock: at('state', 'cursors.lock'),
    eventsDir: at('events'),
    leadsDir: at('leads'),
    stream: (name) => stream(name, 'ndjson'),
    streamLock: (name) => stream(name, 'lock'),
    worktree(repo, id) {
      if (!isValidRepoKey(repo)) throw badName('repo key', repo);
      if (!isValidId(id)) throw badName('task id', id);
      return at('worktrees', repo, id);
    },
    log(name) {
      if (typeof name !== 'string' || !ID.test(name)) throw badName('log name', name);
      return at('logs', `${name}.log`);
    },
    setupLog(id) {
      if (!isValidId(id)) throw badName('task id', id);
      return at('logs', `${id}.setup.log`);
    },
    digest(day) {
      if (typeof day !== 'string' || !DAY.test(day)) throw badName('digest day (YYYY-MM-DD)', day);
      return at('digests', `${day}.md`);
    },
    lead(id) {
      if (!isValidId(id)) throw badName('task id', id);
      return agentFiles(at('leads', id));
    },
    /** The headless orchestrator keeps the same files as a lead. */
    orch: agentFiles(at('orch')),
  };
}

/** Create the state folders. The root is private: it holds briefs, transcripts and mail. */
export function ensureTree(home) {
  const p = paths(home);
  mkdirSync(p.home, { recursive: true, mode: 0o700 });
  for (const dir of ['state', 'events', 'leads', 'orch', 'worktrees', 'logs', 'digests']) mkdirSync(join(p.home, dir), { recursive: true });
  return p;
}
