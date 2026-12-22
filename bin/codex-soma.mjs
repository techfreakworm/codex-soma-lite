#!/usr/bin/env node
// The operator's side of codex-soma. `codex-soma help` lists the commands; docs/plan.md §8.3 has the exit codes.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BUS, stopReason } from '../lib/agent.mjs';
import { giveBack, ignoredFiles } from '../lib/aside.mjs';
import { parseBacklog } from '../lib/backlog.mjs';
import { createControls } from '../lib/bus.mjs';
import { plain, run, sweep } from '../lib/codex.mjs';
import { DEFAULTS, describeNetwork, loadConfig, settingsOf, variablesIn } from '../lib/config.mjs';
import { LOOK_AT, UNMEASURED, composeDigest, notSigned, uncheckable, waiting, writeDigest } from '../lib/digest.mjs';
import { allEvents, appendEvent, clampPayload } from '../lib/events.mjs';
import { NO_REPO, getRow, readFleet, transition, updateFleet, waitsFor } from '../lib/fleet.mjs';
import { isAlive, pidStart, sameStart, withLock, writeJsonAtomic } from '../lib/fsutil.mjs';
import { mostTokens } from '../lib/harness.mjs';
import { isStale, readLease, release } from '../lib/lease.mjs';
import { endAll, endOfLife, logTo, recordOf, troubleOf } from '../lib/leftovers.mjs';
import { runOrch } from '../lib/orch-runner.mjs';
import { SomaError, ensureTree, isValidId, paths, resolveHome } from '../lib/paths.mjs';
import { runLead } from '../lib/runner.mjs';
import { limitsOf, stillReadable } from '../lib/sandbox.mjs';
import { createTmux, serviceEnv } from '../lib/tmux.mjs';
import { runGate } from '../lib/verify.mjs';
import { defaultDeps, loop, tick } from '../lib/watchdog.mjs';
import { discard, readTree } from '../lib/worktree.mjs';

const SELF = fileURLToPath(import.meta.url);
const TESTED_CODEX = '0.174.';
const FINISHED = ['done', 'failed', 'killed'];
const AT_WORK = ['running', 'waiting', 'completing'];
const FINISHED_SHOWN = 10;
const env = process.env;
const say = (text = '') => process.stdout.write(`${text}\n`);
const warn = (text) => process.stderr.write(`${plain(text)}\n`);
const oneLine = (text) => plain(text).replace(/\s+/g, ' ').trim();
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const HELP = `codex-soma <command>

Set up
  init [--register]              make the state root; --register also adds the bus to your own codex config
  doctor                         check everything a lead depends on

Run
  up | down [--all]              start or stop the watchdog; --all also ends the orchestrator and every lead
  orch "<instruction>"           start the headless orchestrator, or tell the running one something
       [--new] [--force]         with an empty memory; although another session holds the fleet
  orch --stop                    end it
  tell "<message>"               tell the orchestrator something
  enqueue --file tasks.json      queue tasks from a JSON list
  enqueue --markdown FILE --repo KEY

Look
  status [--json]                the fleet at a glance
  events [--lines N] [--follow]  what happened
  digest [--write]               what is done and what needs you
  peek ID [--lines N]            the last output of a lead, or of "orch" or "watchdog"
  attach ID                      watch it live; Ctrl-b d leaves

Act
  answer ID "<text>"             answer a lead's question
  send ID "<text>"               give a lead an order
  kill ID ["<reason>"]           stop a lead; its worktree and branch stay
  resume ID ["<note>"]           continue a failed, killed or parked lead
  budget ID [--tokens N] [--requests N] [--active-minutes N]     new caps, not increases
  clean ID [--branch] [--force]  remove the worktree of a finished task; --branch also its merged branch
  queue [status|pause|resume] ["<reason>"]

Exit codes: 0 done, 1 wrong usage, 2 this machine or its settings are not ready, 3 refused in the present state.`;

const usage = (message) => new SomaError('E_USAGE', `${message}. See codex-soma help`);

/** Parsed options and positionals, or a usage error. `names` are the positionals; those ending in "?" are optional. */
function read(args, names, options = {}) {
  const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
  const required = names.filter((name) => !name.endsWith('?'));
  if (positionals.length < required.length) throw usage(`${required[positionals.length]} is missing`);
  if (positionals.length > names.length) throw usage(`"${positionals[names.length]}" is one argument too many. Put text in quotes`);
  return { ...values, ...Object.fromEntries(names.map((name, i) => [name.replace('?', ''), positionals[i]])) };
}

const FLAG = { type: 'boolean' };
const TEXT = { type: 'string' };
const wholeNumber = (value, name) => {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw usage(`--${name} needs a number above 0, got "${value}"`);
  return n;
};

// ---------------------------------------------------------------------------------------------------------- the machine

const homeOf = () => resolveHome(env);
const socketOf = () => env.CODEX_SOMA_TMUX_SOCKET || 'codex_soma';
const tmuxOf = () => createTmux({ socket: socketOf() });
const controls = () => createControls({ home: homeOf(), by: 'operator' });
const codexHome = () => env.CODEX_HOME || join(env.HOME || homedir(), '.codex');

/** Is the process that wrote this record still there? */
const lives = (record) => {
  if (!record?.pid || !isAlive(record.pid)) return false;
  const start = pidStart(record.pid);
  return start !== null && sameStart(start, record.start);
};
const codexVersion = async () => (await run('codex', ['--version'])).stdout.match(/\d+\.\d+\.\d+\S*/)?.[0] ?? null;

/** The lease, if whoever holds it still shows signs of life. */
function holder(home) {
  const lease = readLease(home);
  return lease && !isStale(lease, undefined, { staleMs: loadConfig(home).config.lease_stale_s * 1000 }) ? lease : null;
}

