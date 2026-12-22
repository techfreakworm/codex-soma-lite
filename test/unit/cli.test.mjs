import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CLI, createRepo, createWorld, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { run } from '../../lib/codex.mjs';
import { appendEvent, readStream } from '../../lib/events.mjs';
import { getRow, readFleet, updateFleet } from '../../lib/fleet.mjs';
import { pidStart, readJson, withLock, writeJsonAtomic } from '../../lib/fsutil.mjs';
import { pending } from '../../lib/mailbox.mjs';
import { paths } from '../../lib/paths.mjs';
import { createTmux } from '../../lib/tmux.mjs';
import { prepare, recordTree } from '../../lib/worktree.mjs';

/** A world with one repository in its config and a `codex` that answers what the CLI asks it. */
function scene(t, settings = {}) {
  const w = createWorld({ t, label: 'cli' });
  const p = paths(w.home);
  const repo = createRepo(w);
  writeJsonAtomic(p.config, { ...settings, repos: { app: { path: repo.dir } } });
  fs.writeFileSync(path.join(w.bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2); const config = process.env.CODEX_HOME + '/config.toml';
fs.appendFileSync(${JSON.stringify(path.join(w.dir, 'codex-calls'))}, JSON.stringify(args) + '\\n');
if (args[0] === '--version') console.log('codex-cli 0.174.0');
if (args[0] === 'login') { if (fs.existsSync(process.env.HOME + '/logged-out')) process.exit(1); console.log('Logged in using ChatGPT'); }
if (args[0] === 'debug') console.log(JSON.stringify({ models: [['gpt-6.3-astra', 'code_mode_only', ['low', 'high']], ['gpt-6-luna', 'code_mode_only', ['low']], ['gpt-5.5', undefined, ['low']]]
  .filter(([slug]) => !(slug === 'gpt-6.3-astra' && fs.existsSync(process.env.HOME + '/logged-out'))).map(([slug, tool_mode, levels]) => ({ slug, tool_mode, supported_reasoning_levels: levels.map((effort) => ({ effort })) })) }));
if (args[0] === 'mcp') fs.appendFileSync(config, '[mcp_servers.codex_soma]\\n');
if (args[0] === 'sandbox' && args.includes('/bin/bash')) process.exit(require('node:child_process').spawnSync('/bin/bash', args.slice(args.indexOf('/bin/bash') + 1), { stdio: 'inherit' }).status);
if (args[0] === 'sandbox' && args.includes('git')) process.exit(require('node:child_process').spawnSync('git', args.slice(args.lastIndexOf('git') + 1), { stdio: 'inherit' }).status);
if (args[0] === 'sandbox') console.log(process.env.HOME && fs.existsSync(process.env.HOME + '/leaky') ? '~/.ssh\\ntried' : 'tried');
if (args[0] === 'app-server') require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line); if (m.id === undefined) return;
  if (m.method === 'config/batchWrite') for (const e of m.params.edits) fs.appendFileSync(config, e.keyPath + ' = ' + JSON.stringify(e.value) + '\\n');
  console.log(JSON.stringify({ id: m.id, result: { status: 'ok' } }));
});
`, { mode: 0o755 });
  const cli = async (...args) => {
    const { code, stdout, stderr } = await run(process.execPath, [CLI, ...args], { env: w.env, cwd: w.dir, timeoutMs: 30_000 });
    return { code, out: stdout, err: stderr };
  };
  const ok = async (...args) => { const r = await cli(...args); assert.equal(r.code, 0, `${args.join(' ')}: ${r.err}`); return r.out; };
  const file = (name, text) => { fs.writeFileSync(path.join(w.dir, name), text); return name; };
  return { w, p, repo, cli, ok, file, row: (id) => getRow(readFleet(w.home), id), set: (id, change) => updateFleet(w.home, (fleet) => { Object.assign(getRow(fleet, id), change); }) };
}
const TASKS = JSON.stringify([{ id: 'a', title: 'First', repo: 'app', brief: 'Do it.' }, { id: 'b', title: 'Second', repo: 'nope', brief: 'x' }]);

test('without a command it explains itself; with a wrong one it exits 1', async (t) => {
  const s = scene(t);
  assert.match(await s.ok(), /codex-soma <command>[\s\S]*enqueue[\s\S]*attach/);
  assert.match(await s.ok('--version'), /^0\.1\.0/);
  for (const args of [['explode'], ['kill'], ['status', '--nope'], ['budget', 'a'], ['enqueue'], ['answer', 'a']]) {
    const { code, err } = await s.cli(...args);
    assert.equal(code, 1, args.join(' '));
    assert.ok(err.trim().split('\n').length <= 3 && !/at .*\.mjs/.test(err), `a message, not a stack trace: ${err}`);
  }
});

test('status says what a task waits for, and what somebody has to do about it', async (t) => {
  const s = scene(t);
  s.file('two.json', JSON.stringify([{ id: 'b', title: 'On top', repo: 'app', brief: 'x', base_branch: 'soma/a' }, { id: 'a', title: 'First', repo: 'app', brief: 'x' }]));
  await s.ok('enqueue', '--file', 'two.json');
  assert.match(await s.ok('status'), /b +queued .* waits for a$/m);
  assert.equal(JSON.parse(await s.ok('status', '--json')).leads.find(({ id }) => id === 'b').waits_for, 'a');
  s.set('a', { status: 'killed' });
  assert.match(await s.ok('status'), /b +queued .* waits for a, which was killed: codex-soma resume a, or codex-soma kill b$/m);
});

test('a lead that was started a moment ago is starting, and one without a runner later on has lost it', async (t) => {
  const s = scene(t);
  s.file('tasks.json', JSON.stringify([{ id: 'a', title: 'First', repo: 'app', brief: 'Do it.' }]));
  await s.ok('enqueue', '--file', 'tasks.json');
  writeJsonAtomic(s.p.lead('a').runner, { pid: 999_999, start: 5, phase: 'turn', beat: 1 }); // of the runner before
  s.set('a', { status: 'running', launched_at: Date.now() });
  assert.match(await s.ok('status'), /a +running .* starting$/m);
  s.set('a', { launched_at: Date.now() - 60_000 });
  assert.match(await s.ok('status'), /a +running .* its runner is gone$/m);
});

test('init makes the state root once and never overwrites the settings', async (t) => {
  const s = scene(t);
  fs.rmSync(s.w.home, { recursive: true });
  assert.match(await s.ok('init'), /codex-soma\.json/);
  assert.deepEqual(readJson(s.p.config).repos, {});
  writeJsonAtomic(s.p.config, { max_leads: 7 });
  await s.ok('init');
  assert.deepEqual(readJson(s.p.config), { max_leads: 7 });
});

test('init --register adds the bus to codex and shows what changed', async (t) => {
  const s = scene(t);
  fs.writeFileSync(path.join(s.w.codexHome, 'config.toml'), 'model = "x"\n');
  const out = await s.ok('init', '--register');
  assert.match(out, /\+ \[mcp_servers\.codex_soma\]\n\+ mcp_servers\.codex_soma\.env_vars = \["TMUX","TMUX_PANE"\]/);
  assert.ok(!out.includes('model = "x"'), 'only what changed');
  assert.match(await s.ok('init', '--register'), /config\.toml had all of it already/);
  const add = fs.readFileSync(path.join(s.w.dir, 'codex-calls'), 'utf8').split('\n').map((l) => l && JSON.parse(l)).find((a) => a[0] === 'mcp');
  assert.deepEqual(add.slice(0, 7), ['mcp', 'add', 'codex_soma', '--env', `CODEX_SOMA_HOME=${s.w.home}`, '--env', `CODEX_SOMA_TMUX_SOCKET=${s.w.socket}`]);
});

test('tasks come from JSON or markdown, and skipped ones are named', async (t) => {
  const s = scene(t);
  const first = await s.cli('enqueue', '--file', s.file('tasks.json', TASKS));
  assert.equal(first.code, 0);
  assert.match(first.out, /queued: a\n[\s\S]*skipped: b \(unknown-repo\)/);
  assert.equal((await s.cli('enqueue', '--file', 'tasks.json')).code, 3, 'nothing new was queued');
  const md = s.file('backlog.md', '# Backlog\n- [ ] c-1: Add search\n  Make it fast.\n  verify: npm test\n- [x] c-2: Old\n- [ ] no id here\n');
  const second = await s.cli('enqueue', '--markdown', md, '--repo', 'app');
  assert.match(second.out, /queued: c-1/);
  assert.match(second.err, /line 6/);
  assert.equal(s.row('c-1').verify_hint, 'npm test');
  assert.equal((await s.cli('enqueue', '--file', s.file('bad.json', '{"a":1}'))).code, 1);
});

test('status shows the fleet at a glance, and all of it as JSON', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  s.set('a', { status: 'waiting', harness: 'H2' });
  appendEvent(s.w.home, 'a', { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: 'Which\u001b[31m colour?' } });
  const out = await s.ok('status');
  assert.match(out, /watchdog +not running/);
  assert.match(out, /orchestrator +none/);
  assert.match(out, /\na +waiting +H2 +0 % +asks: Which\[31m colour\?/);
  const soon = Math.floor(Date.now() / 1000) + 3600;
  writeJsonAtomic(s.p.lead('a').usage, { rate: { at: Date.now(), primary: { used_percent: 41.6, window_minutes: 300, resets_at_s: soon }, secondary: { used_percent: 7, window_minutes: 10_080, resets_at_s: soon + 86_400 } } });
  assert.match(await s.ok('status'), /usage limits +5 hours: 42 % used, resets \d\d:\d\d; week: 7 % used, resets \w{3} \d\d:\d\d\n/);
  s.set('a', { status: 'parked', reason: 'budget' });
  assert.match(await s.ok('status'), /\na +parked .*out of budget: codex-soma budget a --tokens N/);
  assert.equal(JSON.parse(await s.ok('status', '--json')).leads[0].id, 'a');
  s.set('a', { status: 'done', branch: 'soma/a', gate_result: { round: 1, pass: true, reasons: [], verify: { status: 'pass', source: 'task' }, facts: { head: 'h', ahead: 1, signed: false, wants_signature: true, sign_error: 'the key wants a password' } } });
  assert.match(await s.ok('status'), /\na +done .*NOT SIGNED: the key wants a password/);
  s.set('a', { status: 'waiting' });
  const many = Array.from({ length: 14 }, (_, i) => ({ id: `old-${i}`, title: 'x', repo: 'app', brief: 'x' }));
  await s.ok('enqueue', '--file', s.file('many.json', JSON.stringify(many)));
  for (const { id } of many) s.set(id, { status: 'done' });
  const long = await s.ok('status');
  assert.equal(long.split('\n').filter((line) => /^old-/.test(line)).length, 10);
  assert.match(long, /and 4 older finished ones/);
});

test('the operator can answer, send, stop, resume, raise and pause', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  appendEvent(s.w.home, 'a', { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: '?' } });
  await s.ok('answer', 'a', 'Blue.');
  await s.ok('send', 'a', '--', '-x is a flag');
  assert.deepEqual(pending(s.w.home, 'a').map((m) => [m.kind, m.text, m.from]), [['answer', 'Blue.', 'operator'], ['message', '-x is a flag', 'operator']]);
  const late = await s.cli('answer', 'a', 'Red.');
  assert.deepEqual([late.code, /already answered.*codex-soma send/.test(late.err)], [3, true], late.err);
  await s.ok('kill', 'a', 'wrong task');
  assert.deepEqual([s.row('a').status, s.row('a').reason], ['killed', 'wrong task']);
  await s.ok('resume', 'a', 'try again');
  assert.deepEqual([s.row('a').status, s.row('a').resume], ['queued', true]);
  assert.match(await s.ok('budget', 'a', '--tokens', '9000000'), /9000000/);
  assert.equal(s.row('a').caps.tokens, 9_000_000);
  assert.equal((await s.cli('budget', 'a', '--tokens', 'many')).code, 1);
  await s.ok('queue', 'pause', 'lunch');
  assert.match(await s.ok('status'), /queue +PAUSED/);
  assert.match(await s.ok('queue', 'resume'), /open/);
  assert.equal((await s.cli('kill', 'zzz', 'x')).code, 1);
});

test('kill comes back when the lead has stopped, so that a resume can follow', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  // This test plays the runner: it is alive, sees the request, and takes a moment to end what it runs.
  s.set('a', { status: 'running', launched_at: Date.now() });
  writeJsonAtomic(s.p.lead('a').runner, { pid: process.pid, start: pidStart(process.pid), phase: 'turn', beat: Date.now() });
  const killing = s.ok('kill', 'a', 'wrong task');
  await waitFor(() => fs.existsSync(s.p.lead('a').stop), { what: 'the request to stop' });
  await sleep(700);
  s.set('a', { status: 'killed' });
  assert.match(await killing, /^a is stopped$/m);
  await s.ok('resume', 'a');

  s.set('a', { status: 'running', launched_at: Date.now() });
  const late = s.ok('kill', 'a');
  await waitFor(() => fs.existsSync(s.p.lead('a').stop), { what: 'the request to stop' });
  s.set('a', { status: 'done' });
  assert.match(await late, /^a is done; that was faster than the stop$/m);
});

test('what would be lost or misunderstood is refused with a way out', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  for (const command of ['tell', 'orch']) {
    const long = await s.cli(command, 'x'.repeat(2001));
    assert.deepEqual([long.code, /at most 2000 characters.*file/.test(long.err)], [1, true], long.err);
  }
  assert.ok(!fs.existsSync(s.p.stream('fleet')), 'half an instruction is worse than none');
  assert.match((await s.cli('send', 'a', '-x')).err, /'--'/);
  for (const name of ['orch', 'watchdog']) {
    const { code, err } = await s.cli('peek', name);
    assert.deepEqual([code, /not running/.test(err)], [3, true], err);
  }
});

test('an instruction reaches whoever holds the fleet', async (t) => {
  const s = scene(t);
  assert.match(await s.ok('tell', 'one'), /nobody.*codex-soma orch/i);
  writeJsonAtomic(s.p.lease, { seq: 4, holder_id: 'someone', kind: 'session', pid: null, pid_start: null, wake: null, heartbeat_at: Date.now() });
  assert.match(await s.ok('tell', 'two'), /passed on to the session/);
});

/** A process without a parent, as codex leaves them behind when it is killed. */
async function orphan(t, s, cwd = '/') {
  const code = `const c = require('node:child_process').spawn('sleep', ['60'], { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' }); console.log(c.pid); c.unref();`;
  const pid = Number((await run(process.execPath, ['-e', code], { env: s.w.env })).stdout);
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ } });
  return { pid, start: pidStart(pid) };
}
/** A worktree of a task, as far as the clean-up is concerned. */
function treeOf(s, id) {
  const dir = path.join(s.w.home, 'worktrees/app', id);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(s.p.lead(id).tree, { dir });
  return dir;
}
const tasks = (...ids) => JSON.stringify(ids.map((id) => ({ id, title: 'x', repo: 'app', brief: 'x' })));
/** The record of a runner that has died a moment ago. */
const dead = (more = {}) => ({ pid: 4_000_000, start: Date.now() - 60_000, phase: 'turn', beat: Date.now(), codex: null, children: [], ...more });

