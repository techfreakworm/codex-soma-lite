// A stand-in for the `codex` 0.174 binary, for integration tests. It parses the real command line, starts the MCP
// servers it is given, plays a scripted turn, prints Codex's --json events, writes a rollout and exits the way Codex
// does. No model, no network, and no sandbox but for one thing: `codex sandbox` keeps files unreadable that the profile
// denies, because the runner tries that before it starts a lead. The behaviour was measured on the real binary
// (docs/research/codex-cli-0.174.md), and test/contract/parity.test.mjs runs both side by side.
//
// It is stricter than Codex in one way: what docs/plan.md forbids (bypass flags, trust, network, full access, a -c value
// that isn't TOML) is refused with exit 2 and logged as `refused`, so a test can't miss it.
//
// installFakeCodex() in test/helpers.mjs puts it on PATH as `codex`. FAKE_CODEX_DIR is its folder: script.json is the
// script, log.ndjson gets one line per invocation, step and tool call, and the rest is bookkeeping. The script:
//
//   { "leads": { "<lead id, or orch>": [ turn, turn, { "repeat": turn } ] }, "login": true, "version": "0.174.0" }
//
// `"rollout": false` writes no rollout files, for the day Codex moves them. `"finished": false` leaves out the lines about
// commands that have finished, but not the numbers.
// The n-th `exec` for a lead plays its n-th turn; `repeat` plays for every later one. A turn is a list of steps:
//   { tool, args }              call a bus tool                  { sh }        run a shell command in the cwd
//   { write: { path: text } }   write files                      { commit, files }  write, git add, git commit
//   { say }                     an assistant message             { sleep }     milliseconds
//   { hold: "name" }            wait until the test releases it
//   { usage, requests }         `requests` more model requests of size {input, cached, output}; `usage` also sets the
//                               size of the request behind any other step
//   { rate: { primary, secondary } }   rate limits to report from now on: { used_percent, window_minutes, resets_at },
//                               or `resets_in` seconds from this moment
//   { fail: kind or text }      end the turn the way Codex does when the provider fails; see FAILURES
//   { exit: code }  { kill: signal }   die without finishing the turn
//   { deaf: true }              ignore SIGINT from now on
//   { breakBus: true }          the bus dies; Codex does not start it again in the same turn
//   { mute: true }              write no more usage into the rollout, as if a new version put it somewhere else. The turn
//                               goes on and spends as before
// Every step that is a model reply (tool, sh, write, commit, say) costs one model request, as in Codex.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { applyOverrides } from './toml.mjs';

let home;
let script;
const log = (type, data) => {
  fs.appendFileSync(path.join(home, 'log.ndjson'), `${JSON.stringify({ at: Date.now(), pid: process.pid, type, ...data })}\n`);
};

// ------------------------------------------------------------------------------------------------------- command lines

// One option per line: its spellings, then `=` if it takes a value, `=*` if it may also be repeated. The contract tests
// compare these with `--help`.
export const EXEC_OPTIONS = `
  -c --config =*
  --enable =*
  --disable =*
  --remote =
  --remote-auth-token-env =
  --strict-config
  -i --image =*
  -m --model =
  --oss
  --local-provider =
  -p --profile =
  -s --sandbox =
  --approve-for-me
  --dangerously-bypass-approvals-and-sandbox
  --dangerously-bypass-hook-trust
  -C --cd =
  --worktree
  --add-dir =*
  --thread-source =
  --cyber-access-program =
  --skip-git-repo-check
  --trust
  --ephemeral
  --ignore-user-config
  --ignore-rules
  --output-schema =
  --color =
  --json
  -o --output-last-message =
  -h --help
  -V --version`;
export const RESUME_OPTIONS = `
  -c --config =*
  --last
  --all
  --enable =*
  --disable =*
  -i --image =*
  --remote =
  --remote-auth-token-env =
  --strict-config
  -m --model =
  --dangerously-bypass-approvals-and-sandbox
  --dangerously-bypass-hook-trust
  --worktree
  --thread-source =
  --cyber-access-program =
  --skip-git-repo-check
  --trust
  --ephemeral
  --ignore-user-config
  --ignore-rules
  --output-schema =
  --json
  -o --output-last-message =
  -h --help`;
export const SANDBOX_OPTIONS = `
  -c --config =*
  --sandbox-state-json =
  --enable =*
  --sandbox-state-readable-root =*
  --disable =*
  --sandbox-state-disable-network
  -P --permission-profile =
  -p --profile =
  -C --cd =
  --include-managed-config
  --allow-unix-socket =*
  --log-denials
  -h --help`;
const LOGIN_OPTIONS = `
  -c --config =*
  --enable =*
  --disable =*
  -h --help`;
