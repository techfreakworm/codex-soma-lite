import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorld, waitFor } from '../helpers.mjs';
import { agentDeps } from '../../lib/agent.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import { appendEvent, commitCursors, readStream, unread } from '../../lib/events.mjs';
import { readJson, writeJsonAtomic } from '../../lib/fsutil.mjs';
import { acquire, readLease } from '../../lib/lease.mjs';
import { paths } from '../../lib/paths.mjs';
import { orchPrompt, runOrch, shouldWake } from '../../lib/orch-runner.mjs';

const event = (type, lead = 'a', payload = {}) => ({ type, lead, payload });

test('it wakes for urgent events only, and never for its own trouble', () => {
  assert.equal(shouldWake([event('MILESTONE'), event('COMPLETED'), event('BUDGET', 'a', { pct: 80 }), event('GATE_FAILED', 'a', { final: false })], DEFAULTS), false);
  for (const urgent of [event('NEEDS_INPUT'), event('HARNESS'), event('ERROR'), event('BUDGET', 'a', { pct: 100 }), event('GATE_FAILED', 'a', { final: true }), event('TELL', null, { text: 'x' }), event('FLEET_DRAINED', null)]) {
    assert.equal(shouldWake([urgent], DEFAULTS), true, urgent.type);
  }
  assert.equal(shouldWake([event('BUDGET', null, { pct: 100 }), event('LEAD_FAILED', null), event('METER_BLIND', null, { stopped: true })], DEFAULTS), false, 'or it would wake itself for ever');
});

test('an orchestrator does not start a turn when its codex would let it read the keys', async (t) => {
  const s = scene(t, [[{ inbox: true }]]);
  fs.writeFileSync(path.join(s.w.dir, 'leaky'), '');
  s.tell('go');
  assert.equal(await s.start(), 'failed');
  assert.equal(s.calls(), 0);
  const { type, lead, payload } = readStream(s.w.home, 'fleet').at(-1);
  assert.deepEqual([type, lead, payload.class], ['LEAD_FAILED', null, 'config']);
  assert.match(payload.message, /~\/\.ssh/);
});

test('the prompt names what happened and quotes the operator', () => {
  const text = orchPrompt([event('TELL', null, { text: 'Use blue.\nAlways.' }), event('NEEDS_INPUT', 'task-1'), event('HARNESS', 'task-2')]);
  assert.match(text, /The operator says:\n\n> Use blue\.\n> Always\./);
  assert.match(text, /- task-1: NEEDS_INPUT\n- task-2: HARNESS/);
  assert.match(text, /soma_inbox/);
});

// ------------------------------------------------------------------------------------------- the loop, with a fake codex