/** Two fleets on one tmux server would take each other's sessions for their own, and end them. */
async function ownServer(home) {
  const other = (await tmuxOf().list() ?? []).find((pane) => !pane.dead && pane.home !== home && isOurs(pane));
  if (!other) return;
  throw new SomaError('E_TMUX_SOCKET', `the tmux socket "${socketOf()}" is in use by the fleet in ${other.home}, so nothing was changed. This one is in ${home}, and needs a socket of its own: CODEX_SOMA_TMUX_SOCKET=another_name`);
}
const isOurs = ({ session }) => /^(watchdog|orch|lead-.+)$/.test(session);

async function until(check, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await delay(50)) if (await check()) return true;
  return false;
}

/** Variables that the settings name and that this shell doesn't have. Whoever needs them would only fail somewhere later. */
const unset = ({ repos }) => Object.entries(repos).flatMap(([key, { env: names }]) => names.filter((name) => !env[name]).map((name) => `repos.${key}.env names ${name}, which is not set in this shell`));

/** Start one of our own commands in its session. */
function startSession(name, args) {
  const home = homeOf();
  return tmuxOf().newSession({
    name, cwd: home, env: serviceEnv(env, { home, socket: socketOf(), names: variablesIn(settingsOf(home)) }), argv: [process.execPath, SELF, ...args], log: paths(home).log(name),
  });
}

// --------------------------------------------------------------------------------------------------------------- set up

function init(args) {
  const { register } = read(args, [], { register: FLAG });
  const p = ensureTree(homeOf());
  if (!existsSync(p.config)) {
    writeJsonAtomic(p.config, { repos: {} });
    say(`made ${p.home}`);
    say(`Name your repositories in ${p.config}:\n  "repos": { "app": { "path": "/absolute/path", "base_branch": "main", "setup": "npm ci" } }`);
  } else say(`${p.config} is already there and was not changed`);
  return register ? registerBus() : 0;
}

/** One request to a codex app-server of our own, which is the supported way to change a codex setting. */
function writeCodexConfig(edits) {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const end = (act) => { clearTimeout(timer); child.kill(); act(); };
    const timer = setTimeout(() => end(() => reject(new SomaError('E_CODEX', 'codex did not confirm the change'))), 20_000);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on('error', (e) => end(() => reject(new SomaError('E_CODEX', `codex could not be started: ${e.message}`))));
    createInterface({ input: child.stdout }).on('line', (line) => {
      const { id, error } = JSON.parse(line);
      if (id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'config/batchWrite', params: { edits } });
      } else if (id === 2) end(() => (error ? reject(new SomaError('E_CODEX', `codex refused the change: ${error.message}`)) : resolve()));
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-soma', version: '0' }, capabilities: { experimentalApi: true } } });
  });
}

async function registerBus() {
  const file = join(codexHome(), 'config.toml');
  const lines = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '') : []);
  const before = lines();
  const added = await run('codex', ['mcp', 'add', 'codex_soma', '--env', `CODEX_SOMA_HOME=${homeOf()}`, '--env', `CODEX_SOMA_TMUX_SOCKET=${socketOf()}`, '--', process.execPath, BUS]);
  if (added.code !== 0) throw new SomaError('E_CODEX', `codex mcp add failed: ${added.stderr.trim()}`);
  // `codex mcp add` can't express these. Without TMUX_PANE the bus never learns which pane it could wake.
  const edit = (key, value) => ({ keyPath: `mcp_servers.codex_soma.${key}`, value, mergeStrategy: 'replace' });
  await writeCodexConfig([edit('env_vars', ['TMUX', 'TMUX_PANE']), edit('tool_timeout_sec', 120)]);
  const after = lines();
  const changes = [...before.filter((line) => !after.includes(line)).map((line) => `- ${line}`), ...after.filter((line) => !before.includes(line)).map((line) => `+ ${line}`)];
  say(changes.length > 0 ? `changed ${file}:\n${changes.join('\n')}` : `${file} had all of it already`);
  say('Undo it with: codex mcp remove codex_soma');
  say('Start interactive orchestrators with "codex --no-daemon", or the watchdog cannot wake them.');
  return 0;
}