const SANDBOX_MODES = ['read-only', 'workspace-write', 'danger-full-access'];

class UsageError extends Error {}

/** Codex's own words for a wrong command line, on stderr, with its exit code. */
class CodexError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

/**
 * Reads options the way clap does: `-c v`, `-cv`, `--config v`, `--config=v`, and `--` ends them. Returns
 * {options, positionals, rest}; it stops at a word in `commands` and leaves the remainder in `rest`.
 */
function parse(argv, table, { commands = [], max = Infinity, trailing = false } = {}) {
  const known = new Map(table.trim().split('\n').flatMap((line) => {
    const names = line.trim().split(' ').filter((word) => !word.startsWith('='));
    const spec = { name: names.at(-1), takesValue: line.includes(' ='), repeatable: line.endsWith('=*') };
    return names.map((name) => [name, spec]);
  }));
  const options = {};
  const positionals = [];
  const add = (spec, value) => {
    if (options[spec.name] && !spec.repeatable) throw new UsageError(`the argument '${spec.name}' cannot be used multiple times`);
    (options[spec.name] ??= []).push(value);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i];
    if (word === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (word === '-' || !word.startsWith('-')) {
      if (positionals.length === 0 && commands.includes(word)) return { options, positionals, rest: argv.slice(i) };
      if (trailing) {
        positionals.push(...argv.slice(i));
        break;
      }
      positionals.push(word);
      continue;
    }
    const long = word.startsWith('--');
    const cut = long ? word.indexOf('=') : -1;
    const name = long ? (cut < 0 ? word : word.slice(0, cut)) : word.slice(0, 2);
    const spec = known.get(name);
    if (!spec) throw new UsageError(`unexpected argument '${name}' found`);
    let value = long ? (cut < 0 ? undefined : word.slice(cut + 1)) : (word.slice(2).replace(/^=/, '') || undefined);
    if (!spec.takesValue) {
      if (value !== undefined) throw new UsageError(`unexpected value '${value}' for '${name}' found; no more were expected`);
      add(spec, true);
      continue;
    }
    if (value === undefined) {
      i += 1;
      value = argv[i];
    }
    if (value === undefined || (value.startsWith('-') && value !== '-')) {
      throw new UsageError(`a value is required for '${spec.name}' but none was supplied`);
    }
    add(spec, value);
  }
  if (positionals.length > max) throw new UsageError(`unexpected argument '${positionals[max]}' found`);
  return { options, positionals, rest: [] };
}

// The features our command lines name. Codex refuses names it doesn't know, so the fake does too.
export const FEATURES = [
  'apps', 'browser_use', 'computer_use', 'goals', 'hooks', 'image_generation', 'memories', 'multi_agent', 'network_proxy', 'plugins',
  'sleep_tool', 'unbounded_connection_retries', 'unified_exec',
];

/** The configuration that -c, --enable and --disable add up to. */
function configOf(options) {
  let layered;
  try {
    layered = applyOverrides(options['--config'] ?? []);
  } catch (error) {
    throw new CodexError(`Error parsing -c overrides: ${error.message}`);
  }
  const { config, raw } = layered;
  for (const [flag, on] of [['--enable', true], ['--disable', false]]) {
    for (const feature of options[flag] ?? []) {
      if (!FEATURES.includes(feature)) throw new CodexError(`Error: Unknown feature flag: ${feature}`);
      config.features = { ...config.features, [feature]: on };
    }
  }
  return { config, raw };
}

/** Why docs/plan.md forbids this command line, or null. Real Codex would accept all of these. */
function forbidden(options, config, raw) {
  for (const flag of [
    '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', '--approve-for-me', '--trust',
    '--remote',
  ]) if (options[flag]) return `${flag} is never allowed`;
  if ([config.sandbox_mode, ...(options['--sandbox'] ?? [])].includes('danger-full-access')) return 'full disk access';
  if (config.sandbox_workspace_write?.network_access) return 'network access';
  const profile = config.permissions?.[config.default_permissions];
  if (config.default_permissions && !profile && !config.default_permissions.startsWith(':')) return `the profile ${config.default_permissions} is selected and not defined`;
  if (profile?.network?.enabled && !config.features?.network_proxy) return 'network without network_proxy: codex would ignore the list of hosts and open the sandbox';
  if (raw.length > 0) return `the value of ${raw.join(', ')} is not TOML, so Codex would use its raw text`;
  return null;
}

function inGitRepo(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return true;
    if (at === path.dirname(at)) return false;
  }
}

// ------------------------------------------------------------------------------------------------------------ MCP client

// Codex clears the environment of the servers it starts, except for these.
const SERVER_ENV = [
  'HOME', 'LANG', 'LC_ALL', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'TZ', 'USER', '__CF_USER_TEXT_ENCODING',
];