test('kill works with damaged settings', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('three.json', JSON.stringify(['a', 'b'].map((id) => ({ id, title: 'x', repo: 'app', brief: 'x' })))));
  s.set('a', { status: 'running', launched_at: Date.now() - 60_000 });
  writeJsonAtomic(s.p.lead('a').runner, { pid: 4_000_000, start: 1, phase: 'turn', beat: 1, codex: null, children: [] });
  s.set('b', { status: 'completing' });
  fs.writeFileSync(s.p.config, '{ oops');
  for (const id of ['a', 'b']) assert.match(await s.ok('kill', id), /is stopped/, id);
});

test('kill ends what a dead runner has left, also when no watchdog is there to do it', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  const { pid } = await orphan(t, s, treeOf(s, 'a')); // nobody has written it down
  s.set('a', { status: 'running', launched_at: Date.now() - 60_000 });
  writeJsonAtomic(s.p.lead('a').runner, dead());
  assert.match(await s.ok('kill', 'a', 'enough'), /a is stopped/);
  assert.deepEqual([pidStart(pid), s.row('a').status, s.row('a').reason, fs.existsSync(s.p.lead('a').stop)], [null, 'killed', 'enough', false]);
});

test('what the operator has started in finished work survives kill and down --all, as often as they are run', async (t) => {
  const s = scene(t, { stop_grace_s: 0 });
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  const tree = treeOf(s, 'a');
  s.set('a', { status: 'done', finished_at: Date.now() });
  writeJsonAtomic(s.p.lead('a').runner, dead({ start: Date.now() - 60_000, beat: Date.now() }));
  await sleep(2100); // it was over a moment ago
  const { pid } = await orphan(t, s, tree);
  const { code, err } = await s.cli('kill', 'a');
  assert.deepEqual([code, /a is already done/.test(err), pidStart(pid) !== null], [3, true, true], err);
  await s.cli('down', '--all');
  assert.notEqual(pidStart(pid), null);

  // A lead that is parked has not been working for a while either. Killing it only moves the row.
  s.set('a', { status: 'parked', reason: 'needs-input', finished_at: null });
  writeJsonAtomic(s.p.lead('a').runner, dead({ start: Date.now() - 900_000, beat: Date.now() - 600_000, phase: 'ended' }));
  assert.match(await s.ok('kill', 'a'), /a is stopped/);
  assert.deepEqual([s.row('a').status, pidStart(pid) !== null], ['killed', true]);

  // Without the list nobody can say that the task was over. Then its last sign of life counts, and no look at it may bring that forward.
  const beat = Date.now() - 600_000;
  writeJsonAtomic(s.p.lead('a').runner, dead({ start: beat - 60_000, beat }));
  fs.writeFileSync(s.p.fleet, '{ oops');
  for (const nth of ['first', 'second']) {
    await s.cli('down', '--all');
    assert.deepEqual([pidStart(pid) !== null, readJson(s.p.lead('a').runner).beat], [true, beat], nth);
  }
});