async function doctor(args) {
  read(args, []);
  const found = [];
  const add = (state, name, detail) => found.push([state, name, detail]);
  const major = Number(process.versions.node.split('.')[0]);
  add(major >= 24 ? 'ok' : 'FAIL', 'node', `${process.versions.node}${major >= 24 ? '' : ', but 24 or later is needed'}`);

  const version = await codexVersion();
  if (!version) add('FAIL', 'codex', 'not found on PATH');
  else if (version.startsWith(TESTED_CODEX)) add('ok', 'codex', version);
  else add('warn', 'codex', `${version}, but this was tested with ${TESTED_CODEX}x. "CODEX_SOMA_ANY_CODEX=1 npm run test:contract" shows what changed`);
  const loggedIn = Boolean(version) && (await run('codex', ['login', 'status'])).code === 0;
  if (version) add(loggedIn ? 'ok' : 'FAIL', 'codex login', loggedIn ? 'logged in' : 'not logged in; run "codex login"');
  for (const [name, flag] of [['git', '--version'], ['tmux', '-V']]) {
    const seen = await run(name, [flag]);
    add(seen.code === 0 ? 'ok' : 'FAIL', name, seen.code === 0 ? oneLine(seen.stdout) : 'not found on PATH');
  }
  const notifier = process.platform === 'darwin' ? 'osascript' : 'notify-send';
  const hasNotifier = (await run('/bin/sh', ['-c', `command -v ${notifier}`])).code === 0;
  add(hasNotifier ? 'ok' : 'warn', 'notifications', hasNotifier ? notifier : `${notifier} is missing, so nothing will pop up`);

  const p = ensureTree(homeOf());
  const probe = join(p.home, 'state', 'doctor.lock');
  try {
    withLock(probe, () => {});
    add('ok', 'state root', p.home);
  } catch (e) {
    add('FAIL', 'state root', e.message);
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
  let config = null;
  try {
    const loaded = loadConfig(p.home);
    config = loaded.config;
    add('ok', 'settings', existsSync(p.config) ? p.config : 'all defaults');
    for (const warning of [...loaded.warnings, ...unset(config)]) add('warn', 'settings', warning);
  } catch (e) {
    add('FAIL', 'settings', e.message);
  }
  if (config && version) for (const line of await checkModels(config, loggedIn)) add(...line);
  if (config && version) for (const line of await checkKeys(p.home, config)) add(...line);
  if (config && Object.keys(config.repos).length === 0) add('warn', 'repos', `none named in ${p.config}, so nothing can be queued`);
  for (const [key, repo] of Object.entries(config?.repos ?? {})) add(...await checkRepo(key, repo));

  if (existsSync(join(codexHome(), 'AGENTS.md'))) add('note', 'AGENTS.md', `${join(codexHome(), 'AGENTS.md')} is read by every lead`);
  const rules = join(codexHome(), 'rules');
  const allowing = existsSync(rules) && readdirSync(rules).some((name) => name.endsWith('.rules') && /"allow"/.test(readFileSync(join(rules, name), 'utf8')));
  if (allowing) add('note', 'rules', `${rules} lets commands out of the sandbox. Leads ignore these rules; your own sessions don't`);

  for (const [state, name, detail] of found) say(`${state.padEnd(5)} ${name.padEnd(16)} ${detail}`);
  const failed = found.filter(([state]) => state === 'FAIL').length;
  say(failed === 0 ? '\nReady.' : `\n${failed} problem${failed === 1 ? '' : 's'} to fix first.`);
  return failed === 0 ? 0 : 2;
}

/** Every model that is set, in codex's own list. That costs nothing. Without a login the list has only what codex brings along. */
async function checkModels({ lead, orch, repos }, loggedIn) {
  const users = new Map();
  const use = ({ model, effort }, who) => { const key = `${model} at ${effort}`; users.set(key, [...(users.get(key) ?? []), who]); };
  use(lead, 'leads');
  use(orch, 'the orchestrator');
  for (const [key, repo] of Object.entries(repos)) if (repo.model || repo.effort) use({ ...lead, ...(repo.model && { model: repo.model }), ...(repo.effort && { effort: repo.effort }) }, `leads of ${key}`);
  let list = null;
  try {
    list = JSON.parse((await run('codex', ['debug', 'models'])).stdout).models;
  } catch { /* said below */ }
  return [...users].map(([key, who]) => {
    const [model, effort] = key.split(' at ');
    const about = `${key}, for ${who.join(' and ')}`;
    const warning = (why) => ['warn', 'model', `${about}: ${why}`];
    const found = list?.find(({ slug }) => slug === model);
    if (!list) return warning('could not be checked, because "codex debug models" gave no list');
    if (!found && !loggedIn) return warning('could not be checked, because nobody is logged in and codex does not bring this one along');
    if (!found) return warning('it is not in the list of this account, so turns may fail');
    const levels = (found.supported_reasoning_levels ?? []).map((level) => level.effort);
    if (!levels.includes(effort)) return warning(`it only knows ${levels.join(', ')}, so every turn would fail`);
    if (found.tool_mode !== 'code_mode_only') return warning('it does not work through the exec tool. The fleet was only tested with models that do');
    return ['ok', 'model', about];
  });
}

/** Codex doesn't say when it ignores a rule, so the lock is tried: as most leads have it, and for each repository with a closed home. */
async function checkKeys(home, config) {
  const lines = [];
  const closed = Object.entries(config.repos).filter(([, repo]) => repo.internet || repo.home === 'closed');
  for (const [name, repo] of [['keys'], ...closed.map(([key, each]) => [`keys of ${key}`, each])]) {
    try {
      const limits = await limitsOf(home, config, repo, { env });
      if (!repo) for (const dir of limits.shut) lines.push(['note', 'PATH', `leads can't use the programs in ${dir}, because deny_read closes it`]);
      if (limits.denied.length === 0 && !limits.closed) {
        lines.push(['warn', name, 'deny_read is false, so leads can read everything that you can, keys and logins included']);
        continue;
      }
      const open = await stillReadable(limits, { dir: home, tmp: join(home, 'state', 'tmp'), env });
      lines.push(open.length === 0 ? ['ok', name, 'closed to leads, and tried'] : ['FAIL', name, `leads could read ${open.join(', ')}. No lead starts like that`]);
    } catch (e) {
      lines.push(['FAIL', name, e.message]);
    }
  }
  return lines;
}

async function checkRepo(key, { path, base_branch: base, setup, internet, hosts, web_search: search }) {
  const git = (...args) => run('git', ['-C', path, ...args]);
  const name = `repo ${key}`;
  if ((await git('rev-parse', '--git-dir')).code !== 0) return ['FAIL', name, `${path} is not a git repository`];
  const format = (await git('rev-parse', '--show-ref-format')).stdout.trim();
  if (format !== 'files' && !format.startsWith('--')) return ['FAIL', name, `keeps its refs as "${format}"; leads need: git refs migrate --ref-format=files`];
  if ((await git('rev-parse', '--verify', '--quiet', `refs/heads/${base}`)).code !== 0) return ['FAIL', name, `has no local branch "${base}"; nothing is fetched, so create it`];
  const more = [setup ? `setup: ${setup}` : 'no setup command', ...(internet ? [`internet ${describeNetwork({ internet, hosts })}`] : []), ...(search ? ['web search on'] : [])];
  return ['ok', name, `${path}, from ${base}, ${more.join(', ')}`];
}

// ------------------------------------------------------------------------------------------------------------------ run

const millions = (n) => `${Math.round(n / 100_000) / 10}M`;

function whatItMayCost(tasks, config) {
  const most = tasks.map((row) => ({ id: row.id, tokens: mostTokens(row, config) }));
  const open = most.filter(({ tokens }) => tokens === Infinity).map(({ id }) => id);
  const sum = most.reduce((all, { tokens }) => all + tokens, 0);
  const todo = `${tasks.length} task${tasks.length === 1 ? '' : 's'} to do, at most ${config.max_leads} at a time`;
  if (open.length > 0) return `${todo}. There is no limit on the tokens of ${open.join(', ')}, so nobody can say what this costs at the very most.`;
  return `${todo}. ${tasks.length === 1 ? 'It' : 'Together they'} can use up to ${millions(sum)} tokens and the orchestrator ${millions(config.orch.tokens)}, so ${millions(sum + config.orch.tokens)} at the very most.`;
}

async function up(args) {
  read(args, []);
  const p = ensureTree(homeOf());
  await ownServer(p.home);
  const { config, warnings } = loadConfig(p.home);
  for (const warning of [...warnings, ...unset(config)]) warn(`warning: ${warning}`);
  if (lives(recordOf(p.watchdog))) {
    say('the watchdog is already running');
    return 0;
  }
  const version = await codexVersion();
  if (!version) throw new SomaError('E_CODEX', 'codex can\'t be started. "codex-soma doctor" shows what is missing');
  if (!version.startsWith(TESTED_CODEX)) warn(`warning: this is Codex ${version}, but the fleet was only tested with ${TESTED_CODEX}x`);
  say(whatItMayCost(readFleet(p.home).tasks.filter(({ status }) => !FINISHED.includes(status)), config));
  await tmuxOf().kill('watchdog');
  rmSync(p.halt, { force: true });
  const started = Date.now();
  await startSession('watchdog', ['watchdog']);
  if (!await until(() => (recordOf(p.watchdog)?.beat ?? 0) >= started, 15)) {
    throw new SomaError('E_TMUX', `the watchdog did not come up:\n${await tmuxOf().capture('watchdog', 20) ?? ''}`);
  }
  say('the watchdog is running. Follow it with: codex-soma attach watchdog');
  return 0;
}

async function down(args) {
  const { all } = read(args, [], { all: FLAG });
  const p = paths(homeOf());
  const tmux = tmuxOf();
  await ownServer(p.home);
  if (all) writeJsonAtomic(p.halt, { at: Date.now() });
  const was = await tmux.kill('watchdog');
  if (!await until(() => !lives(recordOf(p.watchdog)), 5)) end(recordOf(p.watchdog).pid, 'SIGKILL');
  say(was === 'absent' ? 'the watchdog was not running' : 'the watchdog is stopped');
  const working = leadsIn(p).map((id) => ({ id, record: recordOf(p.lead(id).runner) })).filter(({ record }) => lives(record));
  if (!all) {
    if (working.length > 0) say(`${working.length} lead(s) go on unwatched: ${working.map(({ id }) => id).join(', ')}. Their budgets still hold. End them with: codex-soma down --all`);
    else say('no lead is running, so nothing goes on unwatched');
    return 0;
  }
  await stopOrch();
  const { stopped, trouble } = await stopAll(p, tmux);
  if (stopped.length > 0) say(`stopped ${stopped.join(', ')}. They continue after the next "codex-soma up"`);
  if (trouble.length > 0) throw new SomaError('E_STILL_RUNNING', trouble.join('\n'));
  return 0;
}

const end = (pid, signal) => { try { process.kill(pid, signal); } catch { /* it has just ended */ } };

/** The ids of all leads that were ever started. Each has a folder, also when the list of tasks is damaged or was moved away. */
const leadsIn = ({ leadsDir }) => (existsSync(leadsDir) ? readdirSync(leadsDir).filter(isValidId) : []);

/** The rows of the leads by id. There are none when nobody can read the list. */
function rowsOf(home) {
  try {
    return new Map(readFleet(home).tasks.map((row) => [row.id, row]));
  } catch {
    return new Map();
  }
}
const lifeOf = (p, id, rows) => endOfLife(p.lead(id), rows.get(id) ?? null);

/**
 * End what a lead has left and put back what a check of it had moved aside, so that its worktree is as the lead left it. Everything
 * that stops one from here ends with this. Returns what went wrong, in sentences.
 */
async function clearUp(home, id, until = lifeOf(paths(home), id, rowsOf(home))) {
  const p = paths(home);
  const trouble = troubleOf(id, await endAll(p.lead(id), { until, say: logTo(p.log(id)) }));
  await giveBack({ home, id, env }).catch((e) => trouble.push(e.message));
  return trouble;
}

/** Whatever of the fleet is at work, as {id, what, pid, start}. A runner takes care of its codex as long as it lives. */
async function atWork(p, tmux) {
  const found = new Map();
  const add = (id, what, record) => { if (!found.has(record?.pid) && lives(record)) found.set(record.pid, { id, what, pid: record.pid, start: record.start }); };
  add('the watchdog', 'itself', recordOf(p.watchdog));
  add('the orchestrator', 'itself', recordOf(p.orch.runner));
  for (const id of leadsIn(p)) {
    const [runner, gate] = [recordOf(p.lead(id).runner), recordOf(p.lead(id).gate)];
    add(id, 'its runner', runner);
    if (gate?.state === 'running') add(id, 'its checks', gate);
    if (!lives(runner)) for (const left of [runner?.codex, ...(runner?.children ?? [])]) add(id, 'a program that it has started', left);
  }
  for (const pane of await tmux.list() ?? []) if (!pane.dead && isOurs(pane)) add(pane.session.replace(/^lead-/, ''), 'its terminal', { pid: pane.pid, start: pidStart(pane.pid) });
  return [...found.values()];
}

/**
 * Stop everything, and look again until nothing is left. Runners interrupt codex and note that they were shut down; whoever
 * has not ended in time is killed with all that is below it. A process that is just being started is on no list yet. It
 * finds the note that the fleet is halted and ends by itself, so the last looks come a moment apart.
 *
 * It goes by the folders of the leads, because the list of tasks may be what is broken. Returns who was stopped, and `trouble`
 * in sentences.
 */
async function stopAll(p, tmux) {
  const before = rowsOf(p.home);
  const lifetimes = new Map(leadsIn(p).map((id) => [id, lifeOf(p, id, before)])); // before anything is ended that shows it
  const names = new Set();
  const told = new Set();
  const patience = Date.now() + patienceOf(p.home) * 1000;
  let left = [];
  for (let quiet = 0; quiet < 4 && Date.now() < patience + 3000; await delay(150)) {
    const found = await atWork(p, tmux);
    for (const { id, pid } of found) {
      if (!id.startsWith('the ')) names.add(id);
      if (!told.has(pid)) end(pid, 'SIGTERM');
      told.add(pid);
    }
    if (Date.now() > patience) await sweep(found);
    quiet = found.length === 0 ? quiet + 1 : 0;
    if (found.length > 0 || quiet === 4) left = found;
  }
  for (const pane of await tmux.list() ?? []) if (isOurs(pane)) await tmux.kill(pane.session);
  const trouble = left.map(({ id, what, pid }) => `could not stop ${id} (${what}, process ${pid})`);
  const rows = rowsOf(p.home);
  for (const id of leadsIn(p)) {
    const files = p.lead(id);
    const [row, runner, gate] = [rows.get(id), recordOf(files.runner), recordOf(files.gate)];
    if (row && !AT_WORK.includes(row.status) && !names.has(id)) continue;
    trouble.push(...await clearUp(p.home, id, lifetimes.get(id)));
    // Whoever had no time to say so did not die either, and checks that were cut short do not count. When it last gave a sign of
    // life stays as it is: without the list nobody knows whether this one was over long ago.
    const beat = Math.max(runner?.beat ?? 0, (row?.launched_at ?? -1) + 1);
    if (runner && !lives(runner)) writeJsonAtomic(files.runner, { ...runner, codex: null, children: [], phase: 'stopped', beat });
    if (['running', 'starting'].includes(gate?.state) && !lives(gate)) writeJsonAtomic(files.gate, { ...gate, state: 'stopped', tries: Math.max(0, gate.tries - 1) });
  }
  return { stopped: [...names], trouble };
}

function tellOrch(text) {
  if (clampPayload('TELL', { text }).clamped) throw usage('an instruction can have at most 2000 characters. Put the rest into a file and name that file');
  appendEvent(homeOf(), 'fleet', { type: 'TELL', payload: { text } });
}

/** How many seconds a lead or the orchestrator gets to end by itself. */
const patienceOf = (home) => settingsOf(home).stop_grace_s + 10;

async function stopOrch() {
  const { orch } = paths(homeOf());
  if (!lives(recordOf(orch.runner))) {
    await endAll(orch, { until: endOfLife(orch, null), say: logTo(paths(homeOf()).log('orch')) });
    // One that died has not given its lease back. The watchdog takes that for an accident, and would start it again.
    const lease = readLease(homeOf());
    if (lease?.kind !== 'headless') return false;
    release(homeOf(), lease.holder_id);
    await tmuxOf().kill('orch');
    return true;
  }
  writeFileSync(orch.stop, '');
  const gone = await until(() => !lives(recordOf(orch.runner)), patienceOf(homeOf()));
  await tmuxOf().kill('orch');
  if (!gone) {
    await sweep([recordOf(orch.runner)]);
    await endAll(orch, { until: endOfLife(orch, null), say: logTo(paths(homeOf()).log('orch')) });
    warn('the orchestrator did not stop by itself, so it was ended');
  }
  return true;
}

/** What the orchestrator does when nobody can see what it spends. */
const RESTS = `takes no more turns: ${UNMEASURED}. ${LOOK_AT}, then: codex-soma orch --stop, and codex-soma orch`;

async function orch(args) {
  const { stop, new: fresh, force, instruction } = read(args, ['instruction?'], { stop: FLAG, new: FLAG, force: FLAG });
  const p = ensureTree(homeOf());
  await ownServer(p.home);
  if (stop) {
    say(await stopOrch() ? 'the orchestrator is stopped' : 'the orchestrator was not running');
    return 0;
  }
  const resting = recordOf(p.orch.usage)?.unmeasured;
  if (lives(recordOf(p.orch.runner))) {
    if (resting) throw new SomaError('E_BAD_STATE', `the orchestrator ${RESTS}`);
    if (fresh || force) throw new SomaError('E_BAD_STATE', 'the orchestrator is running. Stop it first: codex-soma orch --stop');
    if (!instruction) throw usage('the orchestrator is already running; give it an instruction');
    tellOrch(instruction);
    say('passed on to the running orchestrator');
    return 0;
  }
  const lease = holder(p.home);
  if (lease && lease.holder_id !== recordOf(p.orch.runner)?.session && !force) {
    throw new SomaError('E_NOT_HOLDER', `the fleet is held by ${lease.holder_id} (${lease.kind}). Take it over with --force`);
  }
  if (instruction) tellOrch(instruction);
  if (resting) writeJsonAtomic(p.orch.usage, { ...recordOf(p.orch.usage), unmeasured: false }); // somebody has looked at it
  await tmuxOf().kill('orch');
  rmSync(p.halt, { force: true });
  await startSession('orch', ['orch-runner', ...(fresh ? ['--new'] : []), ...(force ? ['--force'] : [])]);
  const ready = () => lives(recordOf(p.orch.runner)) && readLease(p.home)?.holder_id === recordOf(p.orch.runner).session;
  if (!await until(ready, 15)) throw new SomaError('E_BAD_STATE', `the orchestrator did not come up:\n${await tmuxOf().capture('orch', 20) ?? ''}`);
  say('the orchestrator is running. Follow it with: codex-soma attach orch');
  return 0;
}

function tell(args) {
  tellOrch(read(args, ['message']).message);
  const lease = holder(homeOf());
  if (!lease) say('noted, but nobody holds the fleet right now. Start an orchestrator with: codex-soma orch');
  else if (lease.kind === 'headless' && recordOf(paths(homeOf()).orch.usage)?.unmeasured) say(`noted, but the orchestrator ${RESTS}`);
  else say(lease.kind === 'session' ? 'passed on to the session that holds the fleet' : 'passed on to the running orchestrator');
  return 0;
}

function enqueue(args) {
  const { file, markdown, repo } = read(args, [], { file: TEXT, markdown: TEXT, repo: TEXT });
  if (Boolean(file) === Boolean(markdown)) throw usage('enqueue needs either --file or --markdown');
  if (markdown && !repo) throw usage('--markdown needs --repo KEY');
  let text;
  try {
    text = readFileSync(file ?? markdown, 'utf8');
  } catch (e) {
    throw usage(`${file ?? markdown} cannot be read: ${e.message}`);
  }
  let tasks;
  if (markdown) {
    const backlog = parseBacklog(text, { repo });
    for (const { line, message } of backlog.errors) warn(`${markdown}, line ${line}: ${message}`);
    tasks = backlog.tasks;
  } else {
    try {
      tasks = JSON.parse(text);
    } catch (e) {
      throw usage(`${file} is not valid JSON: ${e.message}`);
    }
    if (!Array.isArray(tasks)) throw usage(`${file} must hold a list of tasks`);
  }
  ensureTree(homeOf());
  const { added, skipped } = controls().enqueue({ tasks });
  for (const id of added) say(`queued: ${id}`);
  for (const { id, reason } of skipped) say(`skipped: ${id} (${reason})`);
  if (added.length === 0) warn('nothing was queued');
  return added.length > 0 ? 0 : 3;
}

// ----------------------------------------------------------------------------------------------------------------- look

const ago = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  return s < 120 ? `${s} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
const dayAndClock = (ms) => `${new Date(ms).toDateString().slice(0, 3)} ${clock(ms)}`;

/** How much of the account's limits is used, by the newest numbers a lead has seen. */
function describeLimits(limits) {
  const windows = [limits?.primary, limits?.secondary].filter(Boolean).map(({ used_percent: used, window_minutes: minutes, resets_at: at }) => {
    const long = minutes > 24 * 60;
    return `${minutes === 10_080 ? 'week' : `${Math.round(minutes / 60)} hours`}: ${Math.round(used)} % used, resets ${long ? dayAndClock(at) : clock(at)}`;
  });
  return windows.length > 0 ? windows.join('; ') : 'not known yet';
}

const PARKED = {
  budget: (id) => `out of budget: codex-soma budget ${id} --tokens N`,
  unmeasured: (id) => `${UNMEASURED}. ${LOOK_AT}, then: codex-soma resume ${id}`,
  stalled: (id) => `says nothing: codex-soma peek ${id}, then codex-soma send ${id} "<what to do>"`,
  'usage-limit': () => 'goes on by itself when the usage limit resets',
};

function whatAbout(lead, record, row, fleet) {
  const waits = waitsFor(fleet, row);
  if (waits) return waiting(row, waits);
  const { id, status, question, gate, reason, branch } = lead;
  if (status === 'parked' && Object.hasOwn(PARKED, reason)) return PARKED[reason](id);
  if (question) return `asks: ${oneLine(question.text)}`;
  if (status === 'done') return [`${branch}, ${gate?.verify?.status === 'none' ? 'not verified' : `checks ${gate?.verify?.status ?? 'unknown'}${gate?.verify?.source === 'lead' ? ' (lead-proposed)' : ''}`}`, notSigned(row.gate_result?.facts)].filter(Boolean).join(', ');
  if (status === 'completing') return row.reason === NO_REPO ? uncheckable(row) : 'being checked';
  if (status === 'running' && !lives(record)) return Date.now() - row.launched_at < DEFAULTS.launch_grace_s * 1000 ? 'starting' : 'its runner is gone';
  if (status === 'running') return `${record.phase}, last output ${ago(record.last_event_at ?? record.beat)}${record.remark ? `; ${record.remark}` : ''}`;
  return reason ? oneLine(reason) : '';
}

function status(args) {
  const { json } = read(args, [], { json: FLAG });
  const now = controls().status();
  if (json) {
    // JSON writes the older control characters as text, but not these.
    say(JSON.stringify(now, null, 2).replace(/[\u007f-\u009f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
    return 0;
  }
  const p = paths(homeOf());
  const fleet = readFleet(p.home);
  const dog = recordOf(p.watchdog);
  const rows = [
    ['state root', p.home],
    ['watchdog', lives(dog) ? `running, last tick ${ago(dog.beat)}` : 'not running; start it with: codex-soma up'],
    ['orchestrator', [now.lease ? `${now.lease.kind}, ${now.lease.stale ? 'silent since' : 'last seen'} ${ago(now.lease.heartbeat_at)}` : 'none',
      ...(recordOf(p.orch.usage)?.unmeasured ? [`it ${RESTS}`] : [])].join('. ')],
    ['queue', now.paused ? `PAUSED${now.pause_reason ? `: ${oneLine(now.pause_reason)}` : ''}` : 'open'],
    ['usage limits', `${describeLimits(now.limits)}${now.frozen_until ? `. No new leads until ${dayAndClock(now.frozen_until)}` : ''}`],
    ['slots', `${now.slots.used} of ${now.slots.max}`],
  ];
  for (const [name, value] of rows) say(`${name.padEnd(13)} ${value}`);
  if (now.leads.length === 0) {
    say('\nNothing is queued.');
    return 0;
  }
  const over = now.leads.filter((lead) => FINISHED.includes(lead.status)); // the latest first
  const table = now.leads.filter((lead) => !over.slice(FINISHED_SHOWN).includes(lead)).map((lead) => [lead.id, lead.status, lead.harness ?? '-', `${lead.budget.pct} %`, clip(whatAbout(lead, recordOf(p.lead(lead.id).runner), getRow(fleet, lead.id), fleet), 160)]);
  table.unshift(['ID', 'STATUS', 'HARNESS', 'BUDGET', '']);
  const widths = [0, 1, 2, 3].map((i) => Math.max(...table.map((row) => row[i].length)));
  say();
  for (const row of table) say(row.map((cell, i) => (i < 4 ? cell.padEnd(widths[i]) : cell)).join('  ').trimEnd());
  if (over.length > FINISHED_SHOWN) say(`and ${over.length - FINISHED_SHOWN} older finished ones; codex-soma status --json has all`);
  return 0;
}

const gist = ({ payload }) => {
  const known = ['text', 'question', 'note', 'summary', 'message', 'plan_summary', 'error', 'reasons', 'reason'].find((key) => payload[key]);
  const pairs = Object.entries(payload).filter(([, value]) => value !== null && value !== undefined);
  const all = pairs.map(([key, value]) => `${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' ');
  return clip(oneLine(known ? [].concat(payload[known]).join(' · ') : all), 200);
};
/** Local time, as in the logs: "2026-12-22 17:10:11". */
const stamp = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ');
const showEvent = (event) => say(`${stamp(event.ts)}  ${event.type.padEnd(14)} ${(event.lead ?? 'fleet').padEnd(12)} ${gist(event)}`);

