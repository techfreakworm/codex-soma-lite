// Everything that knows how to talk to the codex binary: its arguments, its event stream, its failures, its processes.
// docs/plan.md §4.1 and §4.6 say why each switch and each failure text is here.
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readlinkSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { needDeps, realDeps, sameStart } from './fsutil.mjs';
import { SomaError } from './paths.mjs';

// ---------------------------------------------------------------------------------------------------------------- toml

/** A TOML basic string. JSON's escapes are valid TOML, except that TOML also forbids DEL and half surrogate pairs. */
export const tomlString = (text) => JSON.stringify(String(text).toWellFormed()).replaceAll('\u007f', '\\u007f').replaceAll('\ufffd', '\\ufffd');

/** A value for `codex -c key=value`. Tables are written inline, because codex splits a dotted key at every dot. */
export function tomlValue(value) {
  if (typeof value === 'string') return tomlString(value);
  if (typeof value === 'boolean' || Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(',')}]`;
  if (value && typeof value === 'object') {
    const key = (name) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : tomlString(name));
    return `{${Object.entries(value).map(([name, each]) => `${key(name)}=${tomlValue(each)}`).join(',')}}`;
  }
  throw new SomaError('E_BAD_ARGUMENT', `${value} cannot be written as TOML`);
}

// ----------------------------------------------------------------------------------------------------------- arguments

const THREAD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const isThreadId = (id) => typeof id === 'string' && THREAD_ID.test(id);

const set = (key, value) => ['-c', `${key}=${tomlValue(value)}`];

// Connectors and plugins reach the network and the desktop from outside the sandbox; goals would start turns the runner
// doesn't know of; sleeping inside a turn is for leads that don't end it; without the last one codex waits for a lost
// network forever instead of telling us.
const SWITCHED_OFF = ['apps', 'plugins', 'goals', 'image_generation', 'sleep_tool', 'unbounded_connection_retries'];

/**
 * Git settings for a lead's shell. Its git must not tidy up the operator's repository, talk to a daemon that it can't reach, or
 * ask for a key that it can't read: commits are signed after the checks.
 */
const GIT_SETTINGS = { 'gc.auto': '0', 'maintenance.auto': 'false', 'core.fsmonitor': 'false', 'commit.gpgsign': 'false', 'tag.gpgsign': 'false' };
const gitSettings = Object.fromEntries([
  ['GIT_CONFIG_COUNT', String(Object.keys(GIT_SETTINGS).length)],
  ...Object.entries(GIT_SETTINGS).flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]),
]);

/**
 * Codex ignores the hosts of a profile unless its proxy is on, and then lets everything out, sockets on this machine included.
 * So a profile either has no network, or one that is limited to named hosts, and then the proxy comes with it.
 */
function proxyFor({ network }) {
  if (network === undefined) return [];
  const hosts = Object.keys(network.domains ?? {});
  if (network.enabled !== true || network.mode !== 'limited' || hosts.length === 0 || hosts.includes('*')) {
    throw new SomaError('E_PROFILE', 'a lead gets a network only in the limited mode, and only for hosts that are named');
  }
  return ['--enable', 'network_proxy'];
}

function baseArgv({ threadId, model, effort, profile, webSearch = false, instructions, bus }) {
  if (threadId !== undefined && threadId !== null && !isThreadId(threadId)) {
    // Codex takes anything else for a thread *name*, finds none, and starts an empty thread with exit code 0.
    throw new SomaError('E_THREAD_ID', `${JSON.stringify(threadId)} is not a thread id`);
  }
  return [
    'exec', ...(threadId ? ['resume', threadId] : []), '--json', '--ignore-user-config', '--ignore-rules',
    ...SWITCHED_OFF.flatMap((feature) => ['--disable', feature]),
    ...proxyFor(profile),
    '-m', model, ...set('model_reasoning_effort', effort),
    ...set('approval_policy', 'never'),
    ...set('allow_login_shell', false), ...set('agents.enabled', false),
    ...set('web_search', webSearch ? 'live' : 'disabled'), ...set('skills.include_instructions', false),
    // Our tools are offered like any other. Otherwise the model is only told that a server exists, and has to look them up.
    ...set('features.code_mode.direct_only_tool_namespaces', ['mcp__codex_soma']),
    ...set('tools.experimental_request_user_input.enabled', false), // nobody sees a question that is asked this way
    ...set('mcp_servers.codex_soma', {
      command: bus.node, args: [bus.script], env: bus.env,
      // Without `required`, a bus that is broken or slow to start is skipped silently and nobody hears the lead.
      required: true, startup_timeout_sec: 20, tool_timeout_sec: 120, default_tools_approval_mode: 'approve',
    }),
    ...set('developer_instructions', instructions),
    ...set('default_permissions', 'soma'), ...set('permissions.soma', profile),
  ];
}

/**
 * Where huggingface_hub looks for a login: a file that isn't there. The real one is closed to leads, and the library takes only
 * "there is none" for an answer. On anything else it ends, also when all that it needs is on this disk.
 */
const noLogin = (tmp) => ({ HF_TOKEN_PATH: `${tmp}/no-huggingface-login` });

/** Arguments for one turn of a lead: a new thread, or the next message on `threadId`. `shell` is from its limits. */
export const leadArgv = ({ tmp, prompt, shell, ...base }) => [
  ...baseArgv(base),
  // zsh writes here-documents to $TMPPREFIX, which is /tmp/zsh unless we say otherwise.
  // npm keeps its cache in the home, where a lead can't write. It needs one as soon as it can fetch something.
  // Codex leaves out what has a name like a secret, such as HF_TOKEN_PATH, unless it is set here.
  ...set('shell_environment_policy.set', { TMPPREFIX: `${tmp}/zsh`, ...noLogin(tmp), ...gitSettings, ...(base.profile.network && { npm_config_cache: `${tmp}/npm` }), ...shell }),
  '--', prompt,
];

/** Arguments for one turn of the headless orchestrator. It reads, and acts only through the bus. */
export const orchArgv = ({ prompt, shell = {}, ...base }) => [
  ...baseArgv(base), ...(Object.keys(shell).length > 0 ? set('shell_environment_policy.set', shell) : []), '--skip-git-repo-check', '--', prompt,
];

const PASSED_ON = ['HOME', 'PATH', 'SHELL', 'USER', 'LOGNAME', 'LANG', 'TERM', 'CODEX_HOME'];

/** Those of the variables that are set, and not to nothing. */
export const pick = (env, names) => Object.fromEntries(names.filter((name) => env[name]).map((name) => [name, env[name]]));

/** The environment codex and its commands get. Nothing else of the caller's comes along, so no exported secret does. */
export function leadEnv(env, { tmp }) {
  const kept = pick(env, PASSED_ON);
  if (!kept.PATH) throw new SomaError('E_ENV', 'PATH is not set, so codex could not be started');
  return { ...kept, TERM: kept.TERM ?? 'dumb', TMPDIR: tmp, ...noLogin(tmp) };
}

// -------------------------------------------------------------------------------------------------------------- events

/** One line of `codex exec --json`, reduced to what we use. Anything that is not an event gives null. */
export function parseEvent(line) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof event?.type !== 'string') return null;
  switch (event.type) {
    case 'thread.started': return { kind: 'thread', threadId: event.thread_id };
    case 'turn.completed': return { kind: 'completed', usage: event.usage ?? {} };
    case 'turn.failed': return { kind: 'failed', message: event.error?.message ?? 'no reason given' };
    case 'error': return { kind: 'notice', message: event.message ?? '' }; // retries come as errors too, so never fatal
    case 'item.started': case 'item.updated': case 'item.completed':
      return { kind: 'item', phase: event.type.slice(5), item: event.item ?? {} };
    default: return { kind: 'other', type: event.type };
  }
}

/** Text a lead or a file produced must not be able to steer the operator's terminal. */
// eslint-disable-next-line no-control-regex
export const plain = (text) => String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const tail = (text, lines) => text.trimEnd().split('\n').slice(-lines).map((each) => `  ${clip(each, 200)}`).join('\n');
const count = (n = 0) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** `/bin/zsh -c "npm test"` → `npm test`. */
const unwrapped = (command = '') => {
  const shell = command.match(/^\S*\/(?:zsh|bash|sh) -l?c (['"])([\s\S]*)\1$/);
  return shell ? shell[2].replaceAll('\\"', '"') : command;
};

function renderItem(phase, item) {
  switch (item.type) {
    case 'agent_message': return phase === 'completed' ? plain(item.text ?? '') : null;
    case 'command_execution': {
      if (phase === 'started') return `$ ${clip(plain(unwrapped(item.command)), 400)}`;
      if (phase !== 'completed' || item.exit_code === 0) return null;
      const why = Number.isInteger(item.exit_code) ? `exit ${item.exit_code}` : item.status ?? 'did not finish';
      return `  ${why}\n${tail(plain(item.aggregated_output ?? ''), 8)}`.trimEnd();
    }
    case 'mcp_tool_call': {
      if (phase !== 'completed') return null;
      const kind = typeof item.arguments?.type === 'string' ? ` ${item.arguments.type}` : '';
      const failed = item.status === 'failed' ? `: ${clip(plain(item.error?.message ?? 'failed'), 300)}` : '';
      return plain(`· ${item.tool}${kind}`) + failed;
    }
    case 'file_change': return phase === 'completed' ? plain(`± ${(item.changes ?? []).map((change) => change.path).join(', ')}`) : null;
    default: return null;
  }
}

/** A line or two for the pane, or null for events nobody needs to see. */
export function renderEvent(event) {
  switch (event?.kind) {
    case 'thread': return `── thread ${plain(event.threadId)}`;
    case 'completed': {
      const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = event.usage;
      return `── turn ended; this thread so far: ${count(input)} in (${count(cached)} cached), ${count(output)} out`;
    }
    case 'failed': return `!! turn failed: ${plain(event.message)}`;
    case 'notice': return `!  ${plain(event.message)}`;
    case 'item': return renderItem(event.phase, event.item);
    default: return null;
  }
}

// ------------------------------------------------------------------------------------------------------------ failures

// First match wins. The first four come from stderr, before there is a turn that could fail.
const STDERR_CLASSES = [
  ['thread', /no rollout found for thread id/],
  ['thread-busy', /already has an active writer/],
  ['bus', /required MCP servers failed to initialize/],
];
const TURN_CLASSES = [
  ['usage-limit', /hit your usage limit/i],
  ['auth', /401 Unauthorized|(?:sign|log) ?in again/i],
  ['network', /Connection failed|error sending request/i],
];

const FULL = 95; // per cent; the numbers can be a little behind

/**
 * When every full rate-limit window has reset, or `fallbackMs` from now when none is full. The numbers are then too old to
 * explain the limit, and the other window may have a week to go.
 */
function limitReset(rate, now, fallbackMs) {
  const full = [rate?.primary, rate?.secondary].filter((window) => window && window.used_percent >= FULL && window.resets_at_s * 1000 > now);
  return full.length > 0 ? Math.max(...full.map((window) => window.resets_at_s * 1000)) : now + fallbackMs;
}

/**
 * Why a codex run did not end well: {class, message, until?}, or null when it ended normally. Ending normally says
 * nothing about the task: codex exits 0 even when every step in it failed. Ask only about runs we did not stop.
 */
export function classifyFailure({ exitCode, signal = null, failedMessage = null, stderr = '', sawThread = false, rate = null, now, fallbackMs = 1_800_000 }) {
  const said = clip((failedMessage ?? stderr.trim().split('\n').at(-1)) || `exit ${exitCode ?? signal}`, 600);
  const as = (name, extra = {}) => ({ class: name, message: said, ...extra });
  for (const [name, text] of STDERR_CLASSES) if (text.test(stderr)) return as(name);
  if (failedMessage !== null) {
    const known = TURN_CLASSES.find(([, text]) => text.test(failedMessage))?.[0] ?? 'transient';
    return as(known, known === 'usage-limit' ? { until: limitReset(rate, now, fallbackMs) } : {});
  }
  if (signal || exitCode === 101) return as('crash'); // 101: codex panicked
  if (exitCode === 0) return null;
  return as(exitCode === 2 || !sawThread ? 'config' : 'transient');
}

// ----------------------------------------------------------------------------------------------------------- processes

const execFileText = promisify(execFile);

/**
 * Where some processes work, and what they really run, as {pid: {cwd, program}}. The name in `ps` is only what a program was
 * started as. Processes that are gone are missing. When nobody could look, it rejects: that is not the same.
 */
async function whereabouts(pids) {
  if (pids.length === 0) return {};
  if (process.platform === 'linux') {
    return Object.fromEntries(pids.flatMap((pid) => {
      try {
        return [[pid, { cwd: readlinkSync(`/proc/${pid}/cwd`), program: readlinkSync(`/proc/${pid}/exe`) }]];
      } catch {
        return [];
      }
    }));
  }
  const { code, stdout, stderr, timedOut } = await run('/usr/sbin/lsof', ['-a', '-d', 'cwd,txt', '-Fpfn', '-p', pids.join(',')], { env: { LC_ALL: 'en_US.UTF-8' }, timeoutMs: 10_000 });
  if (code === null) throw new SomaError('E_PROCESS_UNREADABLE', `lsof ${timedOut ? 'took too long' : `failed: ${stderr.trim()}`}`); // it exits 1 when one of them is gone
  const found = {};
  let pid;
  let kind;
  for (const line of stdout.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) found[pid = value] = {};
    else if (line.startsWith('f')) kind = value;
    else if (line.startsWith('n')) found[pid][kind === 'cwd' ? 'cwd' : 'program'] ??= value; // the program comes before its libraries
  }
  return found;
}

export const processDeps = Object.freeze({
  ...realDeps,
  spawn,
  kill: (pid, signal) => process.kill(pid, signal),
  /** Every process as `pid ppid start uid program`, with the clock and language pinned so that the times can be compared. */
  ps: async () => (await execFileText('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,uid=,comm='], {
    env: { LC_ALL: 'C', TZ: 'UTC' }, maxBuffer: 16 * 1024 * 1024, timeout: 5000,
  })).stdout,
  whereabouts,
});

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+\w{3}\s+(\w{3})\s+(\d+)\s+([\d:]+)\s+(\d{4})(?:\s+(\d+)\s+(.*))?/;

async function processes(deps) {
  return (await deps.ps()).split('\n').flatMap((line) => {
    const seen = line.match(PS_LINE);
    if (!seen) return [];
    const [, pid, parent, month, day, time, year, uid, program = ''] = seen;
    return [{ pid: Number(pid), parent: Number(parent), start: Date.parse(`${day} ${month} ${year} ${time} UTC`), uid: Number(uid), program }];
  });
}

/** All processes below `root`, as [{pid, start}]. Codex gives each command its own group, so groups don't show this. */
export async function descendants(root, deps = processDeps) {
  needDeps(deps, ['ps'], 'descendants');
  const children = new Map();
  for (const { pid, parent, start } of await processes(deps)) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ pid, start });
  }
  const found = [];
  const open = [Number(root)];
  while (open.length > 0) {
    for (const child of children.get(open.shift()) ?? []) {
      found.push(child);
      open.push(child.pid);
    }
  }
  return found;
}

/**
 * Everything below `root` now, and what is left of the `known` ones, with everything below them, as [{pid, start}]. A program
 * that detaches itself gets another parent, so whoever wants to end it later has to remember it from before.
 */
export async function familyOf(root, known, deps = processDeps) {
  needDeps(deps, ['ps'], 'familyOf');
  const all = await processes(deps);
  const found = new Map();
  const open = all.filter(({ pid, parent, start }) => parent === root || known.some((one) => one.pid === pid && sameStart(one.start, start)));
  while (open.length > 0) {
    const { pid, start } = open.shift();
    if (found.has(pid)) continue;
    found.set(pid, { pid, start });
    open.push(...all.filter(({ parent }) => parent === pid));
  }
  return [...found.values()];
}

/** The pids of recorded processes that are still the same ones, and of everything below them. */
async function treeOf(recorded, deps) {
  const all = new Set();
  for (const { pid, start } of recorded) {
    const now = deps.pidStart(pid);
    if (now === null || !sameStart(now, start)) continue; // it is gone, or its pid belongs to somebody else
    all.add(pid);
    for (const child of await descendants(pid, deps)) all.add(child.pid);
  }
  return [...all];
}

function end(pids, deps) {
  for (const pid of pids) {
    try {
      deps.kill(pid, 'SIGKILL');
    } catch (e) {
      if (e.code !== 'ESRCH') throw e;
    }
  }
}

/** End recorded processes, as far as they are still the same, with everything below them. Returns the pids. */
export async function sweep(recorded, deps = processDeps) {
  needDeps(deps, ['ps', 'pidStart', 'kill'], 'sweep');
  const all = await treeOf(recorded, deps);
  end(all, deps);
  return all;
}

const isApp = (program = '') => program.includes('.app/');

/**
 * Processes without a parent that work in one of the `places`, which are the folders of a lead, and were started between
 * `since` and `until`, as [{pid, start}]. A command has a session of its own, so this is what it becomes when its codex dies.
 *
 * Whoever calls this is going to end them. So it leaves out what may be the operator's: every app, such as an editor that was
 * opened on the worktree. And it leaves out tmux, screen, zellij and everything above ourselves: such a server has no parent
 * either, and keeps the folder it was started from.
 */
export async function orphansIn(places, { since, until }, deps = processDeps) {
  needDeps(deps, ['ps', 'whereabouts', 'pid'], 'orphansIn');
  const roots = places.filter((dir) => existsSync(dir)).map((dir) => realpathSync(dir));
  if (roots.length === 0) return [];
  const all = await processes(deps);
  const parentOf = new Map(all.map(({ pid, parent }) => [pid, parent]));
  const above = new Set();
  for (let pid = deps.pid; pid > 1 && !above.has(pid); pid = parentOf.get(pid)) above.add(pid);
  const lost = all.filter(({ pid, parent, start, uid, program }) => parent === 1 && uid === process.getuid() && !above.has(pid)
    && !/^(tmux|screen|zellij)/i.test(basename(program)) && start >= since - 1000 && start <= until); // start times are whole seconds, so each looks a little earlier than it was
  if (lost.length === 0) return [];
  const about = await deps.whereabouts(lost.map(({ pid }) => pid));
  const isInside = (cwd) => roots.some((root) => cwd === root || cwd?.startsWith(`${root}/`));
  return lost.filter(({ pid, program }) => isInside(about[pid]?.cwd) && !isApp(about[pid].program) && !isApp(program)).map(({ pid, start }) => ({ pid, start }));
}

/**
 * End what a lead left running, once: the `known` processes, which are its own, and its orphans, each with everything below
 * them. Returns {pid, program, cwd} of all it ended, for the lead's log. Rejects when it could not look for orphans; the known
 * ones have ended by then.
 */
export async function endLeftovers({ known, places = [], since, until }, deps = processDeps) {
  const own = await treeOf(known, deps);
  const about = await deps.whereabouts(own).catch(() => ({}));
  end(own, deps);
  const lost = places.length > 0 ? await treeOf(await orphansIn(places, { since, until }, deps), deps) : [];
  const rest = lost.filter((pid) => !own.includes(pid));
  Object.assign(about, await deps.whereabouts(rest));
  const theirs = rest.filter((pid) => !isApp(about[pid]?.program));
  end(theirs, deps);
  return [...own, ...theirs].map((pid) => ({ pid, program: about[pid]?.program ?? 'unknown', cwd: about[pid]?.cwd ?? 'unknown' }));
}

const OUTPUT_KEPT = 4 * 1024 * 1024;

/**
 * Run a helper command to its end: {code, signal, stdout, stderr, timedOut}. Never rejects. `code` is null when the
 * command did not end by itself: it was killed, or it could not be started. With `group` it leads a process group of its
 * own, and nothing in that group outlives it. `logFd` sends all output there instead of returning it. `signal` ends it early,
 * and then the answer also says `aborted`.
 */
export function run(file, args, { cwd, env = process.env, timeoutMs = 60_000, group = false, logFd, signal } = {}) {
  if (signal?.aborted) return Promise.resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true });
  return new Promise((resolve) => {
    const out = logFd ?? 'pipe';
    const child = spawn(file, args, { cwd, env, detached: group, stdio: ['ignore', out, out] });
    const text = { stdout: '', stderr: '' };
    let timedOut = false;
    for (const name of ['stdout', 'stderr']) {
      child[name]?.setEncoding('utf8').on('data', (chunk) => {
        text[name] += chunk;
        if (text[name].length > 2 * OUTPUT_KEPT) text[name] = text[name].slice(-OUTPUT_KEPT); // the end says how it went
      });
    }
    const end = () => {
      try {
        process.kill(group ? -child.pid : child.pid, 'SIGKILL');
      } catch { /* it ended on its own */ }
    };
    const timer = setTimeout(() => { timedOut = true; end(); }, timeoutMs);
    signal?.addEventListener('abort', end, { once: true });
    child.on('error', (e) => { clearTimeout(timer); signal?.removeEventListener('abort', end); resolve({ code: null, signal: null, ...text, stderr: e.message, timedOut }); });
    child.on('exit', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', end);
      if (group) end(); // what it left running, which may hold the pipes open
      setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, 1000).unref(); // and so may a daemon
    });
    child.on('close', (code, by) => resolve({ code, signal: by, ...text, timedOut, ...(signal?.aborted && { aborted: true }) }));
  });
}

const STDERR_KEPT = 8192;

/**
 * Run codex once. `done` resolves with {exitCode, signal, stderr, stopped, trouble} and never rejects; `stopped` is the reason
 * given to `stop`, because after an interrupt codex exits 1 as if something had failed. `trouble` is an error of ours: a line
 * could not be written down or acted on. Codex is stopped then, or it would go on with nobody watching.
 */
export function runCodex({ argv, env, cwd, turnsFile, stderrFile, onEvent = () => {}, onEnded = () => {}, graceMs = 10_000, deps = processDeps }) {
  needDeps(deps, ['spawn', 'sleep', 'ps', 'pidStart', 'kill'], 'runCodex');
  // In a session of its own, or it would die with our terminal and leave its running command to nobody.
  const child = deps.spawn('codex', argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stopped = null;
  let stderr = '';
  let failure = null;
  let trouble = null;

  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-STDERR_KEPT); });
  const lines = child.stdout ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : null;
  lines?.on('line', (line) => {
    if (line === '' || trouble) return;
    try {
      appendFileSync(turnsFile, `${line}\n`, { mode: 0o600 });
      const event = parseEvent(line);
      if (event) onEvent(event);
    } catch (e) {
      trouble = e;
      void stop('trouble');
    }
  });

  const done = new Promise((resolve) => {
    let ended = null;
    const finish = () => {
      if (stderr.trim()) appendFileSync(stderrFile, `${plain(stderr).trimEnd()}\n`, { mode: 0o600 });
      resolve({ exitCode: failure ? 127 : ended.code, signal: ended?.signal ?? null, stderr: stderr.trim(), stopped, trouble });
    };
    child.on('error', (e) => {
      if (child.pid !== undefined) return; // a signal that could not be sent; the process itself is running
      failure = e;
      stderr = `codex could not be started: ${e.message}`;
      finish();
    });
    child.on('exit', (code, signal) => {
      ended = { code, signal };
      // A process codex left behind can hold the pipes open. Its output is not worth waiting for.
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 2000).unref();
    });
    child.on('close', () => { if (!failure) finish(); });
  });

  let stopping = null;
  const stop = (reason = 'stop') => {
    stopped ??= reason;
    stopping ??= (async () => {
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return done;
      const before = await descendants(child.pid, deps).catch(() => []);
      child.kill('SIGINT'); // the only signal after which codex also ends the command it is running
      const waiting = new AbortController();
      const patience = deps.sleep(graceMs, { signal: waiting.signal }).then(() => child.kill('SIGKILL'), () => {});
      const result = await done;
      waiting.abort();
      await patience;
      onEnded(await endLeftovers({ known: before }, deps).catch(() => []));
      return result;
    })();
    return stopping;
  };
  return { pid: child.pid, done, stop };
}