test('kill ends what a finished task has left, and otherwise says that it is over', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  s.set('a', { status: 'failed' });
  const over = await s.cli('kill', 'a');
  assert.deepEqual([over.code, /a is already failed/.test(over.err)], [3, true], over.err);
  const [known, unknown] = [await orphan(t, s), await orphan(t, s, treeOf(s, 'a'))];
  writeJsonAtomic(s.p.lead('a').runner, dead({ codex: known }));
  assert.match(await s.ok('kill', 'a'), /a was already failed, but 2 of its processes were still running.*logs\/a\.log/);
  assert.deepEqual([pidStart(known.pid), pidStart(unknown.pid), s.row('a').status], [null, null, 'failed']);
  assert.match(fs.readFileSync(s.p.log('a'), 'utf8'), new RegExp(`ended a leftover process: ${known.pid} `));
});

test('kill asks a check to stop, and ends it when nobody else is there, with what it had started', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('two.json', tasks('a', 'b')));
  // The check of a puts everything back when it is asked to stop. That of b was killed, and its sandbox lives on.
  const note = path.join(s.w.dir, 'asked');
  const worker = spawn(process.execPath, ['-e', `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(note)}, ''); process.exit(0); }); console.log('up'); setTimeout(() => {}, 60000)`], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => worker.kill('SIGKILL'));
  await new Promise((resolve) => { worker.stdout.once('data', resolve); });
  const sandbox = await orphan(t, s, treeOf(s, 'b'));
  for (const [id, record] of [['a', { pid: worker.pid, start: pidStart(worker.pid) }], ['b', { pid: 4_000_000, start: 1 }]]) {
    s.set(id, { status: 'completing' });
    writeJsonAtomic(s.p.lead(id).gate, { state: 'running', tries: 1, at: Date.now(), ...record });
    assert.match(await s.ok('kill', id, 'enough'), new RegExp(`${id} is stopped`));
    assert.deepEqual([s.row(id).status, s.row(id).reason], ['killed', 'enough']);
  }
  assert.deepEqual([fs.existsSync(note), pidStart(sandbox.pid)], [true, null]);
});