async function events(args) {
  const { lines, follow } = read(args, [], { lines: TEXT, follow: FLAG });
  const home = homeOf();
  const shown = new Set();
  const key = ({ stream, id }) => `${stream} ${id}`; // an id is only unique within its stream
  const show = (list) => { for (const event of list) if (!shown.has(key(event))) { shown.add(key(event)); showEvent(event); } };
  const all = allEvents(home);
  for (const event of all) shown.add(key(event));
  const last = all.slice(-(wholeNumber(lines, 'lines') ?? 40));
  for (const event of last) shown.delete(key(event));
  show(last);
  while (follow) {
    await delay(1000);
    show(allEvents(home));
  }
  return 0;
}

function digest(args) {
  const { write } = read(args, [], { write: FLAG });
  const home = homeOf();
  const text = composeDigest({ fleet: readFleet(home), events: allEvents(home), now: Date.now() });
  if (write) say(writeDigest(home, text, Date.now()));
  else process.stdout.write(text);
  return 0;
}

const sessionOf = (id) => (id === 'orch' || id === 'watchdog' ? id : `lead-${id}`);

async function peek(args) {
  const { ID, lines } = read(args, ['ID'], { lines: TEXT });
  const n = wholeNumber(lines, 'lines') ?? 60;
  const screen = await tmuxOf().capture(sessionOf(ID), n);
  if (screen === null && sessionOf(ID) === ID) {
    throw new SomaError('E_BAD_STATE', `the ${ID === 'orch' ? 'orchestrator' : ID} is not running. What it printed before is in ${paths(homeOf()).log(ID)}`);
  }
  const text = screen ?? controls().transcript({ lead: ID, lines: Math.min(n, 400) }).text;
  const dense = text.trimEnd().replace(/\n([ \t]*\n){2,}/g, '\n\n'); // a screen that is not full is mostly blank
  say(dense.split('\n').slice(-n).join('\n'));
  return 0;
}

