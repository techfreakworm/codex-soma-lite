import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createWorld, isAlive, needsTmux, sleep, waitFor, world } from '../helpers.mjs';
import {
  classifyFailure, descendants, endLeftovers, familyOf, isThreadId, leadArgv, leadEnv, orchArgv, orphansIn, parseEvent, processDeps, renderEvent, run, runCodex,
  sweep, tomlString, tomlValue,
} from '../../lib/codex.mjs';

const THREAD = '019a0000-0000-7000-8000-000000000001';
const bus = { node: '/n/node', script: '/p/bin/codex-soma-bus.mjs', env: { CODEX_SOMA_HOME: '/r', CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'task-1' } };
const PROFILE = { extends: ':workspace', filesystem: { '/g/objects': 'write' } };
const lead = (extra = {}) => leadArgv({
  prompt: 'Do it.', model: 'gpt-6-luna', effort: 'low', profile: PROFILE, tmp: '/r/leads/task-1/tmp', instructions: 'Rules', bus, ...extra,
});
/** The value given to `-c key=…`. */
const setting = (argv, key) => {
  const at = argv.findIndex((arg, i) => argv[i - 1] === '-c' && arg.startsWith(`${key}=`));
  return at < 0 ? undefined : argv[at].slice(key.length + 1);
};

// ---------------------------------------------------------------------------------------------------------------- toml

test('tomlString escapes what a TOML basic string cannot hold, and keeps the rest readable', () => {
  assert.equal(tomlString('plain ✓'), '"plain ✓"');
  assert.equal(tomlString('a "b" \\ c\n\td'), '"a \\"b\\" \\\\ c\\n\\td"');
  assert.equal(tomlString('\u0000\u001b\u007f'), '"\\u0000\\u001b\\u007f"');
  assert.equal(tomlString('x\ud800y'), '"x\\ufffdy"', 'TOML has no way to write half a surrogate pair');
  assert.equal(tomlString('😀'), '"😀"');
});

test('tomlValue writes inline tables whose keys may hold dots, slashes and spaces', () => {
  assert.equal(tomlValue({ command: 'x', args: ['a', 'b'], required: true, n: 1.5, 'a.b/c': 'd' }), '{command="x",args=["a","b"],required=true,n=1.5,"a.b/c"="d"}');
  assert.throws(() => tomlValue(null), /TOML/);
  assert.throws(() => tomlValue(Number.NaN), /TOML/);
});

// ---------------------------------------------------------------------------------------------------------------- argv

test('a lead starts with the launch line of the plan', () => {
  assert.deepEqual(lead(), [
    'exec', '--json', '--ignore-user-config', '--ignore-rules',
    '--disable', 'apps', '--disable', 'plugins', '--disable', 'goals', '--disable', 'image_generation',
    '--disable', 'sleep_tool', '--disable', 'unbounded_connection_retries',
    '-m', 'gpt-6-luna', '-c', 'model_reasoning_effort="low"', '-c', 'approval_policy="never"',
    '-c', 'allow_login_shell=false', '-c', 'agents.enabled=false', '-c', 'web_search="disabled"', '-c', 'skills.include_instructions=false',
    '-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__codex_soma"]', '-c', 'tools.experimental_request_user_input.enabled=false',
    '-c', 'mcp_servers.codex_soma={command="/n/node",args=["/p/bin/codex-soma-bus.mjs"],env={CODEX_SOMA_HOME="/r",CODEX_SOMA_ROLE="lead",CODEX_SOMA_LEAD_ID="task-1"},required=true,startup_timeout_sec=20,tool_timeout_sec=120,default_tools_approval_mode="approve"}',
    '-c', 'developer_instructions="Rules"',
    '-c', 'default_permissions="soma"', '-c', 'permissions.soma={extends=":workspace",filesystem={"/g/objects"="write"}}',
    '-c', 'shell_environment_policy.set={TMPPREFIX="/r/leads/task-1/tmp/zsh",HF_TOKEN_PATH="/r/leads/task-1/tmp/no-huggingface-login",GIT_CONFIG_COUNT="5",GIT_CONFIG_KEY_0="gc.auto",GIT_CONFIG_VALUE_0="0",GIT_CONFIG_KEY_1="maintenance.auto",GIT_CONFIG_VALUE_1="false",GIT_CONFIG_KEY_2="core.fsmonitor",GIT_CONFIG_VALUE_2="false",GIT_CONFIG_KEY_3="commit.gpgsign",GIT_CONFIG_VALUE_3="false",GIT_CONFIG_KEY_4="tag.gpgsign",GIT_CONFIG_VALUE_4="false"}',
    '--', 'Do it.',
  ]);
});