test('clean removes the worktree of a finished task, and its branch when that is safe', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  const tree = await prepare({ repo: s.repo.dir, repoKey: 'app', id: 'a', base: 'main', home: s.w.home });
  recordTree(s.w.home, 'a', tree);
  s.set('a', { status: 'running', worktree: tree.dir, branch: tree.branch, base_sha: tree.base_sha });
  const busy = await s.cli('clean', 'a');
  assert.deepEqual([busy.code, /a is running/.test(busy.err), fs.existsSync(tree.dir)], [3, true, true], busy.err);
  s.set('a', { status: 'done' });
  fs.writeFileSync(path.join(tree.dir, 'x.txt'), 'x');
  for (const args of [['add', '.'], ['commit', '-qm', 'feat: x']]) assert.equal((await run('git', ['-C', tree.dir, ...args], { env: s.w.env })).code, 0);
  const refused = await s.cli('clean', 'a', '--branch');
  assert.deepEqual([refused.code, /not in main: [0-9a-f]+ feat: x\n.*--force/.test(refused.err), fs.existsSync(tree.dir)], [3, true, true], refused.err);
  fs.writeFileSync(path.join(tree.dir, 'hours of work.txt'), '');
  const careful = await s.cli('clean', 'a');
  assert.deepEqual([careful.code, /not committed: hours of work\.txt/.test(careful.err)], [3, true], careful.err);
  fs.renameSync(path.join(tree.dir, 'hours of work.txt'), path.join(tree.dir, 'red \u001b[31m name'));
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch((await s.cli('clean', 'a')).err, /\u001b/, 'a name can\'t steer the terminal');
  fs.rmSync(path.join(tree.dir, 'red \u001b[31m name'));
  await withLock(s.p.lead('a').runnerLock, async () => {
    const early = await s.cli('clean', 'a');
    assert.deepEqual([early.code, fs.existsSync(tree.dir)], [3, true], 'its runner is not gone yet');
  });
  assert.match(await s.ok('clean', 'a'), /soma\/a stays/);
  assert.ok(!fs.existsSync(tree.dir));
  assert.deepEqual([s.row('a').worktree, s.row('a').branch], [null, 'soma/a']);
  assert.equal(s.repo.git('log', '-1', '--format=%s', 'soma/a'), 'feat: x');
  assert.match(await s.ok('clean', 'a'), /a has no worktree, so there is nothing to remove/, 'so it can be said for every task');
  assert.equal((await s.cli('clean', 'zzz')).code, 1);
});

test('clean says which files that git ignores go along, and keeps them when the task did not get done', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('three.json', JSON.stringify(['a', 'b'].map((id) => ({ id, title: 'x', repo: 'app', brief: 'x' })))));
  const trees = {};
  for (const [id, status] of [['a', 'failed'], ['b', 'done']]) {
    const tree = trees[id] = await prepare({ repo: s.repo.dir, repoKey: 'app', id, base: 'main', home: s.w.home });
    recordTree(s.w.home, id, tree);
    s.set(id, { status, worktree: tree.dir, branch: tree.branch, base_sha: tree.base_sha });
    fs.writeFileSync(path.join(tree.dir, '.gitignore'), 'cache/\nresults/\n');
    for (const args of [['add', '.'], ['commit', '-qm', 'chore: ignore results']]) assert.equal((await run('git', ['-C', tree.dir, ...args], { env: s.w.env })).code, 0);
    for (const name of ['cache/from-setup', 'results/run.csv']) { fs.mkdirSync(path.join(tree.dir, path.dirname(name)), { recursive: true }); fs.writeFileSync(path.join(tree.dir, name), 'x'); }
    writeJsonAtomic(s.p.lead(id).setupFiles, { files: { 'cache/from-setup': '1 1' }, dirs: ['cache'] });
  }
  const { code, err } = await s.cli('clean', 'a');
  assert.deepEqual([code, /ignored by git: results\/\n.*--force/.test(err), /cache/.test(err), fs.existsSync(path.join(trees.a.dir, 'results/run.csv'))], [3, true, false, true], err);
  await s.ok('clean', 'a', '--force');
  const said = await s.ok('clean', 'b');
  assert.deepEqual([/results\//.test(said), /cache/.test(said), fs.existsSync(trees.a.dir), fs.existsSync(trees.b.dir)], [true, false, false, false], said);
});