async function attach(args) {
  const { ID } = read(args, ['ID']);
  const tmux = tmuxOf();
  if (!(await tmux.list() ?? []).some(({ session }) => session === sessionOf(ID))) throw new SomaError('E_BAD_STATE', `there is no session for "${ID}"`);
  const [program, ...rest] = tmux.attachArgv(sessionOf(ID));
  return new Promise((resolve) => { spawn(program, rest, { stdio: 'inherit', env: { ...env, TMUX: '' } }).on('close', (code) => resolve(code ?? 1)); });
}

// ------------------------------------------------------------------------------------------------------------------ act

function act(name, names, report) {
  return (args) => {
    const { ID: lead, ...rest } = read(args, ['ID', ...names]);
    say(report(lead, controls()[name]({ lead, ...rest })));
    return 0;
  };
}

async function kill(args) {
  const { ID: lead, reason = 'stopped by the operator' } = read(args, ['ID', 'reason?']);
  const home = homeOf();
  const { status, ended } = await controls().kill({ lead, reason });
  const statusOf = () => rowsOf(home).get(lead)?.status;
  const over = () => FINISHED.includes(statusOf());
  const asked = new Set();
  if (status === 'stopping' && !await until(async () => over() || endAlone(home, lead, asked), patienceOf(home))) {
    say(`${lead} was told to stop, but has not yet. Watch it with: codex-soma status`);
    return 0;
  }
  const now = statusOf();
  const trouble = await clearUp(home, lead); // whoever has stopped it may have overlooked something
  if (trouble.length > 0) throw new SomaError('E_STILL_RUNNING', trouble.join('\n'));
  if (ended) say(`${lead} was already ${now}, but ${ended} of its processes ${ended === 1 ? 'was' : 'were'} still running. Now that is stopped as well; ${paths(home).log(lead)} says what it was`);
  else say(now === 'killed' ? `${lead} is stopped` : `${lead} is ${now}; that was faster than the stop`);
  return 0;
}