test('what the limits say about the shell reaches the shell, for a lead and for the orchestrator', () => {
  const shell = { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/r/state/gitconfig' };
  assert.match(setting(lead({ shell }), 'shell_environment_policy.set'), /^\{TMPPREFIX=.*,PATH="\/usr\/bin:\/bin",GIT_CONFIG_GLOBAL="\/r\/state\/gitconfig"\}$/);
  const orch = (extra) => setting(orchArgv({ prompt: 'p', model: 'm', effort: 'e', profile: { extends: ':read-only' }, instructions: 'i', bus, ...extra }), 'shell_environment_policy.set');
  assert.deepEqual([orch({ shell }), orch({ shell: {} }), orch({})], ['{PATH="/usr/bin:/bin",GIT_CONFIG_GLOBAL="/r/state/gitconfig"}', undefined, undefined]);
});

test('no command line can open the network without the proxy, a list of hosts and the limited mode', () => {
  const network = { enabled: true, mode: 'limited', domains: { 'a.org': 'allow' } };
  const online = lead({ profile: { ...PROFILE, network } });
  assert.match(online.join(' '), /--enable network_proxy/);
  assert.match(setting(online, 'permissions.soma'), /network=\{enabled=true,mode="limited",domains=\{"a\.org"="allow"\}\}/);
  assert.match(setting(online, 'shell_environment_policy.set'), /npm_config_cache="\/r\/leads\/task-1\/tmp\/npm"/, 'the usual cache is in the home, where a lead can\'t write');
  for (const bad of [true, {}, { enabled: true }, { ...network, domains: {} }, { ...network, mode: 'full' }, { enabled: true, mode: 'limited' }, { ...network, domains: { '*': 'allow' } }]) {
    for (const build of [lead, (extra) => orchArgv({ prompt: 'p', model: 'm', effort: 'e', instructions: 'i', bus, ...extra })]) {
      assert.throws(() => build({ profile: { ...PROFILE, network: bad } }), { code: 'E_PROFILE' }, JSON.stringify(bad));
    }
  }
  for (const argv of [lead(), orchArgv({ prompt: 'p', model: 'm', effort: 'e', profile: PROFILE, instructions: 'i', bus })]) assert.doesNotMatch(argv.join(' '), /network/);
  assert.deepEqual([{}, { webSearch: false }, { webSearch: true }].map((extra) => setting(lead(extra), 'web_search')), ['"disabled"', '"disabled"', '"live"']);
});

test('a resume is the same line with the thread id, and a prompt can start with a dash', () => {
  const start = lead();
  const resume = lead({ threadId: THREAD, prompt: '--yes' });
  assert.deepEqual(resume.slice(0, 3), ['exec', 'resume', THREAD]);
  assert.deepEqual(resume.slice(3, -2), start.slice(1, -2));
  assert.deepEqual(resume.slice(-2), ['--', '--yes']);
});

test('a thread id that is not a UUID is refused: codex would silently start an empty thread', () => {
  for (const bad of ['', 'last', 'task-1', `${THREAD}x`, 7]) {
    assert.equal(isThreadId(bad), false);
    assert.throws(() => lead({ threadId: bad }), { code: 'E_THREAD_ID' });
  }
  assert.equal(isThreadId(THREAD), true);
});

test('the orchestrator gets a read-only sandbox, no writable roots and may start outside a repository', () => {
  const argv = orchArgv({ prompt: 'p', model: 'm', effort: 'high', profile: { extends: ':read-only' }, instructions: 'i', bus });
  assert.equal(setting(argv, 'permissions.soma'), '{extends=":read-only"}');
  assert.ok(argv.includes('--skip-git-repo-check'));
  assert.ok(orchArgv({ profile: { extends: ':read-only' }, threadId: THREAD, prompt: 'p', model: 'm', effort: 'high', instructions: 'i', bus }).includes('--skip-git-repo-check'));
});

test('no argument list can switch the sandbox or approvals off', () => {
  for (const argv of [lead(), lead({ threadId: THREAD }), orchArgv({ profile: { extends: ':read-only' }, prompt: 'p', model: 'm', effort: 'high', instructions: 'i', bus })]) {
    assert.ok(!argv.some((arg) => /^--(dangerously|yolo|full-auto|approve-for-me|trust|add-dir)/.test(arg) || arg.includes('danger-full-access')));
    assert.equal(setting(argv, 'approval_policy'), '"never"');
  }
});

test('leads inherit a short list of variables and their own temp folder, never a secret', () => {
  const env = leadEnv({ HOME: '/h', PATH: '/b', USER: 'u', LANG: 'C', CODEX_HOME: '/c', OPENAI_API_KEY: 'x', AWS_SECRET: 'y', SSH_AUTH_SOCK: '/a/agent', TMPDIR: '/tmp/t', TMUX: 't', SHELL: '' }, { tmp: '/r/tmp' });
  assert.deepEqual(env, { HOME: '/h', PATH: '/b', USER: 'u', LANG: 'C', CODEX_HOME: '/c', TMPDIR: '/r/tmp', TERM: 'dumb', HF_TOKEN_PATH: '/r/tmp/no-huggingface-login' });
  assert.throws(() => leadEnv({ HOME: '/h' }, { tmp: '/t' }), { code: 'E_ENV' }, 'without PATH nothing would start');
});

// -------------------------------------------------------------------------------------------------------------- events

const line = (value) => parseEvent(JSON.stringify(value));

test('parseEvent names the events the runner acts on', () => {
  assert.deepEqual(line({ type: 'thread.started', thread_id: THREAD }), { kind: 'thread', threadId: THREAD });
  assert.deepEqual(line({ type: 'turn.completed', usage: { input_tokens: 5 } }), { kind: 'completed', usage: { input_tokens: 5 } });
  assert.deepEqual(line({ type: 'turn.failed', error: { message: 'no' } }), { kind: 'failed', message: 'no' });
  assert.deepEqual(line({ type: 'error', message: 'Reconnecting... 1/5' }), { kind: 'notice', message: 'Reconnecting... 1/5' });
  assert.deepEqual(line({ type: 'item.completed', item: { type: 'agent_message', text: 'hi' } }), { kind: 'item', phase: 'completed', item: { type: 'agent_message', text: 'hi' } });
  assert.deepEqual(line({ type: 'new.thing' }), { kind: 'other', type: 'new.thing' });
  assert.equal(parseEvent('Reading additional input'), null);
  assert.equal(parseEvent('42'), null);
});

test('renderEvent prints short lines and never passes terminal control codes through', () => {
  const show = (value) => renderEvent(line(value));
  assert.match(show({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -c "npm test"' } }), /\$ npm test/);
  assert.equal(show({ type: 'item.completed', item: { type: 'command_execution', command: 'x', exit_code: 0, aggregated_output: 'lots' } }), null);
  assert.match(show({ type: 'item.completed', item: { type: 'command_execution', command: 'x', exit_code: 2, aggregated_output: 'a\nboom' } }), /exit 2[\s\S]*boom/);
  assert.match(show({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'soma_report', arguments: { type: 'MILESTONE' }, status: 'completed' } }), /soma_report MILESTONE/);
  assert.match(show({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'soma_ask', arguments: {}, status: 'failed', error: { message: 'Transport closed' } } }), /Transport closed/);
  assert.equal(show({ type: 'item.completed', item: { type: 'agent_message', text: 'a\u001b]0;owned\u0007b\u001b[31m' } }), 'a]0;ownedb[31m');
  assert.match(show({ type: 'turn.completed', usage: { input_tokens: 208692, cached_input_tokens: 189006, output_tokens: 829 } }), /209k in.*189k cached.*829 out/);
  assert.equal(renderEvent({ kind: 'other', type: 'x' }), null);
});

// ------------------------------------------------------------------------------------------------------------ failures

test('failures are classified from the texts the real codex prints', () => {
  const now = 1_000_000;
  const cls = (input) => classifyFailure({ exitCode: 1, signal: null, sawThread: true, now, ...input })?.class ?? null;
  assert.equal(cls({ exitCode: 0 }), null);
  assert.equal(cls({ failedMessage: 'You’ve hit your usage limit. Upgrade to Pro … try again at 9:03 AM.' }), 'usage-limit');
  assert.equal(cls({ failedMessage: 'unexpected status 401 Unauthorized: bad credentials, url: …' }), 'auth');
  assert.equal(cls({ failedMessage: 'Connection failed: error sending request' }), 'network');
  assert.equal(cls({ failedMessage: 'exceeded retry limit, last status: 429 Too Many Requests' }), 'transient');
  assert.equal(cls({ failedMessage: 'something new' }), 'transient');
  assert.equal(cls({ stderr: 'thread-store conflict: thread x already has an active writer', sawThread: false }), 'thread-busy');
  assert.equal(cls({ stderr: 'Failed to create session: required MCP servers failed to initialize: codex_soma: No such file', sawThread: false }), 'bus');
  assert.equal(cls({ stderr: 'Error: thread/resume: thread/resume failed: no rollout found for thread id x (code -32600)', sawThread: false }), 'thread');
  assert.equal(cls({ exitCode: 2, sawThread: false }), 'config');
  assert.equal(cls({ sawThread: false, stderr: 'Error loading config.toml' }), 'config');
  assert.equal(cls({ exitCode: null, signal: 'SIGKILL' }), 'crash');
  assert.equal(cls({ exitCode: 101 }), 'crash');
  assert.equal(cls({ exitCode: 1 }), 'transient');
});

test('a usage limit lasts until the full windows reset, or for the fallback when none is', () => {
  const now = 1_000_000_000;
  const window = (used_percent, inSeconds) => ({ used_percent, window_minutes: 300, resets_at_s: now / 1000 + inSeconds });
  const until = (rate) => classifyFailure({ exitCode: 1, failedMessage: 'hit your usage limit', sawThread: true, now, rate, fallbackMs: 60_000 }).until;
  assert.equal(until({ primary: window(40, 100), secondary: window(100, 9000) }), now + 9_000_000);
  assert.equal(until({ primary: window(100, -5), secondary: null }), now + 60_000, 'a reset in the past says nothing');
  assert.equal(until({ primary: window(100, -5), secondary: window(40, 600_000) }), now + 60_000, 'and is no reason to wait a week for the other one');
  assert.equal(until({ primary: window(60, 100), secondary: window(40, 600_000) }), now + 60_000, 'numbers that do not explain the limit');
  assert.equal(until({ primary: window(100, 100), secondary: window(100, 9000) }), now + 9_000_000, 'both have to be over');
  assert.equal(until(null), now + 60_000);
});

// ----------------------------------------------------------------------------------------------------------- processes

/** Puts a script called `codex` first on PATH of a private folder, and returns the environment to run it with. */
function fakeBinary(name, body) {
  const dir = path.join(world.dir, `bin-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'codex'), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  return { ...world.env, PATH: `${dir}:${world.env.PATH}` };
}
const files = (name) => ({ turnsFile: path.join(world.dir, `${name}.jsonl`), stderrFile: path.join(world.dir, `${name}.err`) });

test('runCodex hands over events in order, keeps the raw stream and the end of stderr', async () => {
  const env = fakeBinary('ok', `
    process.stdout.write('{"type":"thread.started","thread_id":"t"}\\nnot json\\n{"type":"turn.com');
    setTimeout(() => { process.stdout.write('pleted","usage":{}}\\n{"type":"error","message":"no newline"}'); process.stderr.write('\\u001b[31mwarned ' + process.argv.slice(2).join(' ')); process.exitCode = 3; }, 30);`);
  const seen = [];
  const run = runCodex({ argv: ['exec', 'x'], env, cwd: world.dir, onEvent: (event) => seen.push(event.kind), ...files('ok') });
  assert.ok(run.pid > 0);
  assert.deepEqual(await run.done, { exitCode: 3, signal: null, stderr: '\u001b[31mwarned exec x', stopped: null, trouble: null });
  assert.deepEqual(seen, ['thread', 'completed', 'notice']);
  assert.equal(fs.readFileSync(files('ok').turnsFile, 'utf8').split('\n').length, 5);
  assert.equal(fs.readFileSync(files('ok').stderrFile, 'utf8'), '[31mwarned exec x\n', 'it is read on a terminal');
});

test('a missing codex is an ordinary result, not an exception', async () => {
  const result = await runCodex({ argv: [], env: { PATH: '/nonexistent' }, cwd: world.dir, ...files('none') }).done;
  assert.equal(result.exitCode, 127);
  assert.match(result.stderr, /codex.*ENOENT|ENOENT.*codex/);
});

test('stop interrupts first, and remembers that it did', async () => {
  const env = fakeBinary('polite', "process.on('SIGINT', () => process.exit(1)); console.log('{\"type\":\"turn.started\"}'); setInterval(() => {}, 1000);");
  const run = runCodex({ argv: [], env, cwd: world.dir, onEvent: () => run.stop('budget'), ...files('polite') });
  assert.deepEqual(await run.done, { exitCode: 1, signal: null, stderr: '', stopped: 'budget', trouble: null });
});

test('codex is stopped when nobody can write down or act on what it says', async () => {
  const env = fakeBinary('talks', "process.on('SIGINT', () => process.exit(1)); setInterval(() => console.log('{\"type\":\"turn.started\"}'), 20);");
  const start = (more) => runCodex({ argv: [], env, cwd: world.dir, ...files('talks'), ...more }).done;
  const full = await start({ turnsFile: world.dir }); // as good as a full disk
  assert.deepEqual([full.stopped, full.trouble.code], ['trouble', 'EISDIR']);
  let seen = 0;
  const broken = await start({ onEvent: () => { seen += 1; throw new Error('fleet.json is damaged'); } });
  assert.deepEqual([broken.stopped, broken.trouble.message, seen], ['trouble', 'fleet.json is damaged', 1]);
});

test('stop kills a codex that ignores it, and the command it left in a process group of its own', async () => {
  const note = path.join(world.dir, 'orphan.pid');
  const env = fakeBinary('stubborn', `
    process.on('SIGINT', () => {});
    const child = require('node:child_process').spawn('sleep', ['300'], { detached: true, stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(note)}, String(child.pid));
    console.log('{"type":"turn.started"}'); setInterval(() => {}, 1000);`);
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const run = runCodex({ argv: [], env, cwd: world.dir, onEvent: started, graceMs: 100, ...files('stubborn') });
  await ready;
  const orphan = Number(fs.readFileSync(note, 'utf8'));
  assert.ok(isAlive(orphan));
  const result = await run.stop('stop');
  assert.equal(result.signal, 'SIGKILL');
  await waitFor(() => !isAlive(orphan), { timeout: 3000, what: 'the orphan to die' });
});

test('descendants follows the process tree, whatever group a process is in', async () => {
  const table = '  1     0 Mon Dec 21 01:00:00 2026\n 10     1 Tue Dec 22 10:00:00 2026\n 11    10 Tue Dec 22 10:00:01 2026\n 12    11 Tue Dec  1 10:00:02 2026\n 20     1 Tue Dec 22 10:00:03 2026\n';
  assert.deepEqual(await descendants(10, { ps: async () => table }), [
    { pid: 11, start: Date.parse('2026-12-22T10:00:01Z') }, { pid: 12, start: Date.parse('2026-12-01T10:00:02Z') },
  ]);
});

test('a family is everything that was ever below codex and is still there, also what has got another parent since', async () => {
  const at = (s) => Date.parse(`2026-12-22T10:00:0${s}Z`);
  const row = (pid, parent, s) => `${pid} ${parent} Tue Dec 22 10:00:0${s} 2026\n`;
  const deps = { ps: async () => row(10, 1, 0) + row(11, 10, 1) + row(12, 1, 2) + row(13, 12, 3) + row(14, 1, 9) };
  const known = [{ pid: 11, start: at(1) }, { pid: 12, start: at(2) }, { pid: 14, start: at(4) }, { pid: 15, start: at(5) }];
  const pids = async (root) => (await familyOf(root, known, deps)).map(({ pid }) => pid).sort();
  assert.deepEqual(await pids(10), [11, 12, 13], '14 is somebody else by now, and 15 is gone');
  assert.deepEqual(await pids(null), [11, 12, 13], 'also when codex itself is gone');
});

test('sweep spares a pid that now belongs to another process', async () => {
  const killed = [];
  const deps = { ps: async () => '', pidStart: (pid) => ({ 5: 1000, 6: 900_000 })[pid] ?? null, kill: (pid) => killed.push(pid) };
  assert.deepEqual(await sweep([{ pid: 5, start: 1000 }, { pid: 6, start: 1000 }, { pid: 7, start: 1000 }], deps), [5]);
  assert.deepEqual(killed, [5]);
});

test('orphans are found by the folder they work in, and only the lead\'s own', needsTmux, async (t) => {
  const w = createWorld({ t, label: 'orphans' });
  const tree = path.join(w.dir, 'tree');
  const elsewhere = path.join(w.dir, 'tree-2');
  for (const dir of [path.join(tree, 'sub'), elsewhere]) fs.mkdirSync(dir, { recursive: true });
  /** Start `sleep` in `cwd` from a process that is gone a moment later, as codex is after a crash. */
  const orphan = async (cwd, program = 'sleep', args = ['60']) => {
    const code = `const c = require('node:child_process').spawn(${JSON.stringify(program)}, ${JSON.stringify(args)}, { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' }); console.log(c.pid); c.unref();`;
    const pid = Number((await run(process.execPath, ['-e', code], { env: w.env })).stdout);
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ } });
    return pid;
  };
  const early = await orphan(tree);
  await sleep(2100); // process start times are whole seconds
  const since = Date.now();
  const [top, sub] = [await orphan(tree), await orphan(path.join(tree, 'sub'))];
  const other = await orphan(elsewhere);
  const child = spawn('sleep', ['60'], { cwd: tree });
  t.after(() => child.kill('SIGKILL'));
  // Somebody opened the worktree in an editor. It has no parent, and its own name says nothing about where it is from.
  const app = path.join(w.dir, 'Some Editor.app/Contents/MacOS');
  fs.mkdirSync(app, { recursive: true });
  fs.copyFileSync(process.execPath, path.join(app, 'editor'), fs.constants.COPYFILE_FICLONE);
  const editor = await orphan(tree, path.join(app, 'editor'), ['-e', 'setTimeout(() => {}, 60000)']);
  // Somebody ran `codex-soma up` while standing in the worktree. This server has no parent either.
  await run('tmux', ['-L', w.socket, 'new-session', '-d', '-s', 'x', 'sleep 60'], { cwd: tree, env: w.env });

  const found = async (range, places = [tree]) => (await orphansIn(places, range)).map(({ pid }) => pid).sort();
  assert.deepEqual(await found({ since, until: Date.now() }), [top, sub].sort(), 'not a child of somebody, not one in another folder, not an app, not tmux');
  assert.deepEqual(await found({ since: 0, until: since - 2000 }), [early], 'and only what was started in that time');
  assert.deepEqual(await found({ since: 0, until: 1 }), []);
  assert.deepEqual(await found({ since, until: Date.now() }, [tree, elsewhere, '/not/there']), [top, sub, other].sort(), 'a lead has more places than one');

  const nameless = { ...processDeps, whereabouts: async (pids) => Object.fromEntries(Object.entries(await processDeps.whereabouts(pids)).map(([pid, { cwd }]) => [pid, { cwd }])) };
  assert.ok(!(await orphansIn([tree], { since, until: Date.now() }, nameless)).some(({ pid }) => pid === editor), 'the name in ps will do when there is no other');
  const ended = await endLeftovers({ places: [tree], since, until: Date.now(), known: [] });
  await waitFor(() => !isAlive(top) && !isAlive(sub), { what: 'both to end' });
  assert.ok(isAlive(early) && isAlive(child.pid) && isAlive(editor));
  const root = fs.realpathSync(tree);
  assert.deepEqual(ended.sort((a, b) => a.pid - b.pid), [{ pid: top, program: '/bin/sleep', cwd: root }, { pid: sub, program: '/bin/sleep', cwd: path.join(root, 'sub') }].sort((a, b) => a.pid - b.pid), 'whoever wonders can look it up');
  assert.equal((await run('tmux', ['-L', w.socket, 'has-session', '-t', 'x'], { env: w.env })).code, 0);
});