class McpServer {
  constructor(name, config, cwd) {
    this.name = name;
    this.config = config;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = false;
    const env = {};
    for (const key of [...SERVER_ENV, ...(config.env_vars ?? [])]) if (process.env[key] !== undefined) env[key] = process.env[key];
    Object.assign(env, config.env);
    this.child = spawn(config.command, config.args ?? [], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.failed = new Promise((resolve) => {
      this.child.once('error', (error) => resolve(error.code === 'ENOENT' ? 'No such file or directory (os error 2)' : error.message));
      this.child.once('exit', () => resolve('connection closed: initialize response'));
    });
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (chunk) => log('server-stderr', { server: name, text: String(chunk) }));
    let buffer = '';
    this.child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let cut = buffer.indexOf('\n'); cut >= 0; cut = buffer.indexOf('\n')) {
        const line = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 1);
        if (line.trim()) this.receive(line);
      }
    });
    this.failed.then(() => {
      this.closed = true;
      for (const { reject } of this.pending.values()) reject(new Error('Transport closed'));
    });
  }

  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log('server-noise', { server: this.name, line });
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    waiting.resolve(message);
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  }

  request(method, params) {
    if (this.closed) return Promise.reject(new Error('Transport closed'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  /** The handshake of codex-mcp-client 0.174. Resolves to an error text, or null once the tools are known. */
  start() {
    const seconds = this.config.startup_timeout_sec ?? 10;
    const clientInfo = { name: 'codex-mcp-client', title: 'Codex', version: '0.174.0' };
    const capabilities = { experimental: { 'codex/auth-change': {} }, extensions: { 'codex/connection-lease': {} }, elicitation: { form: {}, url: {} } };
    const handshake = (async () => {
      await this.request('server/discover', {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': clientInfo,
          'io.modelcontextprotocol/clientCapabilities': capabilities,
        },
      });
      const hello = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo });
      if (hello.error) return `handshake failed: ${hello.error.message}`;
      if (hello.result.protocolVersion !== '2025-06-18') return `unsupported protocol version ${hello.result.protocolVersion}`;
      this.notify('notifications/initialized');
      const list = await this.request('tools/list', { _meta: { progressToken: 0 } });
      if (list.error) return `tools/list failed: ${list.error.message}`;
      this.tools = list.result.tools;
      return null;
    })().catch((error) => error.message);
    const late = sleep(seconds * 1000, `timed out after ${seconds}s`, { ref: false });
    return Promise.race([handshake, this.failed, late]);
  }

  /** Calls a tool. Resolves to {result} or {error: message}, with Codex's texts. */
  async call(tool, args, meta) {
    const allowed = this.config.default_tools_approval_mode === 'approve' || this.config.tools?.[tool]?.approval_mode === 'approve';
    if (!allowed) return { error: 'MCP tool call requires approval, but approval policy is never' };
    const seconds = this.config.tool_timeout_sec ?? 60;
    const wrap = (cause) => `tool call error: tool call failed for \`${this.name}/${tool}\`\n\nCaused by:\n    ${cause}`;
    const reply = await Promise.race([
      this.request('tools/call', { _meta: meta, name: tool, arguments: args }).catch((error) => error),
      sleep(seconds * 1000, new Error(`timed out awaiting tools/call after ${seconds}s`), { ref: false }),
    ]);
    if (reply instanceof Error) return { error: wrap(reply.message) };
    if (reply.error) return { error: wrap(`Mcp error: ${reply.error.code}: ${reply.error.message}`) };
    return { result: reply.result };
  }
}

// ------------------------------------------------------------------------------------------------------- threads on disk

const codexHome = () => process.env.CODEX_HOME ?? path.join(process.env.HOME ?? '/', '.codex');
const two = (n) => String(n).padStart(2, '0');
const addUsage = (a, b) => Object.fromEntries(Object.keys(b).map((key) => [key, (a?.[key] ?? 0) + b[key]]));
const usageRecord = ({ input = 1000, cached = 900, output = 10 } = {}) => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output,
  reasoning_output_tokens: 0, total_tokens: input + output,
});