/**
 * Without a watchdog, nobody else ends what is left of a lead whose runner or check has died. True when that is done. A runner
 * that lives or is just starting sees the request to stop by itself, and a check is asked, once.
 */
async function endAlone(home, id, asked) {
  const p = paths(home);
  const files = p.lead(id);
  const row = getRow(readFleet(home), id);
  const worker = recordOf(row.status === 'completing' ? files.gate : files.runner);
  if (lives(recordOf(p.watchdog))) return false;
  if (lives(worker)) {
    if (row.status === 'completing' && !asked.has(worker.pid)) end(worker.pid, 'SIGTERM');
    asked.add(worker.pid);
    return false;
  }
  if (row.status !== 'completing' && Date.now() - row.launched_at < settingsOf(home).launch_grace_s * 1000) return false;
  await clearUp(home, id); // what this can't do is said at the end
  updateFleet(home, (fleet) => {
    const current = getRow(fleet, id);
    if (current.status === row.status) transition(current, 'killed', { reason: stopReason(files.stop), now: Date.now() });
  });
  rmSync(files.stop, { force: true });
  return true;
}

/** `a, b, c and 5 more` */
const some = (names, max = 5) => names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '');

async function clean(args) {
  const { ID: id, branch: alsoBranch, force } = read(args, ['ID'], { branch: FLAG, force: FLAG });
  const p = paths(homeOf());
  const row = getRow(readFleet(p.home), id);
  if (!row) throw new SomaError('E_UNKNOWN_LEAD', `there is no task "${id}"`);
  if (!FINISHED.includes(row.status)) throw new SomaError('E_BAD_STATE', `${id} is ${row.status}. Only a task that is done, failed or killed can be cleaned up`);
  if (!row.worktree) {
    say(`${id} has no worktree, so there is nothing to remove`);
    return 0;
  }
  const along = await withLock(p.lead(id).runnerLock, async () => {
    const tree = readTree(p.home, id);
    const look = async () => {
      const { config } = loadConfig(p.home);
      return { tmp: p.lead(id).tmp, env, limits: await limitsOf(p.home, config, config.repos[row.repo], { env, common: tree.common }) };
    };
    const sandbox = force ? null : await look();
    const { aside, setupFiles: record } = p.lead(id);
    if (!force) await giveBack({ home: p.home, id, env }); // from a check that was cut short: it is the lead's work as well
    const ignored = (dirty) => ignoredFiles(tree, { record, commit: `refs/heads/${tree.branch}`, dirty });
    // What a task that is done was for has been committed. In another one, the ignored files may be all that there is.
    const names = await discard(tree, { alsoBranch, force, sandbox, ours: row.gate_result?.verify_files ?? [], ignored, precious: row.status !== 'done' });
    rmSync(aside, { recursive: true, force: true });
    updateFleet(p.home, (fleet) => { Object.assign(getRow(fleet, id), { worktree: null, ...(alsoBranch && { branch: null, base_sha: null }) }); });
    return names;
  }, { timeoutMs: 2000 });
  say(`removed the worktree of ${id}${along.length > 0 ? `, and with it what git ignores: ${some(along)}` : ''}. ${alsoBranch ? `Its branch ${row.branch} is gone too` : `Its branch ${row.branch} stays`}`);
  return 0;
}