test('nobody else\'s orphan is ended, nor a terminal server, nor whatever we run in', async () => {
  const me = process.getuid();
  const row = (pid, parent, uid, program) => `${pid} ${parent} Tue Dec 22 10:00:00 2026 ${uid} ${program}\n`;
  const table = row(10, 1, me, 'node') + row(20, 1, me + 1, 'node') + row(30, 1, me, '/bin/zsh') + row(31, 30, me, 'node') + row(40, 1, me, '/opt/homebrew/bin/tmux')
    + row(41, 1, me, '/usr/bin/SCREEN') + row(42, 1, me, 'zellij') + row(50, 30, me, 'node');
  const deps = { ...processDeps, pid: 31, ps: async () => table, whereabouts: async (pids) => Object.fromEntries(pids.map((pid) => [pid, { cwd: fs.realpathSync(world.dir), program: 'x' }])) };
  const found = await orphansIn([world.dir], { since: 0, until: Date.parse('2026-12-23T00:00:00Z') }, deps);
  assert.deepEqual(found.map(({ pid }) => pid), [10], '20 is somebody else\'s, 30 is the shell that we were started from, and 50 has a parent');
});

test('run returns what a command printed, and never throws', async () => {
  assert.deepEqual(await run('/bin/sh', ['-c', 'echo out; echo err >&2; exit 4']), { code: 4, signal: null, stdout: 'out\n', stderr: 'err\n', timedOut: false });
  const missing = await run('no-such-command', []);
  assert.deepEqual([missing.code, missing.signal, /ENOENT/.test(missing.stderr)], [null, null, true], 'it has no exit code, because it never ran');
  const slow = await run('sleep', ['30'], { timeoutMs: 50 });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.signal, 'SIGKILL');
});