test('clean also finds what a check that was killed had moved aside', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  const tree = await prepare({ repo: s.repo.dir, repoKey: 'app', id: 'a', base: 'main', home: s.w.home });
  recordTree(s.w.home, 'a', tree);
  s.set('a', { status: 'failed', worktree: tree.dir, branch: tree.branch, base_sha: tree.base_sha });
  const { aside } = s.p.lead('a');
  fs.mkdirSync(path.join(aside, 'files'), { recursive: true });
  fs.writeFileSync(path.join(aside, 'files/hours of work.txt'), 'x');
  fs.writeFileSync(path.join(aside, 'list'), ['.', '1', 'hours of work.txt'].map((part) => `${part}\0`).join(''));
  const { code, err } = await s.cli('clean', 'a');
  assert.deepEqual([code, /not committed: hours of work\.txt/.test(err), fs.existsSync(path.join(tree.dir, 'hours of work.txt'))], [3, true, true], err);
  await s.ok('clean', 'a', '--force');
  assert.ok(!fs.existsSync(aside) && !fs.existsSync(tree.dir));
});

test('status --json has nothing in it that a terminal would obey', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('odd.json', JSON.stringify([{ id: 'a', title: 'red \u001b[31m and \u009b2J', repo: 'app', brief: 'x' }])));
  const out = await s.ok('status', '--json');
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(out, /[\u001b\u007f-\u009f]/);
  assert.equal(JSON.parse(out).leads[0].title, 'red \u001b[31m and \u009b2J', 'and nothing is lost');
});

test('events and digest read without marking anything as read', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  await s.ok('tell', 'Mind the gap');
  appendEvent(s.w.home, 'a', { type: 'MILESTONE', payload: { note: 'half way' } });
  appendEvent(s.w.home, 'fleet', { type: 'SPAWNED', lead: 'a', payload: { attempt: 0, resume: false } });
  const out = await s.ok('events');
  assert.match(out, /TELL +fleet +Mind the gap\n.*MILESTONE +a +half way\n.*SPAWNED +a +attempt=0 resume=false\n/);
  assert.equal((await s.ok('events', '--lines', '1')).trim().split('\n').length, 1);
  assert.match(await s.ok('digest'), /^# Fleet digest/);
  assert.match(await s.ok('digest', '--write'), /digests\/\d{4}-\d\d-\d\d\.md/);
  assert.ok(!fs.existsSync(s.p.cursors));
});

test('events shows two that were written in the same moment, of the same kind and with the same id', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  const at = Date.now();
  for (const [stream, note] of [['a', 'by the lead'], ['fleet', 'by the fleet']]) {
    fs.appendFileSync(s.p.stream(stream), `${JSON.stringify({ id: `${at}-0000-abc`, ts: at, type: 'MILESTONE', lead: 'a', payload: { note } })}\n`);
  }
  const out = await s.ok('events');
  assert.deepEqual([/by the lead/.test(out), /by the fleet/.test(out)], [true, true], out);
});