/** A world whose `codex` plays `script`, one list of steps per start, and reads the inbox as the real one would. */
function scene(t, script, settings = {}) {
  const w = createWorld({ t, label: 'orch' });
  const p = paths(w.home);
  writeJsonAtomic(p.config, { orch_coalesce_s: 0.05, meter_interval_s: 0.05, stop_grace_s: 1, retry_delays_s: [0.02], usage_limit_fallback_s: 0.05, ...settings });
  const lib = new URL('../../lib/events.mjs', import.meta.url).href;
  fs.writeFileSync(path.join(w.bin, 'codex.mjs'), `
import fs from 'node:fs'; import { unread, commitCursors } from ${JSON.stringify(lib)};
const argv = process.argv.slice(2);
if (argv[0] === 'sandbox') { console.log(fs.existsSync(${JSON.stringify(path.join(w.dir, 'leaky'))}) ? '~/.ssh\\ntried' : 'tried'); process.exit(0); } // the check before each turn
const n = fs.readdirSync(${JSON.stringify(w.dir)}).filter((f) => f.startsWith('argv')).length;
fs.writeFileSync(${JSON.stringify(w.dir)} + '/argv' + n + '.json', JSON.stringify({ argv, cwd: process.cwd() }));
const script = ${JSON.stringify(script)}; const steps = script[Math.min(n, script.length - 1)]; const emit = (e) => console.log(JSON.stringify(e));
process.on('SIGINT', () => process.exit(1));
const thread = steps.find((s) => s.thread)?.thread ?? (argv[1] === 'resume' ? argv[2] : '019a0000-0000-7000-8000-00000000000' + n); emit({ type: 'thread.started', thread_id: thread });
for (const s of steps) {
  if (s.sleep) await new Promise((r) => setTimeout(r, s.sleep));
  if (s.commands) for (let i = 0; i < s.commands; i += 1) emit({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'soma_status', status: 'completed' } });
  if (s.inbox) commitCursors(${JSON.stringify(w.home)}, 'orch', unread(${JSON.stringify(w.home)}, 'orch', { limit: 1000 }).cursors);
  if (s.fail) { emit({ type: 'turn.failed', error: { message: s.fail } }); process.exit(1); }
  if (s.usage) { const d = process.env.CODEX_HOME + '/sessions/2026/12/22'; fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(d + '/rollout-x-' + thread + '.jsonl', JSON.stringify({ type: 'token_usage_record', payload: { thread_token_usage: { input_tokens: s.usage, cached_input_tokens: 0, output_tokens: 0 } } }) + '\\n'); }
}
commitCursors(${JSON.stringify(w.home)}, 'orch', unread(${JSON.stringify(w.home)}, 'orch', { limit: 1000 }).cursors);
emit({ type: 'item.completed', item: { type: 'agent_message', text: 'Handled.' } }); emit({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 } });
`);
  fs.writeFileSync(path.join(w.bin, 'codex'), `#!/bin/sh\nexec ${process.execPath} ${path.join(w.bin, 'codex.mjs')} "$@"\n`, { mode: 0o755 });
  const printed = [];
  const s = {
    w, p, printed,
    start: (more = {}) => runOrch({ home: w.home, env: w.env, deps: { ...agentDeps, print: (line) => printed.push(line) }, ...more }),
    tell: (text) => appendEvent(w.home, 'fleet', { type: 'TELL', payload: { text } }),
    calls: () => fs.readdirSync(w.dir).filter((f) => f.startsWith('argv')).length,
    call: (n) => JSON.parse(fs.readFileSync(path.join(w.dir, `argv${n}.json`), 'utf8')),
    fleet: () => readStream(w.home, 'fleet').map((e) => [e.type, e.payload]),
    async stop(running) { fs.writeFileSync(p.orch.stop, ''); return running; },
  };
  return s;
}

test('it takes a turn for each batch of news, on one thread, and holds the lease between them', async (t) => {
  const s = scene(t, [[]]);
  s.tell('Take in backlog.md');
  const running = s.start();
  await waitFor(() => s.calls() === 1 && unread(s.w.home, 'orch').events.length === 0, { what: 'the first turn' });
  const { argv, cwd } = s.call(0);
  assert.equal(cwd, s.w.home);
  assert.ok(argv.some((arg) => arg.startsWith('permissions.soma={extends=":read-only"') && arg.includes('"~/.ssh"="deny"')) && argv.includes('--skip-git-repo-check'));
  assert.match(argv.at(-1), /> Take in backlog\.md/);
  assert.ok(argv.some((arg) => arg.startsWith('developer_instructions="# soma orchestrator')));
  const session = argv.join(' ').match(/CODEX_SOMA_ORCH_SESSION="([^"]+)"/)[1];
  assert.deepEqual([readLease(s.w.home).holder_id, readLease(s.w.home).kind, readLease(s.w.home).pid], [session, 'headless', process.pid]);
  appendEvent(s.w.home, 'task-1', { type: 'NEEDS_INPUT', payload: { question_id: 'q', question: '?' } });
  appendEvent(s.w.home, 'task-1', { type: 'MILESTONE', payload: { note: 'n' } });
  await waitFor(() => s.calls() === 2, { what: 'the second turn' });
  assert.deepEqual(s.call(1).argv.slice(0, 3), ['exec', 'resume', '019a0000-0000-7000-8000-000000000000']);
  assert.equal(s.call(1).argv.join(' ').match(/CODEX_SOMA_ORCH_SESSION="([^"]+)"/)[1], session);
  assert.equal(await s.stop(running), 'stopped');
  assert.equal(readLease(s.w.home), null, 'handed back');
  assert.ok(s.printed.includes('Handled.'));
});