test('run ends with its command, not with what the command left running', async () => {
  const started = Date.now();
  const server = await run('/bin/sh', ['-c', 'sleep 20 & echo $!; exit 3'], { group: true });
  assert.equal(server.code, 3);
  await waitFor(() => !isAlive(Number(server.stdout)), { what: 'the rest of the group to be ended' });
  // A daemon leaves the group, and still holds the pipe.
  const daemon = "const c = require('node:child_process').spawn('sleep', ['20'], { detached: true, stdio: 'inherit' }); console.log(c.pid); c.unref();";
  const left = await run(process.execPath, ['-e', daemon], { group: true });
  process.kill(Number(left.stdout));
  assert.equal(left.code, 0);
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});

test('run can be interrupted, and then nothing of the command is left', async () => {
  const note = path.join(world.dir, 'interrupted.pid');
  const stop = new AbortController();
  const running = run('/bin/sh', ['-c', `sleep 60 & echo $! > ${note}; wait`], { group: true, signal: stop.signal });
  const child = await waitFor(() => fs.existsSync(note) && Number(fs.readFileSync(note, 'utf8')), { what: 'the command' });
  stop.abort();
  const { code, aborted, timedOut } = await running;
  assert.deepEqual([code, aborted, timedOut], [null, true, false]);
  await waitFor(() => !isAlive(child), { what: 'its child to be ended' });
  assert.equal((await run('true', [], { signal: stop.signal })).aborted, true, 'nothing is started for somebody who has already given up');
});

test('run keeps the end of a very long output', async () => {
  const { stdout } = await run('/bin/sh', ['-c', 'head -c 9500000 /dev/zero | tr "\\0" x; echo the end']);
  assert.ok(stdout.endsWith('the end\n'));
  assert.ok(stdout.length < 9_000_000);
});