function budget(args) {
  const { ID: lead, ...given } = read(args, ['ID'], { tokens: TEXT, requests: TEXT, 'active-minutes': TEXT });
  const caps = Object.fromEntries(Object.entries(given).map(([name, value]) => [name.replace('-', '_'), wholeNumber(value, name)]));
  if (Object.values(caps).every((value) => value === undefined)) throw usage('give at least one of --tokens, --requests and --active-minutes');
  const { budget: now, still_spent: spent } = controls().budget({ lead, ...caps });
  say(`${lead} may now use ${now.tokens || 'any number of'} tokens, ${now.requests || 'any number of'} requests and ${now.active_minutes || 'any number of'} minutes${spent ? ', which it already has. Raise it further' : ''}`);
  return 0;
}

function queue(args) {
  const { action = 'status', reason } = read(args, ['action?', 'reason?']);
  if (!['status', 'pause', 'resume'].includes(action)) throw usage(`queue knows status, pause and resume, not "${action}"`);
  say(controls().queue({ action, reason }).paused ? 'the queue is paused. Running leads go on' : 'the queue is open');
  return 0;
}

// ---------------------------------------------------------------------------------------------------- our own processes

/** For commands that run in a session: it can be closed while we still write to it. */
const survivePane = () => { for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {}); };