test('a restart goes on with the same thread and session, unless a new one is asked for', async (t) => {
  const s = scene(t, [[]]);
  s.tell('one');
  let running = s.start();
  await waitFor(() => s.calls() === 1 && unread(s.w.home, 'orch').events.length === 0, { what: 'the first turn' });
  await s.stop(running);
  s.tell('two');
  running = s.start();
  await waitFor(() => s.calls() === 2 && unread(s.w.home, 'orch').events.length === 0, { what: 'the second turn' });
  assert.equal(s.call(1).argv[1], 'resume');
  await s.stop(running);
  s.tell('three');
  running = s.start({ fresh: true });
  await waitFor(() => s.calls() === 3, { what: 'the third turn' });
  assert.notEqual(s.call(2).argv[1], 'resume');
  await s.stop(running);
});

test('news that a turn has read is still news when the turn does not get to its end', async (t) => {
  const s = scene(t, [[{ inbox: true }, { fail: 'Connection failed: x' }], [{ inbox: true }, { sleep: 60_000 }], []]);
  s.tell('Take in the backlog');
  const first = s.start();
  await waitFor(() => s.calls() === 2, { what: 'a second turn, although the inbox is empty' });
  assert.match(s.call(1).argv.at(-1), /> Take in the backlog/);
  await s.stop(first);
  const second = s.start();
  await waitFor(() => s.calls() === 3, { what: 'a third turn, by a new runner' });
  assert.match(s.call(2).argv.at(-1), /> Take in the backlog/);
  await waitFor(() => readJson(s.p.orch.runner).owed.length === 0, { what: 'the news to be done with' });
  assert.equal(await s.stop(second), 'stopped');
  assert.equal(s.calls(), 3);
});

test('an orchestrator that breaks down keeps its lease, which tells the watchdog to start it again', async (t) => {
  const s = scene(t, [[]]);
  s.tell('one');
  await assert.rejects(s.start({ deps: { ...agentDeps, print() {}, spawn() { throw new Error('no more processes'); } } }), /no more processes/);
  assert.equal(readLease(s.w.home)?.kind, 'headless');
});

test('the meter follows the orchestrator to a new thread', async (t) => {
  const s = scene(t, [[{ usage: 1000 }, { sleep: 200 }], [{ thread: '019a0000-0000-7000-9000-000000000000' }, { sleep: 3000 }], [{ usage: 20_000 }, { sleep: 300 }]], { orch: { tokens: 10_000 } });
  s.tell('one');
  const running = s.start();
  await waitFor(() => s.calls() === 1 && unread(s.w.home, 'orch').events.length === 0, { what: 'the first turn' });
  s.tell('two');
  await waitFor(() => s.fleet().some(([type]) => type === 'BUDGET'), { what: 'the cap to be noticed on the new thread' });
  await s.stop(running);
});

test('a damaged thread id costs the orchestrator its memory, not its work', async (t) => {
  const s = scene(t, [[]]);
  writeJsonAtomic(s.p.orch.runner, { session: 'orch-1', thread_id: 'garbage' });
  s.tell('one');
  const running = s.start();
  await waitFor(() => s.calls() === 1, { what: 'a turn' });
  assert.notEqual(s.call(0).argv[1], 'resume');
  assert.equal(await s.stop(running), 'stopped');
});

test('news that another orchestrator has read is not read again', async (t) => {
  const s = scene(t, [[]]);
  s.tell('old');
  commitCursors(s.w.home, 'orch', unread(s.w.home, 'orch').cursors);
  const running = s.start();
  await new Promise((resolve) => { setTimeout(resolve, 800); });
  assert.equal(s.calls(), 0);
  await s.stop(running);
});

test('it does not take the fleet from a living orchestrator, and gives way when it loses it', async (t) => {
  const s = scene(t, [[]]);
  acquire(s.w.home, { holder_id: 'someone', kind: 'session', pid: null });
  assert.equal(await s.start(), 'refused');
  assert.equal(s.calls(), 0);
  const running = s.start({ force: true });
  await waitFor(() => readLease(s.w.home)?.kind === 'headless', { what: 'the lease' });
  acquire(s.w.home, { holder_id: 'someone', kind: 'session', pid: null }, { force: true });
  assert.equal(await running, 'demoted');
  assert.equal(readLease(s.w.home).holder_id, 'someone', 'and leaves the lease of the other alone');
});