/** A UUIDv7, like Codex's thread and turn ids. */
function uuid7() {
  const hex = Date.now().toString(16).padStart(12, '0') + randomBytes(10).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const sessionFiles = () => fs.globSync('sessions/*/*/*/rollout-*.jsonl', { cwd: codexHome() }).map((name) => path.join(codexHome(), name));
const rolloutOf = (thread) => sessionFiles().find((file) => file.endsWith(`-${thread}.jsonl`));

/** The JSONL file of one thread. Knows the two running totals Codex keeps, which part ways after a hard kill. */
class Rollout {
  constructor(thread, file) {
    this.thread = thread;
    this.file = file;
    this.ordinal = 0;
    this.recorded = usageRecord({ input: 0, cached: 0, output: 0 });
    this.counted = this.recorded;
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const entry = JSON.parse(line);
      this.ordinal = entry.ordinal + 1;
      if (entry.type === 'token_usage_record') this.recorded = entry.payload.thread_token_usage;
      if (entry.payload.type === 'token_count' && entry.payload.info) this.counted = entry.payload.info.total_token_usage;
    }
  }

  static create(thread) {
    const now = new Date();
    const day = path.join(codexHome(), 'sessions', String(now.getFullYear()), two(now.getMonth() + 1), two(now.getDate()));
    fs.mkdirSync(day, { recursive: true });
    const stamp = `${path.relative(path.join(codexHome(), 'sessions'), day).replaceAll(path.sep, '-')}T${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
    return new Rollout(thread, path.join(day, `rollout-${stamp}-${thread}.jsonl`));
  }

  write(type, payload) {
    if (script.rollout === false) return;
    fs.appendFileSync(this.file, `${JSON.stringify({ timestamp: new Date().toISOString(), ordinal: this.ordinal, type, payload })}\n`);
    this.ordinal += 1;
  }

  event(type, payload) {
    this.write('event_msg', { type, ...payload });
  }
}

/** Codex lets one process at a time write to a thread. Returns the pid that already does, or null after taking it. */
function takeWriter(thread) {
  const dir = path.join(home, 'writers');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, thread);
  try {
    const owner = Number(fs.readFileSync(file, 'utf8'));
    process.kill(owner, 0);
    return owner;
  } catch { /* nobody has it, or whoever had it is dead */ }
  fs.writeFileSync(file, String(process.pid));
  process.once('exit', () => fs.rmSync(file, { force: true }));
  return null;
}

/** Which turn of its script this lead plays now: 0 for its first `exec`, and so on. */
function claimTurn(lead) {
  const dir = path.join(home, 'turns', lead);
  fs.mkdirSync(dir, { recursive: true });
  for (let turn = 0; ; turn += 1) {
    try {
      fs.closeSync(fs.openSync(path.join(dir, String(turn)), 'wx'));
      return turn;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

function stepsFor(lead, turn) {
  const turns = script.leads?.[lead] ?? [];
  if (turn < turns.length && Array.isArray(turns[turn])) return turns[turn];
  return turns.at(-1)?.repeat ?? null;
}

// ----------------------------------------------------------------------------------------------------------- a turn

const HIGH_DEMAND = 'We’re currently experiencing high demand, which may cause temporary errors.';
/** What Codex prints when the provider fails: `retries` "Reconnecting" errors, then the final text. */
export const FAILURES = {
  'usage-limit': { text: 'You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:42 PM.', retries: 0 },
  auth: { text: 'unexpected status 401 Unauthorized: bad credentials, url: http://127.0.0.1:9/v1/responses', retries: 5 },
  'rate-limited': { text: 'exceeded retry limit, last status: 429 Too Many Requests', retries: 0 },
  'high-demand': { text: HIGH_DEMAND, retries: 5 },
  network: { text: 'Connection failed: error sending request', retries: 5 },
};
// Codex hands a tool call back to the model after 31 s, and the model then spends requests on polling.
const YIELD_MS = 31_000;

class Turn {
  constructor({ lead, number, rollout, servers, config, model, cwd, json }) {
    Object.assign(this, { lead, number, rollout, servers, config, model, cwd, json });
    this.id = uuid7();
    this.items = 0;
    this.spent = usageRecord({ input: 0, cached: 0, output: 0 });
    this.last = null;
    this.uncounted = null;
    this.rate = null;
    this.running = new Set();
    this.lastMessage = null;
  }

  /** One line on stdout. If nobody reads it any more, Codex panics: a dead runner stops its codex at the next event. */
  emit(event) {
    if (!this.json) return;
    let line = Buffer.from(`${JSON.stringify(event)}\n`);
    while (line.length > 0) {
      try {
        line = line.subarray(fs.writeSync(1, line));
      } catch (error) {
        if (error.code === 'EAGAIN') continue;
        console.error(`thread 'codex-main' panicked at library/std/src/io/stdio.rs:\nfailed printing to stdout: ${error.message}`);
        finish(101);
      }
    }
  }

  item(phase, item) {
    // Codex writes a finished item into its rollout before it reports it, also one that has failed.
    const type = { command_execution: 'CommandExecution', mcp_tool_call: 'McpToolCall', file_change: 'FileChange', agent_message: 'AgentMessage' }[item.type];
    if (phase === 'completed' && !this.mute && script.finished !== false) this.rollout.event('item_completed', { thread_id: this.rollout.thread, turn_id: this.id, item: { type, id: item.id } });
    this.emit({ type: `item.${phase}`, item });
  }

  nextItem() {
    this.items += 1;
    return `item_${this.items - 1}`;
  }

  /** One model request: Codex records its tokens when the reply arrives, before it runs any tool in it. */
  request(size) {
    const usage = usageRecord(size);
    this.spent = addUsage(this.spent, usage);
    this.rollout.recorded = addUsage(this.rollout.recorded, usage);
    if (!this.mute) {
      this.rollout.write('token_usage_record', {
        thread_id: this.rollout.thread, turn_id: this.id, session_id: this.rollout.thread, root_turn_id: this.id,
        response_id: `resp_${this.id}_${this.rollout.ordinal}`, model: this.model, usage,
        turn_token_usage: this.spent, thread_token_usage: this.rollout.recorded,
      });
    }
    this.last = usage;
    this.uncounted = addUsage(this.uncounted, usage);
  }

  /** The totals and rate limits, which Codex records once the reply's tools have finished. */
  count() {
    if (this.uncounted) this.rollout.counted = addUsage(this.rollout.counted, this.uncounted);
    this.uncounted = null;
    if (this.mute) return;
    this.rollout.event('token_count', {
      info: this.last ? { total_token_usage: this.rollout.counted, last_token_usage: this.last, model_context_window: 258400 } : null,
      rate_limits: {
        limit_id: 'codex', limit_name: null, primary: this.rate?.primary ?? null, secondary: this.rate?.secondary ?? null,
        credits: null, plan_type: null, rate_limit_reached_type: null,
      },
    });
  }

  async withPolling(work) {
    const timer = setInterval(() => this.request(), YIELD_MS);
    try {
      return await work;
    } finally {
      clearInterval(timer);
    }
  }

  async tool(name, args = {}, usage) {
    const server = this.servers.find((each) => each.tools?.some((tool) => tool.name === name));
    this.request(usage);
    if (!server) {
      // The model's script fails with "is not a function"; --json shows nothing.
      log('tool', { lead: this.lead, turn: this.number, tool: name, args, error: 'no such tool' });
      this.count();
      return;
    }
    const item = { id: this.nextItem(), type: 'mcp_tool_call', server: server.name, tool: name, arguments: args };
    this.item('started', { ...item, result: null, error: null, status: 'in_progress' });
    const started = Date.now();
    const thread = this.rollout.thread;
    const { result, error } = await this.withPolling(server.call(name, args, {
      callId: `exec-${uuid7()}`,
      'x-codex-turn-metadata': {
        session_id: thread, thread_id: thread, turn_id: this.id, model: this.model, thread_source: 'user',
        turn_trigger: 'exec', sandbox: 'seatbelt', sandbox_mode: this.config.sandbox_mode ?? 'read-only', codex_version: '0.174.0',
      },
      threadId: thread, sessionId: thread, progressToken: 1,
    }));
    const text = result?.content?.[0]?.text;
    let reply = text;
    try { reply = JSON.parse(text); } catch { /* plain text */ }
    log('tool', { lead: this.lead, turn: this.number, tool: name, args, reply, error, ms: Date.now() - started });
    this.item('completed', {
      ...item, result: result ? { content: result.content, structured_content: result.structuredContent ?? null } : null,
      error: error ? { message: error } : null, status: error || result.isError ? 'failed' : 'completed',
    });
    this.count();
  }

  /** A shell command, in its own process group like Codex's, so it outlives a SIGTERM or SIGKILL of this process. */
  async shell(command, usage) {
    const shell = process.env.SHELL ?? '/bin/sh';
    this.request(usage);
    const item = { id: this.nextItem(), type: 'command_execution', command: `${shell} ${this.config.allow_login_shell === false ? '-c' : '-lc'} '${command}'` };
    this.item('started', { ...item, aggregated_output: '', exit_code: null, status: 'in_progress' });
    const child = spawn('/bin/sh', ['-c', command], {
      cwd: this.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1',
        ...this.config.shell_environment_policy?.set,
      },
    });
    this.running.add(child);
    let output = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', (chunk) => { output += chunk; });
    const code = await this.withPolling(new Promise((resolve) => {
      child.once('error', () => resolve(-1));
      child.once('close', (exit) => resolve(exit ?? -1));
    }));
    this.running.delete(child);
    log('shell', { lead: this.lead, turn: this.number, command, exit: code, output: output.slice(0, 4000) });
    this.item('completed', { ...item, aggregated_output: output, exit_code: code, status: code === 0 ? 'completed' : 'failed' });
    this.count();
  }

  async play(step) {
    const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
    const write = (files) => Object.entries(files).map(([file, text]) => `mkdir -p ${quote(path.dirname(file))} && printf %s ${quote(text)} > ${quote(file)}`);
    if (step.tool) return this.tool(step.tool, step.args, step.usage);
    if (step.sh) return this.shell(step.sh, step.usage);
    if (step.write) return this.shell(write(step.write).join(' && '), step.usage);
    if (step.commit !== undefined) {
      const files = step.files ?? {};
      const add = Object.keys(files).length > 0 ? [`git add -- ${Object.keys(files).map(quote).join(' ')}`] : [];
      return this.shell([...write(files), ...add, `git commit -q --allow-empty -m ${quote(step.commit)}`].join(' && '), step.usage);
    }
    if (step.say !== undefined) {
      this.request(step.usage);
      this.lastMessage = step.say;
      this.item('completed', { id: this.nextItem(), type: 'agent_message', text: step.say });
      return this.count();
    }
    if (step.usage || step.requests) {
      for (let i = 0; i < (step.requests ?? 1); i += 1) {
        this.request(step.usage);
        this.count();
      }
      return undefined;
    }
    if (step.mute !== undefined) {
      this.mute = step.mute;
      return undefined;
    }
    if (step.sleep) return sleep(step.sleep);
    if (step.hold) {
      while (!fs.existsSync(path.join(home, 'released', step.hold))) await sleep(20);
      return undefined;
    }
    if (step.rate !== undefined) {
      const dated = (window) => {
        if (window?.resets_in === undefined) return window;
        const { resets_in: seconds, ...rest } = window;
        return { ...rest, resets_at: Math.ceil(Date.now() / 1000) + seconds };
      };
      this.rate = step.rate && { primary: dated(step.rate.primary), secondary: dated(step.rate.secondary) };
      log('rate', { lead: this.lead, turn: this.number, ...this.rate });
      return undefined;
    }
    if (step.fail) return this.fail(step.fail);
    if (step.breakBus) {
      for (const server of this.servers) server.child.kill('SIGKILL');
      return Promise.all(this.servers.map((server) => server.failed));
    }
    if (step.deaf) {
      process.removeAllListeners('SIGINT');
      process.on('SIGINT', () => log('ignored', { signal: 'SIGINT' }));
      return undefined;
    }
    if (step.exit !== undefined) return finish(step.exit);
    if (step.kill) {
      process.removeAllListeners(step.kill);
      process.kill(process.pid, step.kill);
      return sleep(60_000);
    }
    throw new Error(`fake-codex: unknown step ${JSON.stringify(step)}`);
  }

  fail(kind) {
    const { text, retries } = FAILURES[kind] ?? { text: kind, retries: 0 };
    for (let i = 1; i <= retries; i += 1) this.emit({ type: 'error', message: `Reconnecting... ${i}/${retries} (${text})` });
    this.emit({ type: 'error', message: text });
    this.emit({ type: 'turn.failed', error: { message: text } });
    if (this.rate) this.count();
    this.rollout.event('task_complete', { turn_id: this.id, last_agent_message: null, error: { message: text } });
    finish(1);
  }

  /** Ends the running command and everything it started. */
  stopCommands() {
    for (const child of this.running) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
}

let current = null;

/** Leaves the way Codex does: its MCP servers get SIGTERM. */
function finish(code) {
  for (const server of current?.servers ?? []) server.child.kill('SIGTERM');
  log('end', { lead: current?.lead, turn: current?.number, code });
  process.exit(code);
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  console.error('Reading additional input from stdin...');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function exec(argv, before) {
  const outer = parse(argv, EXEC_OPTIONS, { commands: ['resume', 'fork', 'review', 'help'], max: 1 });
  const resume = outer.rest[0] === 'resume';
  if (outer.rest.length > 0 && !resume) throw new UsageError(`fake-codex does not play \`exec ${outer.rest[0]}\``);
  const inner = resume ? parse(outer.rest.slice(1), RESUME_OPTIONS, { max: 2 }) : { options: {}, positionals: outer.positionals };
  const options = {};
  for (const part of [before, outer.options, inner.options]) {
    for (const [name, values] of Object.entries(part)) options[name] = [...(options[name] ?? []), ...values];
  }
  for (const mode of options['--sandbox'] ?? []) {
    if (!SANDBOX_MODES.includes(mode)) throw new UsageError(`invalid value '${mode}' for '--sandbox'`);
  }
  const { config, raw } = configOf(options);
  const cwd = path.resolve(options['--cd']?.at(-1) ?? process.cwd());
  const busEnv = config.mcp_servers?.codex_soma?.env ?? {};
  const lead = busEnv.CODEX_SOMA_LEAD_ID ?? 'orch';
  const refused = forbidden(options, config, raw);
  let [session, prompt] = resume ? inner.positionals : [null, inner.positionals[0]];
  const record = {
    command: resume ? 'resume' : 'exec', lead, argv: process.argv.slice(2), cwd, env: Object.keys(process.env).sort(),
    tmpdir: process.env.TMPDIR ?? null, session, prompt, config, model: options['--model']?.at(-1) ?? config.model ?? null,
  };
  if (refused) {
    log('invocation', { ...record, refused });
    console.error(`fake-codex: refused: ${refused}`);
    process.exit(2);
  }

  const piped = resume ? (prompt === '-' ? await readStdin() : '') : await readStdin();
  if (prompt === undefined || prompt === '-') prompt = piped;
  else if (piped) prompt += `\n\n<stdin>\n${piped}\n</stdin>`;
  if (!options['--skip-git-repo-check'] && !inGitRepo(cwd)) {
    log('invocation', { ...record, refused: 'not inside a git repo' });
    throw new CodexError('Not inside a trusted directory and --skip-git-repo-check was not specified.');
  }

  // Not a UUID: Codex looks for a thread of that name, finds none, and quietly starts a new one.
  const known = resume && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(session);
  if (known && !rolloutOf(session)) {
    log('invocation', { ...record, failed: 'unknown thread' });
    throw new CodexError(`Error: thread/resume: thread/resume failed: no rollout found for thread id ${session} (code -32600)`);
  }
  const thread = known ? session : uuid7();
  const writer = takeWriter(thread);
  if (writer !== null) {
    log('invocation', { ...record, failed: `thread is in use by ${writer}` });
    throw new CodexError(`Error: thread/resume: thread/resume failed: thread ${thread} already has an active writer (code -32600)`);
  }

  const servers = Object.entries(config.mcp_servers ?? {}).filter(([, each]) => each.enabled !== false)
    .map(([name, each]) => new McpServer(name, each, cwd));
  const problems = await Promise.all(servers.map((server) => server.start()));
  const broken = servers.flatMap((server, i) => (problems[i] && server.config.required ? [`${server.name}: ${problems[i]}`] : []));
  if (broken.length > 0) {
    log('invocation', { ...record, failed: broken.join('; ') });
    for (const server of servers) server.child.kill('SIGTERM');
    const why = `required MCP servers failed to initialize: ${broken.join(', ')}`;
    throw new CodexError(`${new Date().toISOString()} ERROR codex_core::session: Failed to create session: ${why}\n`
      + `Error: thread/start: thread/start failed: error creating thread: Fatal error: Failed to initialize session: ${why} (code -32603)`);
  }

  const number = claimTurn(lead);
  log('invocation', { ...record, turn: number, thread, tools: servers.flatMap((server) => (server.tools ?? []).map((tool) => tool.name)) });
  const steps = stepsFor(lead, number);
  if (!steps) {
    log('unscripted', { lead, turn: number, prompt });
    throw new CodexError(`fake-codex: no script for turn ${number} of ${lead}`, 2);
  }

  const rollout = known ? new Rollout(thread, rolloutOf(thread)) : Rollout.create(thread);
  const turn = new Turn({ lead, number, rollout, servers, config, model: record.model, cwd, json: Boolean(options['--json']) });
  current = turn;
  process.on('SIGINT', () => {
    turn.stopCommands();
    if (turn.uncounted) turn.count();
    rollout.event('turn_aborted', { turn_id: turn.id, reason: 'interrupted' });
    finish(1);
  });

  if (!known) {
    rollout.write('session_meta', {
      id: thread, session_id: thread, cwd, originator: 'codex_exec', cli_version: '0.174.0', source: 'exec', model_provider: 'fake',
    });
  }
  turn.emit({ type: 'thread.started', thread_id: thread });
  rollout.event('task_started', { turn_id: turn.id, model_context_window: 258400 });
  rollout.write('turn_context', { turn_id: turn.id, cwd, model: record.model, approval_policy: config.approval_policy, effort: config.model_reasoning_effort });
  rollout.write('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] });
  turn.emit({ type: 'turn.started' });
  for (const [index, step] of steps.entries()) {
    log('step', { lead, turn: number, index, step });
    await turn.play(step);
  }
  if (turn.lastMessage === null) await turn.play({ say: 'done' });
  turn.stopCommands();
  rollout.event('task_complete', { turn_id: turn.id, last_agent_message: turn.lastMessage });
  const { total_tokens: _, ...usage } = rollout.counted;
  turn.emit({ type: 'turn.completed', usage });
  if (options['--output-last-message']) fs.writeFileSync(options['--output-last-message'].at(-1), turn.lastMessage);
  if (!turn.json) console.log(turn.lastMessage);
  finish(0);
}

/**
 * What `sandbox-exec` needs to know to deny what a profile denies: SBPL text. Everything else is allowed. In codex the more
 * specific rule wins; in SBPL it is the later one.
 */
function denials({ filesystem = {} } = {}) {
  const home = process.env.HOME ?? '/';
  const rules = Object.entries(filesystem).filter(([name, access]) => typeof access === 'string' && !name.startsWith(':'));
  const depth = ([name]) => name.split('/').length;
  return ['(version 1)', '(allow default)', ...rules.sort((a, b) => depth(a) - depth(b)).map(([name, access]) => {
    const file = name.replace(/^~/, home);
    const pattern = file.replaceAll(/[.+^${}()|\\]/g, '\\$&').replaceAll('[!', '[^').replaceAll(/\*\*\/|\*\*|\*/g, (star) => ({ '**/': '(.*/)?', '**': '.*', '*': '[^/]*' })[star]);
    const where = file.includes('*') ? `(regex #"^${pattern}$")` : `(subpath ${JSON.stringify(file)})`;
    return `(${access === 'deny' ? 'deny' : 'allow'} file-read* ${where})`;
  })].join('');
}

/** `codex sandbox`: like the real one it leaves the command behind when it is killed. */
function sandbox(argv) {
  const { options, positionals } = parse(argv, SANDBOX_OPTIONS, { trailing: true });
  const { config, raw } = configOf(options);
  const profile = options['--permission-profile']?.at(-1);
  const cwd = path.resolve(options['--cd']?.at(-1) ?? process.cwd());
  const refused = raw.length > 0 ? `the value of ${raw.join(', ')} is not TOML` : null;
  log('invocation', { command: 'sandbox', argv: process.argv.slice(2), cwd, env: Object.keys(process.env).sort(), tmpdir: process.env.TMPDIR ?? null, profile, config, run: positionals, refused });
  if (refused) throw new CodexError(`fake-codex: refused: ${refused}`, 2);
  if (profile && !profile.startsWith(':') && !config.permissions?.[profile]) {
    throw new CodexError('Error: default_permissions requires a `[permissions]` table');
  }
  const [program, ...args] = fs.existsSync('/usr/bin/sandbox-exec')
    ? ['/usr/bin/sandbox-exec', '-p', denials(config.permissions?.[profile]), ...positionals] : positionals;
  const child = spawn(program, args, {
    cwd, stdio: 'inherit', env: { ...process.env, CODEX_SANDBOX: 'seatbelt', CODEX_SANDBOX_NETWORK_DISABLED: '1' },
  });
  child.once('error', () => {
    console.error(`sandbox-exec: execvp() of '${positionals[0]}' failed: No such file or directory`);
    process.exit(71);
  });
  child.once('exit', (code, signal) => {
    log('sandbox-end', { code, signal });
    process.exit(code ?? 128 + os.constants.signals[signal]);
  });
}

function login(argv) {
  const { positionals } = parse(argv, LOGIN_OPTIONS, { max: 1 });
  log('invocation', { command: 'login', argv: process.argv.slice(2), env: Object.keys(process.env).sort() });
  if (positionals[0] !== 'status') throw new UsageError(`fake-codex does not play \`login ${positionals[0] ?? ''}\``);
  const loggedIn = script.login !== false;
  console.error(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exit(loggedIn ? 0 : 1);
}

async function play(argv) {
  const { options, positionals, rest } = parse(argv, EXEC_OPTIONS, { commands: ['exec', 'e', 'sandbox', 'login'], max: 1 });
  if (options['--version']) {
    console.log(`codex-cli ${script.version ?? '0.174.0'}`);
    return;
  }
  const [command, ...args] = rest;
  if (command === 'exec' || command === 'e') await exec(args, options);
  else if (command === 'sandbox') sandbox(args);
  else if (command === 'login') login(args);
  else throw new UsageError(`fake-codex does not play \`codex ${positionals[0] ?? '(the TUI)'}\``);
}

/** Runs one `codex` command line, taken from process.argv. */
export async function main() {
  home = process.env.FAKE_CODEX_DIR;
  delete process.env.FAKE_CODEX_DIR;
  script = JSON.parse(fs.readFileSync(path.join(home, 'script.json'), 'utf8'));
  try {
    await play(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      log('invocation', { command: 'usage-error', argv: process.argv.slice(2), refused: error.message });
      console.error(`error: ${error.message}\n\nFor more information, try '--help'.`);
      process.exit(2);
    }
    if (error instanceof CodexError) {
      console.error(error.message);
      process.exit(error.code);
    }
    log('crash', { error: error.stack });
    throw error;
  }
}