test('doctor finds what would strand a lead', async (t) => {
  const s = scene(t);
  const good = await s.cli('doctor');
  assert.equal(good.code, 0, good.out + good.err);
  assert.match(good.out, /ok +codex +0\.174\.0/);
  assert.match(good.out, /ok +repo app/);
  assert.match(good.out, /ok +keys +closed to leads, and tried/);
  fs.writeFileSync(path.join(s.w.userHome, 'leaky'), '');
  const leaky = await s.cli('doctor');
  assert.deepEqual([leaky.code, /FAIL +keys .*~\/\.ssh/.test(leaky.out)], [2, true], leaky.out);
  fs.rmSync(path.join(s.w.userHome, 'leaky'));
  fs.writeFileSync(path.join(s.w.codexHome, 'AGENTS.md'), 'hello');
  fs.mkdirSync(path.join(s.w.codexHome, 'rules'));
  fs.writeFileSync(path.join(s.w.codexHome, 'rules/default.rules'), 'prefix_rule(pattern=["x"], decision="allow")\n');
  assert.match((await s.cli('doctor')).out, /note +AGENTS\.md[\s\S]*note +rules/);
  const { PATH } = s.w.env;
  const tools = path.join(s.w.userHome, '.config/some-tool/bin');
  fs.mkdirSync(tools, { recursive: true });
  s.w.env.PATH = `${tools}:${PATH}`;
  assert.match((await s.cli('doctor')).out, /note +PATH +leads can't use the programs in .*\.config\/some-tool\/bin/);
  s.w.env.PATH = PATH;
  writeJsonAtomic(s.p.config, { deny_read: false, repos: { app: { path: s.repo.dir } } });
  assert.match((await s.cli('doctor')).out, /warn +keys .*everything that you can/);
  const calls = () => fs.readFileSync(path.join(s.w.dir, 'codex-calls'), 'utf8').split('\n').filter((line) => line.startsWith('["sandbox"'));
  const before = calls().length;
  writeJsonAtomic(s.p.config, { repos: { app: { path: s.repo.dir, home: 'closed' }, usual: { path: s.repo.dir } } });
  const closed = await s.cli('doctor');
  assert.match(closed.out, /ok +keys +closed to leads, and tried\n.*ok +keys of app +closed to leads, and tried/);
  assert.deepEqual([calls().length - before, calls().at(-1).includes(':minimal')], [2, true]);
  for (const way of [{ internet: true, hosts: ['a.org'] }, { web_search: true }]) {
    writeJsonAtomic(s.p.config, { repos: { app: { path: s.repo.dir, ...way } } });
    const online = await s.cli('doctor');
    assert.deepEqual([online.code, /FAIL +settings .* can't be on.*not available yet/.test(online.out)], [2, true], online.out);
  }
  writeJsonAtomic(s.p.config, { repos: { app: { path: s.repo.dir, base_branch: 'develop' }, gone: { path: '/nonexistent' } } });
  const bad = await s.cli('doctor');
  assert.equal(bad.code, 2);
  assert.match(bad.out, /FAIL +repo app +.*develop/);
  assert.match(bad.out, /FAIL +repo gone/);
  fs.rmSync(path.join(s.w.bin, 'codex'));
  fs.writeFileSync(path.join(s.w.bin, 'codex'), '#!/bin/sh\necho "codex-cli 0.179.0"\n', { mode: 0o755 });
  assert.match((await s.cli('doctor')).out, /warn +codex +0\.179\.0/);
});

test('doctor looks up every model that is set, and says what it could not look up', async (t) => {
  const s = scene(t);
  const models = async (settings) => {
    writeJsonAtomic(s.p.config, { repos: { app: { path: s.repo.dir } }, ...settings });
    return (await s.cli('doctor')).out.split('\n').filter((line) => / model /.test(line)).map((line) => line.replace(/\s+/g, ' ').trim());
  };
  assert.deepEqual(await models({}), ['ok model gpt-6.3-astra at high, for leads and the orchestrator']);
  const [lead, orch, repo] = await models({ lead: { model: 'gpt-6-luna', effort: 'high' }, orch: { model: 'gpt-7' }, repos: { app: { path: s.repo.dir, model: 'gpt-5.5', effort: 'low' } } });
  assert.match(lead, /^warn model gpt-6-luna at high, for leads: .*only knows low/);
  assert.match(orch, /^warn model gpt-7 at high, for the orchestrator: .*not in the list/);
  assert.match(repo, /^warn model gpt-5\.5 at low, for leads of app: .*exec/);
  fs.writeFileSync(path.join(s.w.userHome, 'logged-out'), '');
  assert.match((await models({}))[0], /^warn model gpt-6\.3-astra .*could not be checked.*nobody is logged in/);
  assert.match((await models({ lead: { model: 'gpt-6-luna', effort: 'low' }, orch: { model: 'gpt-6-luna', effort: 'low' } }))[0], /^ok model gpt-6-luna at low/, 'codex brings this one along');
});

test('status and tell say what is wrong when spending can\'t be measured, and what to do', async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  s.set('a', { status: 'parked', reason: 'unmeasured' });
  writeJsonAtomic(s.p.orch.usage, { unmeasured: true });
  writeJsonAtomic(s.p.lease, { seq: 1, holder_id: 'orch-1', kind: 'headless', pid: process.pid, pid_start: pidStart(process.pid), wake: null, heartbeat_at: Date.now() });
  const out = await s.ok('status');
  assert.match(out, /^a +parked .* its spending can't be measured\..*codex-soma doctor.*CODEX_HOME.*codex-soma resume a$/m, 'all of it fits into the line');
  assert.match(out, /^orchestrator .*takes no more turns: its spending can't be measured.*codex-soma orch --stop, and codex-soma orch$/m);
  assert.match(await s.ok('tell', 'x'), /takes no more turns/);
  assert.match(await s.ok('digest'), /spending can't be measured/);
});

test('a variable that the settings name and this shell does not have is pointed out', async (t) => {
  const s = scene(t);
  const settings = readJson(s.p.config);
  settings.repos.app.env = ['MADE_UP_SDK', 'MADE_UP_OTHER'];
  writeJsonAtomic(s.p.config, settings);
  s.w.env.MADE_UP_SDK = '/opt/sdk';
  const { out } = await s.cli('doctor');
  assert.match(out, /warn +settings +repos\.app\.env names MADE_UP_OTHER, which is not set in this shell/);
  assert.doesNotMatch(out, /MADE_UP_SDK/);
});

test('a broken setting or state root exits 2 and names it', async (t) => {
  const s = scene(t, { max_leads: 'many' });
  const { code, err } = await s.cli('status');
  assert.deepEqual([code, /max_leads/.test(err)], [2, true]);
  const relative = await run(process.execPath, [CLI, 'status'], { env: { ...s.w.env, CODEX_SOMA_HOME: 'here' } });
  assert.equal(relative.code, 2);
});

test('up starts one watchdog, down ends it, and the leads are left alone', needsTmux, async (t) => {
  const s = scene(t, { tick_ms: 50, budgets: { babysit: { tokens: 90_000_000 } } }); // of a harness that is switched off
  const tmux = createTmux({ socket: s.w.socket });
  await s.ok('queue', 'pause');
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  const out = await s.ok('up');
  assert.match(out, /1 task to do, at most 2 at a time.*up to 8M tokens.*orchestrator 3M.*11M at the very most/, 'what it can cost counts tasks, not slots');
  assert.match(await s.ok('up'), /already running/);
  assert.match(await s.ok('status'), /watchdog +running/);
  await tmux.newSession({ name: 'lead-a', cwd: s.w.home, env: s.w.env, argv: ['sleep', '100'] });
  assert.match(await s.ok('down'), /unwatched/);
  assert.deepEqual((await tmux.list()).map(({ session }) => session), ['lead-a']);
  assert.match(await s.ok('status'), /watchdog +not running/);
});

test('up adds up what each task may really use, and says so when there is no limit', needsTmux, async (t) => {
  const s = scene(t, { tick_ms: 50, budgets: { huge: { tokens: 50_000_000, requests: 0, active_minutes: 0 }, open: { tokens: 0, requests: 1, active_minutes: 0 } } });
  await s.ok('queue', 'pause');
  await s.ok('enqueue', '--file', s.file('two.json', JSON.stringify([{ id: 'a', title: 'x', repo: 'app', brief: 'x' }, { id: 'b', title: 'x', repo: 'app', brief: 'x', budget_class: 'huge' }])));
  await s.ok('budget', 'a', '--tokens', '30000000');
  assert.match(await s.ok('up'), /2 tasks to do.*up to 80M tokens.*orchestrator 3M, so 83M at the very most/);
  await s.ok('down');
  await s.ok('enqueue', '--file', s.file('open.json', JSON.stringify([{ id: 'c', title: 'x', repo: 'app', brief: 'x', budget_class: 'open' }])));
  assert.match(await s.ok('up'), /3 tasks to do.*no limit on the tokens of c/);
});

test('a tmux server that belongs to another fleet is left alone, and its folder is named', needsTmux, async (t) => {
  const s = scene(t, { tick_ms: 50 });
  const tmux = createTmux({ socket: s.w.socket });
  const other = path.join(s.w.dir, 'other-state');
  fs.mkdirSync(other);
  await tmux.newSession({ name: 'watchdog', cwd: other, env: s.w.env, argv: ['sleep', '100'] });
  for (const args of [['up'], ['down'], ['down', '--all'], ['orch', 'x'], ['orch', '--stop']]) {
    const { code, err } = await s.cli(...args);
    assert.equal(code, 2, `${args}: ${err}`);
    assert.ok(err.includes(other) && err.includes('CODEX_SOMA_TMUX_SOCKET'), err);
  }
  assert.deepEqual((await tmux.list()).map(({ session, home, dead }) => [session, home, dead]), [['watchdog', other, false]]);
  assert.ok(!fs.existsSync(s.p.halt) && readStream(s.w.home, 'fleet').length === 0, 'and nothing has changed here either');
  await tmux.kill('watchdog');
  assert.match(await s.ok('up'), /the watchdog is running/);
});

test('up wants a codex it can start, and warns about one it does not know', needsTmux, async (t) => {
  const s = scene(t, { tick_ms: 50 });
  const codex = path.join(s.w.bin, 'codex');
  fs.writeFileSync(codex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const none = await s.cli('up');
  assert.deepEqual([none.code, /codex/.test(none.err)], [2, true], none.err);
  assert.deepEqual(await createTmux({ socket: s.w.socket }).list(), [], 'nothing was started');
  fs.writeFileSync(codex, '#!/bin/sh\necho "codex-cli 0.179.0"\n', { mode: 0o755 });
  const other = await s.cli('up');
  assert.deepEqual([other.code, /0\.179\.0.*tested with 0\.174/.test(other.err)], [0, true], other.err);
});

test('down --all stops every lead, also when one ends while it waits for the orchestrator', async (t) => {
  const s = scene(t, { stop_grace_s: 1 });
  await s.ok('enqueue', '--file', s.file('two.json', JSON.stringify(['a', 'b'].map((id) => ({ id, title: 'x', repo: 'app', brief: 'x' })))));
  const runners = ['a', 'b'].map((id) => {
    const child = spawn('sleep', ['60']);
    t.after(() => child.kill('SIGKILL'));
    s.set(id, { status: 'running', launched_at: Date.now() });
    writeJsonAtomic(s.p.lead(id).runner, { pid: child.pid, start: pidStart(child.pid), phase: 'turn', beat: Date.now() });
    return child;
  });
  writeJsonAtomic(s.p.orch.runner, { pid: process.pid, start: pidStart(process.pid) }); // this test plays the orchestrator
  const down = s.cli('down', '--all');
  await waitFor(() => fs.existsSync(s.p.orch.stop), { what: 'the orchestrator to be asked to stop' });
  runners[0].kill('SIGKILL');
  await sleep(200);
  writeJsonAtomic(s.p.orch.runner, { pid: 4_000_000, start: 1 });
  const { code, err } = await down;
  assert.equal(code, 0, err);
  await waitFor(() => runners[1].exitCode !== null || runners[1].signalCode !== null, { what: 'the other lead to be stopped' });
});

test('down --all stops everything, also when the settings or the fleet file are damaged', needsTmux, async (t) => {
  const s = scene(t);
  const tmux = createTmux({ socket: s.w.socket });
  await s.ok('enqueue', '--file', s.file('tasks.json', JSON.stringify([{ id: 'a', title: 'x', repo: 'app', brief: 'x' }])));
  for (const damage of [s.p.config, s.p.fleet]) {
    const pid = await tmux.newSession({ name: 'lead-a', cwd: s.w.home, env: s.w.env, argv: ['sleep', '100'] });
    s.set('a', { status: 'running', launched_at: Date.now() });
    writeJsonAtomic(s.p.lead('a').runner, { pid, start: pidStart(pid), phase: 'turn', beat: Date.now() });
    const good = fs.readFileSync(damage, 'utf8');
    fs.writeFileSync(damage, '{ oops');
    const { code, out, err } = await s.cli('down', '--all');
    fs.writeFileSync(damage, good);
    assert.equal(code, 0, `${damage}: ${err}`);
    assert.match(out, /stopped a\./);
    assert.deepEqual([pidStart(pid), await tmux.list()], [null, []]);
  }
});

test('down --all ends whoever does not listen, and names what it could not end', async (t) => {
  const s = scene(t, { stop_grace_s: 0 });
  await s.ok('enqueue', '--file', s.file('two.json', tasks('deaf', 'undead')));
  const deaf = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.log('up'); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => deaf.kill('SIGKILL'));
  await new Promise((resolve) => { deaf.stdout.once('data', resolve); });
  const running = (id, { pid }) => writeJsonAtomic(s.p.lead(id).runner, dead({ pid, start: pidStart(pid) }));
  for (const id of ['deaf', 'undead']) s.set(id, { status: 'running', launched_at: Date.now() - 60_000 });
  running('deaf', deaf);
  // Somebody else starts this one again and again.
  let over = false;
  let last;
  const again = () => { last = spawn('sleep', ['60']); last.on('exit', () => { if (!over) again(); }); running('undead', last); };
  t.after(() => { over = true; last.kill('SIGKILL'); });
  again();
  const { code, out, err } = await s.cli('down', '--all');
  assert.equal(code, 3, out);
  assert.match(err, /^could not stop undead \(its runner, process \d+\)$/m);
  assert.doesNotMatch(err, /deaf/);
  await waitFor(() => deaf.signalCode === 'SIGKILL', { what: 'the deaf one to be ended' });
});

test('down --all goes by what runs, not by the list of tasks', needsTmux, async (t) => {
  const s = scene(t, { stop_grace_s: 1 });
  await s.ok('enqueue', '--file', s.file('three.json', tasks('a', 'over', 'broken')));
  s.set('over', { status: 'done' });
  const damages = [(file) => fs.writeFileSync(file, '{ oops'), (file) => fs.rmSync(file), null]; // somebody took our advice and moved it away
  for (const damage of damages) {
    // The runner of a died when it could not read the list, and left codex behind, with a program that is written down nowhere.
    const [codex, server] = [await orphan(t, s), await orphan(t, s, treeOf(s, 'a'))];
    writeJsonAtomic(s.p.lead('a').runner, dead({ start: Date.now() - 60_000, codex }));
    s.set('a', { status: 'running', launched_at: Date.now() - 60_000 });
    // The operator looks at finished work, long after its lead has ended.
    const his = await orphan(t, s, treeOf(s, 'over'));
    writeJsonAtomic(s.p.lead('over').runner, dead({ start: Date.now() - 3_600_000, beat: Date.now() - 3_000_000 }));
    const good = fs.readFileSync(s.p.fleet, 'utf8');
    damage?.(s.p.fleet);
    const { code, out, err } = await s.cli('down', '--all');
    fs.writeFileSync(s.p.fleet, good);
    assert.equal(code, 0, err);
    assert.match(out, /stopped a\. /);
    assert.deepEqual([pidStart(codex.pid), pidStart(server.pid), pidStart(his.pid) === null], [null, null, false], `${damage}`);
    assert.equal(readJson(s.p.lead('a').runner).phase, 'stopped', 'which is no death, so it does not count as one');
  }
});

test('a codex that went on without its runner has lived until it is ended, and so has the lead', async (t) => {
  const s = scene(t, { stop_grace_s: 0 });
  await s.ok('enqueue', '--file', s.file('two.json', tasks('a', 'b')));
  for (const [id, args] of [['a', ['kill', 'a']], ['b', ['down', '--all']]]) {
    const [codex, server] = [await orphan(t, s), await orphan(t, s, treeOf(s, id))];
    writeJsonAtomic(s.p.lead(id).runner, dead({ start: Date.now() - 900_000, beat: Date.now() - 600_000, codex }));
    s.set(id, { status: 'running', launched_at: Date.now() - 900_000 });
    await s.ok(...args);
    assert.deepEqual([pidStart(codex.pid), pidStart(server.pid)], [null, null], `${args.join(' ')}: codex started the server long after its runner had died`);
  }
});

test('orch --stop also ends the claim of an orchestrator that is dead already', async (t) => {
  const s = scene(t);
  const lease = { seq: 4, holder_id: 'orch-1', kind: 'headless', pid: 4_000_000, pid_start: 1, wake: null, heartbeat_at: Date.now() };
  writeJsonAtomic(s.p.lease, lease);
  const codex = await orphan(t, s);
  writeJsonAtomic(s.p.orch.runner, { pid: 4_000_000, start: 1, session: 'orch-1', codex, children: [] });
  await s.ok('orch', '--stop');
  assert.ok(!fs.existsSync(s.p.lease), 'or the watchdog would start it again');
  assert.equal(pidStart(codex.pid), null, 'and its codex goes with it');
  writeJsonAtomic(s.p.lease, { ...lease, kind: 'session', holder_id: 'someone', pid: null, pid_start: null });
  await s.ok('orch', '--stop');
  assert.ok(fs.existsSync(s.p.lease), 'the session of somebody else is left alone');
});

test('one tick by hand', async (t) => {
  const s = scene(t);
  await s.ok('watchdog', '--once');
  assert.ok(readJson(s.p.watchdog).beat > 0);
  assert.deepEqual(readStream(s.w.home, 'fleet'), []);
});

test('orch starts the headless orchestrator, hands it the instruction, and stops it', needsTmux, async (t) => {
  const s = scene(t, { orch_coalesce_s: 60 });
  assert.match(await s.ok('orch', 'Take in backlog.md'), /orchestrator is running/);
  assert.equal(readJson(s.p.lease).kind, 'headless');
  assert.deepEqual(readStream(s.w.home, 'fleet').map((e) => [e.type, e.payload.text]), [['TELL', 'Take in backlog.md']]);
  assert.match(await s.ok('orch', 'And hurry'), /passed on/);
  assert.match(await s.ok('status'), /orchestrator +headless/);
  assert.match(await s.ok('orch', '--stop'), /stopped/);
  assert.ok(!fs.existsSync(s.p.lease));
  writeJsonAtomic(s.p.lease, { seq: 4, holder_id: 'someone', kind: 'session', pid: null, pid_start: null, wake: null, heartbeat_at: Date.now() });
  const refused = await s.cli('orch', 'hello');
  assert.equal(refused.code, 3);
  assert.match(refused.err, /held by someone/);
});

test('peek shows a session, also after it ended', needsTmux, async (t) => {
  const s = scene(t);
  await s.ok('enqueue', '--file', s.file('tasks.json', TASKS));
  await createTmux({ socket: s.w.socket }).newSession({ name: 'lead-a', cwd: s.w.dir, env: s.w.env, argv: ['/bin/sh', '-c', 'echo last words'] });
  await waitFor(async () => (await s.ok('peek', 'a')).includes('last words'), { what: 'the last words' });
  assert.match(await s.ok('peek', 'a', '--lines', '5'), /last words\n\nPane is dead/, 'an almost empty screen is not worth 50 lines');
});