test('a mistake in the settings does not end it', async (t) => {
  const s = scene(t, [[]]);
  const running = s.start();
  await waitFor(() => s.printed.some((line) => line.includes('orchestrator ready')), { what: 'the orchestrator' });
  const good = fs.readFileSync(s.p.config, 'utf8');
  fs.writeFileSync(s.p.config, `${good}, oops`);
  await waitFor(() => s.printed.some((line) => /old settings/.test(line)), { what: 'a complaint' });
  s.tell('still there?');
  await waitFor(() => s.calls() === 1, { what: 'the turn' });
  fs.writeFileSync(s.p.config, good);
  assert.equal(await s.stop(running), 'stopped');
  assert.equal(s.printed.filter((line) => /old settings/.test(line)).length, 1, 'said once');
});

test('at its own cap it stops taking turns, says so once, and goes on when the cap is raised', async (t) => {
  const s = scene(t, [[{ usage: 1500 }, { sleep: 5000 }], []], { orch: { tokens: 1000 } });
  s.tell('one');
  const running = s.start();
  await waitFor(() => s.fleet().some(([type]) => type === 'BUDGET'), { what: 'the trip' });
  await waitFor(() => readJson(s.p.orch.runner).phase === 'out-of-budget', { what: 'the runner to rest' });
  s.tell('two');
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(s.calls(), 1);
  assert.deepEqual(s.fleet().filter(([type]) => type === 'BUDGET').map(([, payload]) => payload.pct), [100]);
  writeJsonAtomic(s.p.config, { ...readJson(s.p.config), orch: { tokens: 100_000 } });
  await waitFor(() => s.calls() === 2, { what: 'the next turn' });
  await s.stop(running);
});

test('an orchestrator whose spending can\'t be measured takes no more turns, not even when it is started again by the watchdog', async (t) => {
  const s = scene(t, [[{ usage: 100 }, { sleep: 800 }, { commands: 5 }, { sleep: 20_000 }], []]);
  s.tell('one');
  const running = s.start();
  await waitFor(() => readJson(s.p.orch.runner).phase === 'unmeasured', { timeout: 5000, what: 'the runner to rest' });
  s.tell('two');
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(s.calls(), 1);
  const blind = s.fleet().filter(([type]) => type === 'METER_BLIND');
  assert.deepEqual(blind.map(([, { stopped, times }]) => [stopped, times]), [[true, 1]]);
  await s.stop(running);
  const revived = s.start();
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(s.calls(), 1, 'only a person can say that it is worth another try');
  await s.stop(revived);
  writeJsonAtomic(s.p.orch.usage, { ...readJson(s.p.orch.usage), unmeasured: false }); // as "codex-soma orch" does
  const again = s.start();
  await waitFor(() => s.calls() === 2, { what: 'the next turn' });
  await s.stop(again);
});

test('a failed turn is tried again, and a lost thread is replaced', async (t) => {
  const s = scene(t, [[{ fail: 'Connection failed: x' }], [{ thread: '019a0000-0000-7000-9000-000000000000' }, { sleep: 3000 }], []]);
  s.tell('one');
  const running = s.start();
  await waitFor(() => s.calls() === 3 && unread(s.w.home, 'orch').events.length === 0, { what: 'three starts' });
  assert.equal(s.call(1).argv[1], 'resume');
  assert.notEqual(s.call(2).argv[1], 'resume');
  assert.match(s.call(2).argv.at(-1), /> one/, 'the news is not lost with the thread');
  await s.stop(running);
});

test('trouble that retrying cannot fix is reported to the operator', async (t) => {
  const s = scene(t, [[{ fail: '401 Unauthorized' }]]);
  s.tell('one');
  assert.equal(await s.start(), 'failed');
  assert.deepEqual(s.fleet().at(-1), ['LEAD_FAILED', { class: 'auth', message: '401 Unauthorized' }]);
  assert.equal(readLease(s.w.home), null);
});