async function runner(args) {
  survivePane();
  say(`the lead's runner ended: ${await runLead({ home: homeOf(), id: read(args, ['ID']).ID })}`);
  return 0;
}

async function gate(args) {
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop.abort());
  const { ID: id, 'put-back': onlyPutBack } = read(args, ['ID'], { 'put-back': FLAG });
  if (onlyPutBack) await giveBack({ home: homeOf(), id, env });
  else await runGate({ home: homeOf(), id, signal: stop.signal });
  return 0;
}

async function watchdog(args) {
  survivePane();
  const { once } = read(args, [], { once: FLAG });
  const p = ensureTree(homeOf());
  const deps = defaultDeps({ home: p.home, env });
  if (!once) {
    await loop(deps);
    return 0;
  }
  const { actions, errors } = await withLock(p.watchdogLock, () => tick(deps), { timeoutMs: 1000 });
  for (const action of actions) say(action);
  for (const { phase, lead, error } of errors) warn(`${phase}${lead ? ` (${lead})` : ''}: ${error}`);
  return 0;
}

async function orchRunner(args) {
  survivePane();
  const { new: fresh, force } = read(args, [], { new: FLAG, force: FLAG });
  ensureTree(homeOf());
  const ended = await runOrch({ home: homeOf(), fresh, force });
  say(`the orchestrator ended: ${ended}`);
  return ended === 'refused' ? 3 : ended === 'failed' ? 1 : 0;
}

const COMMANDS = {
  init, doctor, up, down, orch, tell, enqueue, status, events, digest, peek, attach, kill, clean, budget, queue, runner, gate, watchdog,
  'orch-runner': orchRunner,
  answer: act('answer', ['answer'], (lead, { status: now }) => `answered. ${lead} is ${now}`),
  send: act('send', ['message'], (lead, { status: now }) => `sent. ${lead} is ${now}`),
  resume: act('resume', ['note?'], (lead) => `${lead} is back in the queue`),
  help: () => { say(HELP); return 0; },
};

const EXIT = {
  1: ['E_USAGE', 'E_BAD_ARGUMENT', 'E_UNKNOWN_LEAD', 'E_BAD_ID'],
  2: ['E_HOME_RELATIVE', 'E_CONFIG_JSON', 'E_CONFIG_INVALID', 'E_CORRUPT', 'E_ENV', 'E_TMUX', 'E_TMUX_SOCKET', 'E_LOCK_UNSUPPORTED', 'E_CODEX'],
};

async function main([name = 'help', ...args]) {
  if (name === '--version' || name === '-v') {
    say(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : name === '--help' || name === '-h' ? COMMANDS.help : null;
  if (!command) {
    warn(`there is no command "${name}". See codex-soma help`);
    return 1;
  }
  try {
    return await command(args);
  } catch (e) {
    if (e.code?.startsWith?.('ERR_PARSE_ARGS')) {
      warn(`${e.message}. See codex-soma help`);
      return 1;
    }
    if (!(e instanceof SomaError)) {
      warn(e.stack ?? String(e));
      return 1;
    }
    warn(e.message.replace(/\bsoma_(status|enqueue|answer|send|kill|resume|budget|queue|digest)\b/g, 'codex-soma $1')); // written for models
    return Number(Object.keys(EXIT).find((code) => EXIT[code].includes(e.code)) ?? 3);
  }
}

process.exit(await main(process.argv.slice(2)));
