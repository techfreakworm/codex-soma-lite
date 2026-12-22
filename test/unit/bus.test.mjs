import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { BUS, isAlive, waitFor, world } from '../helpers.mjs';
import { processDeps, run } from '../../lib/codex.mjs';
import { SomaError, ensureTree, paths } from '../../lib/paths.mjs';
import { readJson, realDeps, writeJsonAtomic } from '../../lib/fsutil.mjs';
import { EVENT_TYPES, appendEvent, readStream, unread } from '../../lib/events.mjs';
import { enqueue, getRow, readFleet, transition, updateFleet } from '../../lib/fleet.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { confirm, pending, post } from '../../lib/mailbox.mjs';
import { acquire, readLease } from '../../lib/lease.mjs';
import { LEAD_TOOLS, ORCH_TOOLS, callerId, createBus, createControls, serve } from '../../lib/bus.mjs';

const T = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const THREAD_A = '019a0000-0000-7000-8000-00000000000a';
const THREAD_B = '019a0000-0000-7000-8000-00000000000b';

/** A home with one repo and the tasks given as {id: status}. */
function newHome(tasks = {}, config = {}) {
  const { home } = ensureTree(mkdtempSync(join(world.tmp, 'bus-')));
  writeJsonAtomic(paths(home).config, { repos: { app: { path: '/abs/app' } }, mailbox_poll_ms: 1000, ...config });
  updateFleet(home, (fleet) => {
    enqueue(fleet, Object.keys(tasks).map((id) => ({ id, title: `Task ${id}`, repo: 'app', brief: `Brief of ${id}`, verify_hint: 'npm test' })), loadConfig(home).config, T);
    const ways = { queued: [], running: ['running'], waiting: ['running', 'waiting'], parked: ['running', 'parked'], completing: ['running', 'completing'], done: ['running', 'completing', 'done'], failed: ['running', 'failed'], killed: ['killed'] };
    for (const [id, status] of Object.entries(tasks)) for (const to of ways[status]) transition(getRow(fleet, id), to, { now: T });
  });
  return home;
}

/** A clock that only sleeping moves, and no terminal. `onSleep` runs before each sleep returns. */
function fakeDeps({ onSleep = () => {}, ...extra } = {}) {
  const deps = {
    ...processDeps, clock: T, log: () => {}, ppid: 77, env: {}, ttyOf: async () => null, paneTty: async () => null,
    now: () => deps.clock,
    sleep: async (ms, { signal } = {}) => { await onSleep(deps); if (!signal?.aborted) deps.clock += ms; },
    ...extra,
  };
  return deps;
}
const leadBus = (home, { lead = 'a', turn = 'turn-1', ...rest } = {}) => createBus({ role: 'lead', home, lead, turn, deps: fakeDeps(rest) });
const orchBus = (home, { orchSession, lead, ...rest } = {}) => createBus({ role: 'orch', home, lead, orchSession, deps: fakeDeps(rest) });

let calls = 0;
/** Call a tool the way Codex does, and return the value in the reply. */
async function call(bus, name, args = {}, thread = null) {
  calls += 1;
  const _meta = thread ? { 'x-codex-turn-metadata': { thread_id: thread, turn_id: 't' } } : undefined;
  const reply = await bus.handle({ jsonrpc: '2.0', id: calls, method: 'tools/call', params: { name, arguments: args, _meta } });
  assert.equal(reply.id, calls);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.equal(reply.result.content.length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(reply.result)) <= 40_000, `${name}: Codex would cut this reply out of the middle`);
  return JSON.parse(reply.result.content[0].text);
}
async function refused(expected, bus, name, args, thread) {
  const answer = await call(bus, name, args, thread);
  assert.equal(answer.ok, false, `${name} was not refused: ${JSON.stringify(answer)}`);
  assert.equal(answer.error.code, expected, answer.error.message);
  return answer.error.message;
}
/** An orchestrator bus whose caller holds the lease. */
async function holder(home, options) {
  const bus = orchBus(home, options);
  assert.equal((await call(bus, 'soma_adopt', {}, THREAD_A)).ok, true);
  return { bus, tool: (name, args) => call(bus, name, args, THREAD_A), no: (code, name, args) => refused(code, bus, name, args, THREAD_A) };
}

// ---------------------------------------------------------------------------------------------------------------- wire

test('initialize answers in the client\'s protocol version', async () => {
  const bus = leadBus(newHome({ a: 'running' }));
  const { result } = await bus.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2030-01-01', capabilities: {} } });
  assert.equal(result.protocolVersion, '2030-01-01');
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.equal(result.serverInfo.name, 'codex_soma');
  assert.equal((await bus.handle({ id: 2, method: 'initialize' })).result.protocolVersion, '2025-06-18');
});

test('the handshake names the tools to start with, because Codex shows a model little more at first', async () => {
  const home = newHome({ a: 'running' });
  const instructions = async (bus) => (await bus.handle({ id: 1, method: 'initialize' })).result.instructions;
  assert.deepEqual((await instructions(leadBus(home))).match(/soma_\w+/g), LEAD_TOOLS.map((t) => t.name));
  assert.match(await instructions(orchBus(home)), /soma_adopt/);
});

test('what it does not know gets an error, so Codex can go on; notifications get nothing', async () => {
  const bus = leadBus(newHome({ a: 'running' }));
  assert.equal((await bus.handle({ id: 1, method: 'server/discover' })).error.code, -32601);
  assert.equal((await bus.handle({ id: 2, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.equal((await orchBus(newHome()).handle({ id: 2, method: 'tools/call', params: { name: 'soma_ask', arguments: {} } })).error.code, -32602, 'an orchestrator has no lead tools');
  assert.deepEqual((await bus.handle({ id: 3, method: 'ping' })).result, {});
  for (const method of ['notifications/initialized', 'notifications/anything', 'server/discover']) assert.equal(await bus.handle({ method }), null, method);
  assert.equal(await bus.handle({ id: 9, result: {} }), null, 'an answer to a question we never asked');
});

test('handle survives anything', async () => {
  const bus = leadBus(newHome({ a: 'running' }));
  for (const junk of [null, 7, 'x', [], [{ id: 1, method: 'ping' }], {}, { id: 1 }, { id: 1, method: 5 }]) assert.equal((await bus.handle(junk)).error.code, -32600, JSON.stringify(junk));
  for (const params of [null, 7, {}, { name: 5 }, { name: '__proto__' }]) assert.equal((await bus.handle({ id: 1, method: 'tools/call', params })).error.code, -32602);
  for (const args of [null, undefined, 7, 'x', []]) {
    const reply = await bus.handle({ id: 1, method: 'tools/call', params: { name: 'soma_checkpoint', arguments: args } });
    assert.equal(JSON.parse(reply.result.content[0].text).error.code, 'BAD_ARGUMENT');
  }
});

test('each role is offered its own tools, and every tool says what it takes', async () => {
  const list = async (bus) => (await bus.handle({ id: 1, method: 'tools/list' })).result.tools;
  const home = newHome({ a: 'running' });
  assert.deepEqual((await list(leadBus(home))).map((t) => t.name), ['soma_task', 'soma_report', 'soma_checkpoint', 'soma_ask']);
  assert.deepEqual((await list(orchBus(home))).map((t) => t.name), [
    'soma_adopt', 'soma_release', 'soma_status', 'soma_inbox', 'soma_enqueue', 'soma_answer', 'soma_send', 'soma_kill', 'soma_resume', 'soma_budget', 'soma_queue', 'soma_transcript', 'soma_digest',
  ]);
  for (const tool of [...LEAD_TOOLS, ...ORCH_TOOLS]) {
    assert.ok(tool.description.length > 20, tool.name);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
    for (const [field, spec] of Object.entries(tool.inputSchema.properties)) assert.ok(spec.description, `${tool.name}.${field} has no description`);
  }
  assert.match(ORCH_TOOLS.find((t) => t.name === 'soma_budget').description, /new cap, not/i);
});

test('soma_report says for each kind of report which fields must be there', () => {
  const { description } = LEAD_TOOLS.find((t) => t.name === 'soma_report').inputSchema.properties.payload;
  for (const [type, { by, required }] of Object.entries(EVENT_TYPES)) {
    if (!by.includes('lead') || type === 'NEEDS_INPUT') continue; // soma_ask is the way to ask
    const fields = description.match(new RegExp(`\\b${type}: ([^.]+)\\.`))[1].split(', ');
    assert.deepEqual(fields.filter((field) => field.endsWith('*')).map((field) => field.slice(0, -1)), required, type);
  }
});

test('wrong arguments are refused by name before anything happens', async () => {
  const home = newHome({ a: 'running' });
  const bus = leadBus(home);
  for (const note of [undefined, null, '', '  ']) assert.match(await refused('BAD_ARGUMENT', bus, 'soma_checkpoint', { note }), /note is missing/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_checkpoint', { note: 5 }), /note.*string/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_checkpoint', { note: 'x', lead: 'b' }), /"lead"/, 'a lead cannot name another one');
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_ask', { question: 'x', options: 'a, b' }), /options.*list/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_ask', { question: 'x', options: [1] }), /options\[0\].*string/);
  assert.deepEqual(readStream(home, 'a'), []);
  assert.equal((await call(bus, 'soma_checkpoint', { note: 'x' })).ok, true);
  assert.equal((await call(leadBus(home, {}), 'soma_ask', { question: 'x', options: null, recommendation: null })).ok, true, 'null means not given');
});

test('serve answers every line, in whatever pieces it arrives, and a slow call holds up nobody', async () => {
  const home = newHome({ a: 'running' });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const bus = leadBus(home, { onSleep: () => gate });
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (d) => { out += d; });
  const replies = () => out.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const served = serve(bus, { input, output });
  const ask = Buffer.from(`${JSON.stringify({ id: 1, method: 'tools/call', params: { name: 'soma_ask', arguments: { question: 'Größe? 😀' } } })}\n`);
  const cut = ask.indexOf(Buffer.from('😀')) + 2;
  input.write(ask.subarray(0, cut));
  input.write(ask.subarray(cut));
  input.write('\n   \nnot json\n{"id":2,"method":"ping"}\n{"id":3,"meth');
  input.write('od":"ping"}\n');
  await waitFor(() => replies().length === 3, { what: () => out });
  assert.deepEqual(replies().map((r) => [r.id, r.error?.code]), [[null, -32700], [2, undefined], [3, undefined]]);
  assert.equal(readStream(home, 'a')[0].payload.question, 'Größe? 😀');
  release();
  await waitFor(() => replies().length === 4);
  assert.equal(replies()[3].id, 1);
  input.end();
  await served;
});

test('when the input ends, serve closes the bus and is done', { timeout: 5000 }, async () => {
  for (const end of [(input) => input.end(), (input) => input.destroy(), (_, output) => output.destroy(new Error('EPIPE'))]) {
    const [input, output] = [new PassThrough(), new PassThrough()];
    let closed = 0;
    const served = serve({ handle: async () => null, close: () => { closed += 1; } }, { input, output });
    end(input, output);
    input.resume();
    await served;
    assert.ok(closed > 0);
  }
});

test('a cancelled call gets no reply', async () => {
  const home = newHome({ a: 'running' });
  let sleeping = 0;
  const bus = leadBus(home, {
    onSleep: () => { sleeping += 1; return new Promise((resolve) => { setTimeout(resolve, 5); }); },
  });
  const asked = bus.handle({ id: 'x', method: 'tools/call', params: { name: 'soma_ask', arguments: { question: 'Which?' } } });
  await waitFor(() => sleeping === 1);
  post(home, 'a', { kind: 'message', text: 'still here' });
  await bus.handle({ method: 'notifications/cancelled', params: { requestId: 'x' } });
  assert.equal(await asked, null);
  assert.equal(pending(home, 'a').length, 1, 'nobody saw the message, so it is still to be delivered');
});

test('closing the bus ends a wait', async () => {
  const untilAborted = (_ms, { signal }) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
  const bus = leadBus(newHome({ a: 'running' }), { sleep: untilAborted });
  const asked = bus.handle({ id: 1, method: 'tools/call', params: { name: 'soma_ask', arguments: { question: 'Which?' } } });
  setTimeout(() => bus.close(), 10);
  assert.equal(await asked, null);
});

// --------------------------------------------------------------------------------------------------------------- caller

test('callerId is the thread that made the call, not the process it came through', () => {
  const by = (meta) => callerId({ params: { _meta: meta } }, 'fallback');
  assert.equal(by({ 'x-codex-turn-metadata': { thread_id: THREAD_A } }), THREAD_A);
  assert.equal(by({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: THREAD_A }) }), THREAD_A, 'as text, the way it travels in HTTP headers');
  for (const bad of [undefined, null, {}, { 'x-codex-turn-metadata': null }, { 'x-codex-turn-metadata': 'garbage' }, { 'x-codex-turn-metadata': { thread_id: '' } }, { 'x-codex-turn-metadata': { thread_id: 7 } }]) assert.equal(by(bad), 'fallback');
  assert.equal(callerId({}, 'fallback'), 'fallback');
});

// ---------------------------------------------------------------------------------------------------------- lead: tools

test('soma_task gives the lead its assignment and what is left of its budget', async () => {
  const home = newHome({ a: 'running', b: 'running' });
  updateFleet(home, (f) => { Object.assign(getRow(f, 'a'), { worktree: '/wt/a', branch: 'soma/a', base_sha: 'abc', harness: 'H2' }); });
  writeJsonAtomic(paths(home).lead('a').usage, { est_tokens: 1000, requests: 5, active_minutes: 2.5 });
  assert.deepEqual(await call(leadBus(home), 'soma_task'), {
    ok: true, id: 'a', title: 'Task a', brief: 'Brief of a', repo: 'app', worktree: '/wt/a', branch: 'soma/a', base_branch: 'main', base_sha: 'abc', verify_hint: 'npm test', harness: 'H2',
    budget: { class: 'iterate', tokens: 8000000, requests: 600, active_minutes: 720, used: { tokens: 1000, requests: 5, active_minutes: 2.5 } },
    messages: [],
  });
  assert.equal((await call(leadBus(home, { lead: 'b' }), 'soma_task')).budget.used.tokens, 0);
  await refused('UNKNOWN_LEAD', leadBus(home, { lead: 'zz' }), 'soma_task');
});

test('soma_report files each kind of report in the lead\'s own stream', async () => {
  const home = newHome({ a: 'running' });
  const bus = leadBus(home);
  const started = await call(bus, 'soma_report', { type: 'STARTED' });
  assert.equal(started.clamped, false);
  assert.equal(readStream(home, 'a')[0].id, started.event_id);
  await call(bus, 'soma_report', { type: 'milestone', payload: { note: 'half way' } });
  await call(bus, 'soma_report', { type: 'COMPLETED', payload: { summary: 'All done.', paths: ['a.txt'], verify_output: 'ok' } });
  await call(bus, 'soma_checkpoint', { note: 'tests run' });
  assert.deepEqual(readStream(home, 'a').map((e) => [e.type, e.payload]), [
    ['STARTED', {}], ['MILESTONE', { note: 'half way' }], ['COMPLETED', { summary: 'All done.', paths: ['a.txt'], verify_output: 'ok' }], ['MILESTONE', { note: 'tests run', checkpoint: true }],
  ]);
  assert.equal((await call(bus, 'soma_report', { type: 'ERROR', payload: { message: 'x'.repeat(5000) } })).clamped, true);
});

test('a report that says too little is refused, with the field that is missing', async () => {
  const home = newHome({ a: 'running' });
  const bus = leadBus(home);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', { type: 'COMPLETED', payload: { paths: [] } }), /summary/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', { type: 'ERROR' }), /message/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', { type: 'KILLED', payload: { by: 'me' } }), /STARTED, HARNESS, MILESTONE, NEEDS_INPUT, COMPLETED, ERROR/, 'the fleet\'s events are not a lead\'s to write');
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', { type: 'MILESTONE', payload: 'half way' }), /payload/);
  assert.deepEqual(readStream(home, 'a'), []);
});

test('a HARNESS report is checked, and stored under its proper id', async () => {
  const home = newHome({ a: 'running' });
  const bus = leadBus(home);
  const report = (payload) => ({ type: 'HARNESS', payload });
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', report({ harness_id: 'H2', budget_class: 'standard' })), /^budget_class/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', report({ harness_id: 'H5', budget_class: 'babysit' })), /^harness_id.*switched off/);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', report({ harness_id: 'H1', budget_class: 'standard', verify_command: 'x'.repeat(2001) })), /^verify_command/, 'half a command is another command');
  await call(bus, 'soma_report', report({ harness_id: 'h1 one-shot-pipeline', budget_class: 'standard', verify_command: 'npm test' }));
  assert.equal(readStream(home, 'a')[0].payload.harness_id, 'H1');
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', report({ harness_id: 'H2', budget_class: 'iterate' })), /^supersedes/);
  assert.equal((await call(bus, 'soma_report', report({ harness_id: 'H2', budget_class: 'iterate', supersedes: true }))).ok, true);
});

test('messages ride on the next successful reply, once, claimed for this turn', async () => {
  const home = newHome({ a: 'running' });
  const bus = leadBus(home, { turn: 'turn-9' });
  const sent = post(home, 'a', { kind: 'message', text: 'Use H4 instead.', from: 'orchestrator' });
  await refused('BAD_ARGUMENT', bus, 'soma_checkpoint', {});
  assert.equal(pending(home, 'a').length, 1, 'a refusal carries no messages, so it must not use them up');
  const reply = await call(bus, 'soma_checkpoint', { note: 'x' });
  assert.deepEqual(reply.messages, [{ id: sent.id, kind: 'message', text: 'Use H4 instead.', question_id: null }]);
  assert.deepEqual((await call(bus, 'soma_checkpoint', { note: 'y' })).messages, []);
  assert.equal(readJson(paths(home).lead('a').delivered)[sent.id].turn, 'turn-9');
  confirm(home, 'a', 'turn-9');
});

test('more messages than fit into one reply come with the next ones', async () => {
  const home = newHome({ a: 'running' });
  updateFleet(home, (f) => { getRow(f, 'a').brief = '"quoted"\n'.repeat(1700); });
  const sent = ['1', '2', '3', '4'].map((n) => post(home, 'a', { kind: 'message', text: n.repeat(15_000) }).id);
  const bus = leadBus(home);
  const got = [await call(bus, 'soma_task'), await call(bus, 'soma_checkpoint', { note: 'x' }), await call(bus, 'soma_report', { type: 'STARTED' })];
  assert.deepEqual(got.map((reply) => reply.messages.length), [0, 2, 2], 'a long brief leaves no room; they are not lost');
  assert.deepEqual(got.flatMap((reply) => reply.messages.map((m) => m.id)), sent);
});

test('without a turn from the runner the claim uses the one in runner.json', async () => {
  const home = newHome({ a: 'running' });
  writeJsonAtomic(paths(home).lead('a').runner, { turn: 'from-file' });
  const { id } = post(home, 'a', { kind: 'message', text: 'x' });
  await call(leadBus(home, { turn: null }), 'soma_task');
  assert.equal(readJson(paths(home).lead('a').delivered)[id].turn, 'from-file');
});

test('a report is filed even when the mailbox, the fleet file or the config is damaged', async () => {
  const home = newHome({ a: 'running' });
  mkdirSync(paths(home).lead('a').dir, { recursive: true });
  post(home, 'a', { kind: 'message', text: 'x' });
  writeFileSync(paths(home).lead('a').delivered, '{');
  writeFileSync(paths(home).fleet, '{');
  writeFileSync(paths(home).config, '{');
  const bus = leadBus(home);
  const reply = await call(bus, 'soma_report', { type: 'ERROR', payload: { message: 'stuck' } });
  assert.deepEqual([reply.ok, reply.messages], [true, []]);
  assert.equal((await call(bus, 'soma_ask', { question: 'Which?' })).status, 'NO_ANSWER_YET');
  await refused('CORRUPT_STATE', bus, 'soma_task');
});

test('a lead whose task was stopped is told so', async () => {
  for (const status of ['killed', 'failed', 'done']) {
    const home = newHome({ a: status });
    for (const [name, args] of [['soma_report', { type: 'STARTED' }], ['soma_checkpoint', { note: 'x' }], ['soma_ask', { question: 'x' }]]) {
      assert.match(await refused('BAD_STATE', leadBus(home), name, args), new RegExp(status));
    }
    assert.deepEqual(readStream(home, 'a'), []);
  }
});

// ------------------------------------------------------------------------------------------------------- lead: soma_ask

test('an answer that comes in time is returned in the same turn', async () => {
  const home = newHome({ a: 'running' });
  const deps = fakeDeps({
    onSleep: () => {
      if (deps.clock !== T + 3000) return;
      post(home, 'a', { kind: 'message', text: 'By the way.' });
      post(home, 'a', { kind: 'answer', text: 'Use B.', question_id: 'q1' });
    },
  });
  const bus = createBus({ role: 'lead', home, lead: 'a', turn: 't', deps });
  const reply = await call(bus, 'soma_ask', { question: 'A or B?', options: ['A', 'B'], recommendation: 'A' });
  assert.equal(deps.clock, T + 4000, 'as soon as it is there');
  assert.deepEqual([reply.ok, reply.question_id, reply.status, reply.answer], [true, 'q1', 'ANSWERED', 'Use B.']);
  assert.deepEqual(reply.messages.map((m) => m.text), ['By the way.'], 'the answer is not repeated among the messages');
  assert.deepEqual(readStream(home, 'a').map((e) => [e.type, e.payload]), [['NEEDS_INPUT', { question_id: 'q1', question: 'A or B?', options: ['A', 'B'], recommendation: 'A' }]]);
  assert.deepEqual(pending(home, 'a'), []);
});

test('without an answer it gives up after ask_wait_s and says what to do', async () => {
  const home = newHome({ a: 'running' }, { ask_wait_s: 20, mailbox_poll_ms: 3000 });
  const deps = fakeDeps();
  const bus = createBus({ role: 'lead', home, lead: 'a', turn: 't', deps });
  const reply = await call(bus, 'soma_ask', { question: 'Which?' });
  assert.deepEqual(reply, { ok: true, question_id: 'q1', status: 'NO_ANSWER_YET', instruction: 'End your turn now. You will be resumed with the answer.', messages: [] });
  assert.equal(deps.clock - T, 20_000);
});

test('an answer that slips in at the last moment is returned, not lost', async () => {
  const home = newHome({ a: 'running' }, { ask_wait_s: 2 });
  const bus = leadBus(home, { onSleep: (deps) => { if (deps.clock === T + 1000) post(home, 'a', { kind: 'answer', text: 'B', question_id: 'q1' }); } });
  assert.equal((await call(bus, 'soma_ask', { question: 'Which?' })).answer, 'B');

  const other = newHome({ a: 'running' }, { ask_wait_s: 0 });
  let posted = false;
  const late = leadBus(other, {
    pidStart(pid) { // asked for when the mailbox is being locked for the claim, after the last look for an answer
      if (!posted && readStream(other, 'a').length === 1) {
        posted = true;
        post(other, 'a', { kind: 'answer', text: 'C', question_id: 'q1' });
      }
      return realDeps.pidStart(pid);
    },
  });
  const { status, answer, messages } = await call(late, 'soma_ask', { question: 'Which?' });
  assert.deepEqual([posted, status, answer, messages], [true, 'ANSWERED', 'C', []]);
});

test('asking the same thing again waits for the same answer, without waking anybody twice', async () => {
  const home = newHome({ a: 'running' }, { ask_wait_s: 1 });
  const bus = leadBus(home);
  const question = 'Which? '.repeat(300); // longer than what is stored
  await call(bus, 'soma_ask', { question });
  assert.equal((await call(bus, 'soma_ask', { question })).question_id, 'q1');
  assert.equal((await call(bus, 'soma_report', { type: 'NEEDS_INPUT', payload: { question } })).question_id, 'q1');
  assert.equal(readStream(home, 'a').length, 1);
  post(home, 'a', { kind: 'answer', text: 'B', question_id: 'q1' });
  assert.equal((await call(bus, 'soma_ask', { question })).answer, 'B');
  assert.equal((await call(bus, 'soma_ask', { question })).answer, 'B', 'also after it was delivered');
});

test('another question gets another id and replaces the first', async () => {
  const home = newHome({ a: 'running' }, { ask_wait_s: 0 });
  const bus = leadBus(home);
  await call(bus, 'soma_ask', { question: 'First?' });
  post(home, 'a', { kind: 'answer', text: 'late', question_id: 'q1' });
  const second = await call(bus, 'soma_ask', { question: 'Second?' });
  assert.deepEqual([second.question_id, second.status], ['q2', 'NO_ANSWER_YET']);
  assert.deepEqual(second.messages.map((m) => [m.kind, m.question_id]), [['answer', 'q1']], 'the late answer still arrives, as a message');
});

test('soma_report NEEDS_INPUT files a question without waiting', async () => {
  const home = newHome({ a: 'running' });
  const deps = fakeDeps();
  const bus = createBus({ role: 'lead', home, lead: 'a', turn: 't', deps });
  const reply = await call(bus, 'soma_report', { type: 'NEEDS_INPUT', payload: { question: 'Which?' } });
  assert.deepEqual([reply.question_id, reply.event_id, deps.clock], ['q1', readStream(home, 'a')[0].id, T]);
  assert.match(await refused('BAD_ARGUMENT', bus, 'soma_report', { type: 'NEEDS_INPUT', payload: { question: ' ' } }), /question/);
});

// --------------------------------------------------------------------------------------------------- orchestrator: lease

test('only soma_adopt and soma_status answer somebody who does not hold the fleet', async () => {
  const home = newHome({ a: 'running' });
  const bus = orchBus(home);
  const args = {
    soma_release: {}, soma_inbox: {}, soma_enqueue: { tasks: [] }, soma_answer: { lead: 'a', answer: 'x' }, soma_send: { lead: 'a', message: 'x' }, soma_kill: { lead: 'a', reason: 'x' },
    soma_resume: { lead: 'a' }, soma_budget: { lead: 'a', tokens: 9 }, soma_queue: { action: 'pause' }, soma_transcript: { lead: 'a' }, soma_digest: {},
  };
  assert.deepEqual([...Object.keys(args), 'soma_adopt', 'soma_status'].sort(), ORCH_TOOLS.map((t) => t.name).sort());
  for (const [name, input] of Object.entries(args)) assert.match(await refused('NOT_HOLDER', bus, name, input, THREAD_A), /soma_adopt/, name);
  assert.equal((await call(bus, 'soma_status', {}, THREAD_A)).ok, true);
  assert.equal(existsSync(paths(home).queuePaused), false);
});

test('adopting gives the fleet to the calling thread, with the contract', async () => {
  const home = newHome({ a: 'running' });
  appendEvent(home, 'a', { type: 'STARTED', payload: {} });
  const bus = orchBus(home);
  const reply = await call(bus, 'soma_adopt', {}, THREAD_A);
  assert.deepEqual([reply.lease_seq, reply.wake, reply.stolen_from, reply.unread], [1, 'pull', null, 1]);
  assert.equal(reply.contract, readFileSync(new URL('../../prompts/orchestrator.md', import.meta.url), 'utf8'));
  assert.deepEqual([readLease(home).holder_id, readLease(home).kind, readLease(home).pid], [THREAD_A, 'session', null]);
  assert.equal((await call(bus, 'soma_inbox', {}, THREAD_A)).ok, true);
});

test('two sessions that share one bus process are told apart by their threads', async () => {
  const home = newHome({ a: 'running' });
  const bus = orchBus(home);
  await call(bus, 'soma_adopt', {}, THREAD_A);
  await refused('NOT_HOLDER', bus, 'soma_inbox', {}, THREAD_B);
  assert.match(await refused('NOT_HOLDER', bus, 'soma_adopt', {}, THREAD_B), /force/);
  const stolen = await call(bus, 'soma_adopt', { force: true }, THREAD_B);
  assert.deepEqual([stolen.lease_seq, stolen.stolen_from], [2, THREAD_A]);
  assert.match(await refused('NOT_HOLDER', bus, 'soma_inbox', {}, THREAD_A), new RegExp(THREAD_B));
  assert.equal(readStream(home, 'fleet').filter((e) => e.type === 'DEMOTED').length, 1);
});

test('a host that sends no thread is one caller per bus process', async () => {
  const home = newHome();
  const [one, other] = [orchBus(home), orchBus(home)];
  assert.equal((await call(one, 'soma_adopt')).ok, true);
  assert.equal((await call(one, 'soma_inbox')).ok, true);
  await refused('NOT_HOLDER', other, 'soma_inbox');
});

test('every call by the holder counts as a heartbeat, and release ends the lease', async () => {
  const home = newHome();
  const deps = fakeDeps();
  const bus = createBus({ role: 'orch', home, deps });
  await call(bus, 'soma_adopt', {}, THREAD_A);
  deps.clock += 5000;
  await call(bus, 'soma_status', {}, THREAD_A);
  assert.equal(readLease(home).heartbeat_at, T + 5000, 'also the calls that need no lease');
  deps.clock += 5000;
  await call(bus, 'soma_status', {}, THREAD_B);
  assert.equal(readLease(home).heartbeat_at, T + 5000, 'but not those of others');
  assert.deepEqual(await call(bus, 'soma_release', {}, THREAD_A), { ok: true, released: true });
  assert.equal(readLease(home), null);
});

test('a damaged lease can be replaced, with force', async () => {
  const home = newHome();
  writeFileSync(paths(home).lease, '{');
  const bus = orchBus(home);
  assert.match(await refused('CORRUPT_STATE', bus, 'soma_adopt', {}, THREAD_A), /force/);
  await refused('CORRUPT_STATE', bus, 'soma_inbox', {}, THREAD_A);
  assert.equal((await call(bus, 'soma_adopt', { force: true }, THREAD_A)).ok, true);
  assert.equal((await call(bus, 'soma_inbox', {}, THREAD_A)).ok, true);
});

test('a silent holder can be replaced after lease_stale_s', async () => {
  const home = newHome({}, { lease_stale_s: 60 });
  const deps = fakeDeps();
  const bus = createBus({ role: 'orch', home, deps });
  await call(bus, 'soma_adopt', {}, THREAD_A);
  deps.clock += 61_000;
  assert.equal((await call(bus, 'soma_adopt', {}, THREAD_B)).stolen_from, THREAD_A);
});

test('a pane is recorded only when it belongs to the calling Codex', async () => {
  const TMUX = '/private/tmp/tmux-501/default,123,0';
  const seen = [];
  const at = (paneTty, ttyOf) => ({ env: { TMUX, TMUX_PANE: '%3' }, paneTty: async (...a) => { seen.push(a); return paneTty; }, ttyOf: async (pid) => (pid === 77 ? ttyOf : null) });
  const adopt = async (terminal) => {
    const home = newHome();
    const reply = await call(orchBus(home, terminal), 'soma_adopt', {}, THREAD_A);
    return [reply.wake, readLease(home).wake, readLease(home).pid];
  };
  assert.deepEqual(await adopt(at('/dev/ttys004', 'ttys004')), ['tmux', { socket: '/private/tmp/tmux-501/default', pane: '%3', tty: 'ttys004', host_pid: 77 }, 77]);
  assert.deepEqual(seen[0], ['/private/tmp/tmux-501/default', '%3']);
  for (const terminal of [at('/dev/ttys009', 'ttys004'), at('/dev/ttys004', '??'), at(null, 'ttys004'), at('/dev/ttys004', null), { env: { TMUX_PANE: '%3' } }]) {
    assert.deepEqual(await adopt(terminal), ['pull', null, null]);
  }
});

test('a session that comes back in a new process keeps its lease, and its new process is recorded', async () => {
  const home = newHome();
  const terminal = (ppid) => ({ ppid, env: { TMUX: '/s,1,0', TMUX_PANE: '%3' }, paneTty: async () => '/dev/ttys004', ttyOf: async () => 'ttys004', pidStart: (pid) => (pid === process.pid ? realDeps.pidStart(pid) : 5000 + pid) });
  await call(orchBus(home, terminal(77)), 'soma_adopt', {}, THREAD_A);
  assert.equal(readLease(home).pid, 77);
  assert.equal((await call(orchBus(home, terminal(88)), 'soma_inbox', {}, THREAD_A)).ok, true);
  assert.deepEqual([readLease(home).pid, readLease(home).wake.host_pid, readLease(home).seq], [88, 88, 1]);
});

test('the headless orchestrator gets its lease from its runner, never through the bus', async () => {
  const home = newHome({ a: 'running' });
  const bus = orchBus(home, { orchSession: 'orch-1' });
  assert.match(await refused('NOT_HOLDER', bus, 'soma_adopt', { force: true }, THREAD_A), /runner|codex-soma orch/);
  assert.equal(readLease(home), null);
  acquire(home, { holder_id: 'orch-1', kind: 'headless', pid: process.pid, wake: null }, { deps: fakeDeps() });
  const reply = await call(bus, 'soma_adopt', {}, THREAD_A);
  assert.deepEqual([reply.ok, reply.wake, reply.lease_seq], [true, 'runner', 1]);
  assert.match(reply.contract, /soma orchestrator/);
  assert.equal((await call(bus, 'soma_inbox', {}, THREAD_B)).ok, true, 'its thread does not matter');
  const later = orchBus(home, { orchSession: 'orch-1', now: () => T + 9000 });
  await call(later, 'soma_inbox', {}, THREAD_A);
  assert.equal(readLease(home).heartbeat_at, T, 'a bus that lives for one turn says nothing about the session');
  await refused('BAD_STATE', bus, 'soma_release', {}, THREAD_A);
  acquire(home, { holder_id: THREAD_B, kind: 'session', pid: null, wake: null }, { force: true });
  await refused('NOT_HOLDER', bus, 'soma_adopt', { force: true }, THREAD_A);
});

test('a lead can never get at the orchestrator\'s tools', async () => {
  const home = newHome({ a: 'running' });
  for (const { name } of ORCH_TOOLS) {
    await refused('LEAD_FORBIDDEN', leadBus(home), name, {});
    await refused('LEAD_FORBIDDEN', orchBus(home, { lead: 'a' }), name, {}, THREAD_A);
  }
  assert.equal(readLease(home), null);
});

// -------------------------------------------------------------------------------------------------- orchestrator: tools

test('soma_status shows the fleet at a glance', async () => {
  const home = newHome({ a: 'running', b: 'queued', c: 'done', d: 'waiting' }, { max_leads: 4 });
  updateFleet(home, (f) => { Object.assign(getRow(f, 'a'), { harness: 'H2', branch: 'soma/a', attempts: 1 }); });
  writeJsonAtomic(paths(home).lead('a').usage, { est_tokens: 4000000, requests: 5, active_minutes: 2 });
  appendEvent(home, 'd', { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: 'Which?' } });
  const status = await call(orchBus(home), 'soma_status', {}, THREAD_A);
  assert.deepEqual(status.counts, { running: 1, queued: 1, done: 1, waiting: 1 });
  assert.deepEqual(status.slots, { used: 2, max: 4 });
  assert.deepEqual([status.paused, status.frozen_until, status.watchdog_alive, status.lease], [false, null, false, null]);
  const a = status.leads.find((l) => l.id === 'a');
  assert.deepEqual(a, { id: 'a', title: 'Task a', repo: 'app', status: 'running', harness: 'H2', branch: 'soma/a', attempts: 1, budget: { class: 'iterate', pct: 50 }, updated: iso(T) });
  assert.deepEqual(status.leads.find((l) => l.id === 'b'), { id: 'b', title: 'Task b', repo: 'app', status: 'queued', updated: iso(T) }, 'what says nothing is left out');
  assert.equal(status.leads.find((l) => l.id === 'd').question.text, 'Which?');
  assert.deepEqual(status.leads.map((l) => l.id), ['d', 'a', 'b', 'c'], 'whoever waits comes first, what is over last');
  const one = await call(orchBus(home), 'soma_status', { lead: 'a' }, THREAD_A);
  assert.deepEqual([one.leads.length, one.leads[0].brief, one.leads[0].budget.used.requests], [1, 'Brief of a', 5]);
  await refused('UNKNOWN_LEAD', orchBus(home), 'soma_status', { lead: 'zz' }, THREAD_A);
  await refused('UNKNOWN_LEAD', orchBus(home), 'soma_status', { lead: '../x' }, THREAD_A);
});

test('soma_status lists what is under way in full, and of a long history only the end', async () => {
  const home = newHome(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`d${i}`, 'done'])));
  updateFleet(home, (f) => { f.tasks.forEach((row, i) => { row.finished_at = T + i; }); });
  const few = await call(orchBus(home), 'soma_status', {}, THREAD_A);
  assert.deepEqual([few.leads.map((l) => l.id).slice(0, 3), few.leads.length, few.not_shown, few.counts.done], [['d29', 'd28', 'd27'], 10, 20, 30]);
  assert.equal(createControls({ home, by: 'operator', deps: fakeDeps() }).status().leads.length, 30, 'the CLI has room for all');
  const long = newHome(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`task-${i}`, 'queued'])));
  updateFleet(long, (f) => { for (const row of f.tasks) row.title = '"ü" '.repeat(50); });
  const many = await call(orchBus(long), 'soma_status', {}, THREAD_A);
  assert.ok(many.leads.length > 20 && many.leads.length + many.not_shown === 300, `${many.leads.length} + ${many.not_shown}`);
});

test('soma_status reports pause, freeze, a live watchdog, and whose lease it is', async () => {
  const home = newHome();
  const { tool, bus } = await holder(home);
  writeJsonAtomic(paths(home).backpressure, { until: T + 60_000 });
  await tool('soma_queue', { action: 'pause', reason: 'codex is not logged in' });
  const status = await tool('soma_status');
  assert.deepEqual([status.paused, status.pause_reason, status.frozen_until], [true, 'codex is not logged in', iso(T + 60_000)]);
  assert.deepEqual([status.lease.holder_id, status.lease.you], [THREAD_A, true]);
  assert.equal((await call(bus, 'soma_status', {}, THREAD_B)).lease.you, false);
  for (const over of [{ until: T - 1 }, { active: false, until: null }]) {
    writeJsonAtomic(paths(home).backpressure, over);
    assert.equal((await tool('soma_status')).frozen_until, null);
  }
  writeFileSync(paths(home).queuePaused, '');
  assert.deepEqual([(await tool('soma_status')).paused, (await tool('soma_status')).pause_reason], [true, null], 'also when somebody made the file by hand');
});

test('soma_status says how full the usage limits are, by the newest numbers there are', async () => {
  const home = newHome({ a: 'running', b: 'done' });
  const bus = orchBus(home);
  const limits = async () => (await call(bus, 'soma_status', {}, THREAD_A)).limits;
  assert.equal(await limits(), null, 'no turn has ended yet');
  const rate = (at, five, week) => ({ rate: { at, primary: { used_percent: five, window_minutes: 300, resets_at_s: T / 1000 + 600 }, secondary: { used_percent: week, window_minutes: 10080, resets_at_s: T / 1000 + 86_400 } } });
  writeJsonAtomic(paths(home).lead('a').usage, rate(T - 5000, 10, 3));
  writeJsonAtomic(paths(home).orch.usage, rate(T - 1000, 12, 4));
  writeJsonAtomic(paths(home).lead('b').usage, rate(T - 9000, 90, 90));
  assert.deepEqual(await limits(), {
    at: iso(T - 1000), primary: { used_percent: 12, window_minutes: 300, resets_at: iso(T + 600_000) }, secondary: { used_percent: 4, window_minutes: 10080, resets_at: iso(T + 86_400_000) },
  });
  assert.equal(createControls({ home, by: 'operator', deps: fakeDeps() }).status({ lead: 'b' }).limits.primary.resets_at, T + 600_000, 'the CLI gets milliseconds, also for a single lead');
});

test('the watchdog counts as alive while it makes its rounds', async () => {
  const home = newHome({}, { tick_ms: 30_000 });
  const bus = orchBus(home);
  const alive = async (state) => {
    writeJsonAtomic(paths(home).watchdog, state);
    return (await call(bus, 'soma_status', {}, THREAD_A)).watchdog_alive;
  };
  assert.equal(await alive({ pid: process.pid, beat: T - 149_000 }), true);
  assert.equal(await alive({ pid: process.pid, beat: T - 151_000 }), false, 'the process is there, but it does nothing');
  assert.equal(await alive({ pid: 999_999, beat: T }), false);
  assert.equal(await alive({}), false);
});

test('soma_inbox hands over what is new, once, unless it is only a look', async () => {
  const home = newHome({ a: 'running' });
  const { tool } = await holder(home);
  for (const n of [1, 2, 3]) appendEvent(home, 'a', { type: 'MILESTONE', payload: { note: String(n) } });
  const notes = ({ events }) => events.map((e) => e.payload.note);
  assert.deepEqual(notes(await tool('soma_inbox', { mark_read: false })), ['1', '2', '3']);
  const first = await tool('soma_inbox', { limit: 2 });
  assert.deepEqual([notes(first), first.remaining], [['1', '2'], 1]);
  assert.deepEqual(notes(await tool('soma_inbox')), ['3']);
  assert.deepEqual((await tool('soma_inbox')).events, []);
  assert.equal(unread(home, 'orch-wake').events.length, 3, 'the wake decision keeps its own place');
});

test('an inbox full of long events comes in portions, and nothing gets lost', async () => {
  const home = newHome({ a: 'running' });
  const { tool } = await holder(home);
  const sent = Array.from({ length: 40 }, (_, i) => appendEvent(home, i % 2 ? 'a' : 'fleet', i % 2
    ? { type: 'COMPLETED', payload: { summary: `"${i}" ü\n`.repeat(300), verify_output: 'y'.repeat(1900) } }
    : { type: 'TELL', payload: { text: `${i}` } }).id);
  const got = [];
  for (let calls_ = 0, left = 1; left > 0; calls_ += 1) {
    const { events, remaining } = await tool('soma_inbox');
    assert.ok(events.length > 0 && calls_ < 20);
    got.push(...events.map((e) => e.id));
    left = remaining;
  }
  assert.deepEqual(got, sent);
});

test('times are given as dates, because a model cannot read milliseconds', async () => {
  const home = newHome({ a: 'running' });
  const { tool } = await holder(home);
  appendEvent(home, 'fleet', { type: 'PARKED', lead: 'a', payload: { reason: 'usage-limit', until: T + 1000 } }, { ...realDeps, now: () => T });
  const [event] = (await tool('soma_inbox')).events;
  assert.deepEqual([event.ts, event.payload.until], [iso(T), iso(T + 1000)]);
});

test('soma_enqueue adds what it can and explains the rest', async () => {
  const home = newHome({ a: 'running' });
  const { tool, no } = await holder(home);
  const task = (id, extra) => ({ id, title: 't', repo: 'app', brief: 'b', ...extra });
  const reply = await tool('soma_enqueue', { tasks: [task('n1', { verify_hint: 'true' }), task('a'), task('n2', { repo: 'x' }), task('n3', { depends_on: 'n1' })] });
  assert.deepEqual(reply.added, ['n1']);
  assert.deepEqual(reply.skipped, [{ id: 'a', reason: 'duplicate' }, { id: 'n2', reason: 'unknown-repo' }, { id: 'n3', reason: 'unknown-field depends_on' }]);
  assert.equal(getRow(readFleet(home), 'n1').status, 'queued');
  assert.match(await no('BAD_ARGUMENT', 'soma_enqueue', { tasks: 'n4' }), /tasks/);
  assert.match(await no('BAD_ARGUMENT', 'soma_enqueue', { tasks: Array.from({ length: 201 }, (_, i) => task(`m${i}`)) }), /200/);
});

test('soma_answer needs an open question, and answers only that one', async () => {
  const home = newHome({ a: 'waiting' });
  const { tool, no } = await holder(home);
  assert.match(await no('BAD_STATE', 'soma_answer', { lead: 'a', answer: 'x' }), /no open question/);
  appendEvent(home, 'a', { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: 'Which?' } });
  assert.match(await no('BAD_STATE', 'soma_answer', { lead: 'a', answer: 'x', question_id: 'q7' }), /q1/);
  const shown = async () => (await tool('soma_status', { lead: 'a' })).leads[0].question?.id ?? null;
  assert.equal(await shown(), 'q1');
  const reply = await tool('soma_answer', { lead: 'a', answer: 'Use B.', question_id: 'q1' });
  assert.equal(await shown(), null, 'an answered question is no longer open');
  assert.equal(reply.question_id, 'q1');
  const [message] = pending(home, 'a');
  assert.deepEqual([message.id, message.kind, message.text, message.question_id, message.from], [reply.message_id, 'answer', 'Use B.', 'q1', 'orchestrator']);
  assert.match(await no('BAD_STATE', 'soma_answer', { lead: 'a', answer: 'C' }), /already.*soma_send/);
  await no('UNKNOWN_LEAD', 'soma_answer', { lead: 'zz', answer: 'x' });
});

test('soma_send posts a message to a lead that can still read it', async () => {
  const home = newHome({ a: 'running', b: 'done' });
  const { tool, no } = await holder(home);
  const { message_id } = await tool('soma_send', { lead: 'a', message: 'Use H4.' });
  assert.deepEqual(pending(home, 'a').map((m) => [m.id, m.kind, m.text]), [[message_id, 'message', 'Use H4.']]);
  assert.match(await no('BAD_STATE', 'soma_send', { lead: 'b', message: 'x' }), /done/);
  await no('BAD_ARGUMENT', 'soma_send', { lead: 'a', message: ' ' });
});

test('soma_kill ends a row without a runner at once, and asks a runner to stop its lead', async () => {
  const home = newHome({ q: 'queued', p: 'parked', live: 'running', dead: 'running', reused: 'running', unclear: 'running', fresh: 'running', over: 'done' });
  const { tool, no } = await holder(home, {
    pidStart: (pid) => { if (pid === 999_998) throw new SomaError('E_PROCESS_UNREADABLE', 'ps failed'); return realDeps.pidStart(pid); },
  });
  const me = { pid: process.pid, start: realDeps.pidStart(process.pid) };
  writeJsonAtomic(paths(home).lead('live').runner, { ...me, codex: null });
  writeJsonAtomic(paths(home).lead('dead').runner, { pid: 999_999, start: 5, codex: null, children: [] });
  writeJsonAtomic(paths(home).lead('reused').runner, { pid: process.pid, start: 5, codex: null, children: [] });
  writeJsonAtomic(paths(home).lead('unclear').runner, { pid: 999_998, start: 5, codex: null, children: [] });
  updateFleet(home, (f) => { getRow(f, 'fresh').launched_at = T - 1000; });
  for (const id of ['q', 'p']) assert.equal((await tool('soma_kill', { lead: id, reason: 'not needed' })).status, 'killed', id);
  // The runner of two of them is dead. Nobody knows whether it has left something running, so somebody has to look first.
  for (const id of ['live', 'unclear', 'fresh', 'dead', 'reused']) {
    assert.equal((await tool('soma_kill', { lead: id, reason: 'wrong approach' })).status, 'stopping', id);
    assert.equal(getRow(readFleet(home), id).status, 'running', 'its runner moves it once codex is gone');
    assert.deepEqual(readJson(paths(home).lead(id).stop), { by: 'orchestrator', reason: 'wrong approach', at: T });
  }
  assert.deepEqual(readStream(home, 'fleet').filter((e) => e.type === 'KILLED').map((e) => [e.lead, e.payload.reason]), [
    ...['q', 'p'].map((id) => [id, 'not needed']), ...['live', 'unclear', 'fresh', 'dead', 'reused'].map((id) => [id, 'wrong approach']),
  ]);
  await no('BAD_STATE', 'soma_kill', { lead: 'over', reason: 'x' });
});

test('a lead that was shut down a moment ago has no processes, so it can be stopped for good at once', async () => {
  const home = newHome({ a: 'running' });
  const { tool } = await holder(home);
  updateFleet(home, (f) => { getRow(f, 'a').launched_at = T - 1000; });
  writeJsonAtomic(paths(home).lead('a').runner, { pid: 999_999, start: 5, codex: null, children: [], phase: 'stopped', beat: T - 500 });
  assert.equal((await tool('soma_kill', { lead: 'a', reason: 'x' })).status, 'killed');
});

test('a lead whose runner died but whose codex is still running is not declared dead', async () => {
  const home = newHome({ a: 'running' });
  const { tool } = await holder(home);
  writeJsonAtomic(paths(home).lead('a').runner, { pid: 999_999, start: 5, codex: { pid: process.pid, start: realDeps.pidStart(process.pid) }, children: [] });
  assert.equal((await tool('soma_kill', { lead: 'a', reason: 'x' })).status, 'stopping', 'the next runner cleans up and obeys STOP');
});

test('a lead whose checks are running is stopped by the watchdog, which started them', async () => {
  const start = realDeps.pidStart(process.pid);
  for (const [gate, expected, aside] of [
    [{ state: 'running', pid: process.pid, start }, 'stopping'], [{ state: 'starting', at: T - 1000 }, 'stopping'],
    [{ state: 'running', pid: 999_999, start: 5 }, 'stopping'], // what it had started may live on
    [{ state: 'done' }, 'killed'], [{ state: 'stopped' }, 'killed'], [null, 'killed'], [{ state: 'error' }, 'stopping', true], // files of the lead are not back
  ]) {
    const home = newHome({ a: 'completing' });
    const files = paths(home).lead('a');
    if (gate) writeJsonAtomic(files.gate, gate);
    if (aside) { mkdirSync(files.aside, { recursive: true }); writeFileSync(join(files.aside, 'list'), ''); }
    const { tool } = await holder(home);
    assert.equal((await tool('soma_kill', { lead: 'a', reason: 'x' })).status, expected, JSON.stringify(gate));
    assert.equal(existsSync(paths(home).lead('a').stop), expected === 'stopping');
  }
});

test('soma_kill also ends what a finished lead has left running, and only then', async (t) => {
  const home = newHome({ a: 'failed' });
  const { tool, no } = await holder(home);
  assert.match(await no('BAD_STATE', 'soma_kill', { lead: 'a', reason: 'x' }), /already failed/);
  const code = "const c = require('node:child_process').spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); console.log(c.pid); c.unref();";
  const pid = Number((await run(process.execPath, ['-e', code])).stdout);
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ } });
  writeJsonAtomic(paths(home).lead('a').runner, { pid: 999_999, start: 5, beat: T - 600_000, codex: null, children: [{ pid, start: realDeps.pidStart(pid) }] });
  const { status, ended } = await tool('soma_kill', { lead: 'a', reason: 'something of it still runs' });
  assert.deepEqual([status, ended], ['failed', 1]);
  assert.equal(isAlive(pid), false);
  assert.equal(readStream(home, 'fleet').at(-1).type, 'KILLED');
  await no('BAD_STATE', 'soma_kill', { lead: 'a', reason: 'x' });

  // The operator looks at the result, long after the lead has ended. That is his.
  const tree = mkdtempSync(join(world.tmp, 'tree-'));
  writeJsonAtomic(paths(home).lead('a').tree, { dir: tree });
  updateFleet(home, (f) => { getRow(f, 'a').finished_at = Date.now() - 5000; });
  const his = Number((await run(process.execPath, ['-e', code], { cwd: tree })).stdout);
  t.after(() => { try { process.kill(his, 'SIGKILL'); } catch { /* it is gone */ } });
  await no('BAD_STATE', 'soma_kill', { lead: 'a', reason: 'x' });
  assert.equal(isAlive(his), true);
});

test('soma_resume puts a stopped lead back in the queue, with a note', async () => {
  const home = newHome({ f: 'failed', k: 'killed', p: 'parked', r: 'running', d: 'done' });
  const { tool, no } = await holder(home);
  writeJsonAtomic(paths(home).lead('k').stop, {});
  writeJsonAtomic(paths(home).lead('k').budgetTripped, {});
  for (const id of ['f', 'k', 'p']) assert.equal((await tool('soma_resume', { lead: id, note: 'Try again.' })).status, 'queued', id);
  const row = getRow(readFleet(home), 'k');
  assert.deepEqual([row.status, row.resume], ['queued', true]);
  assert.equal(existsSync(paths(home).lead('k').stop) || existsSync(paths(home).lead('k').budgetTripped), false);
  assert.deepEqual(pending(home, 'k').map((m) => m.text), ['Try again.']);
  assert.deepEqual(readStream(home, 'fleet').filter((e) => e.type === 'RESUMED').map((e) => [e.lead, e.payload]), ['f', 'k', 'p'].map((id) => [id, { by: 'orchestrator', note: 'Try again.' }]));
  assert.match(await no('BAD_STATE', 'soma_resume', { lead: 'r', note: 'x' }), /running/);
  assert.deepEqual(pending(home, 'r'), [], 'a refused resume posts nothing');
  assert.match(await no('BAD_STATE', 'soma_resume', { lead: 'd' }), /new id/);
});

test('the note of a resume answers a question that is still open, or the lead would ask again', async () => {
  const home = newHome({ a: 'killed', b: 'killed', c: 'killed' });
  const { tool } = await holder(home);
  for (const lead of ['a', 'b']) appendEvent(home, lead, { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: 'Which colour?' } });
  await tool('soma_resume', { lead: 'a', note: 'Blue.' });
  await tool('soma_resume', { lead: 'b' });
  await tool('soma_resume', { lead: 'c', note: 'Go on.' });
  assert.deepEqual(pending(home, 'a').map((m) => [m.kind, m.text, m.question_id]), [['answer', 'Blue.', 'q1']]);
  assert.deepEqual(pending(home, 'b'), [], 'without one it stays open');
  assert.deepEqual(pending(home, 'c').map((m) => [m.kind, m.text]), [['message', 'Go on.']]);
});

test('a lead whose worktree was cleaned away can neither go on nor read anything', async () => {
  const home = newHome({ a: 'failed', b: 'failed', c: 'failed' });
  const { tool, no } = await holder(home);
  updateFleet(home, (fleet) => {
    Object.assign(getRow(fleet, 'a'), { thread_id: '019bfc3e-0000-7000-8000-000000000001', worktree: null });
    Object.assign(getRow(fleet, 'c'), { thread_id: '019bfc3e-0000-7000-8000-000000000003', worktree: '/w/c' });
  });
  for (const [name, args] of [['soma_resume', { note: 'x' }], ['soma_send', { message: 'x' }]]) {
    assert.match(await no('BAD_STATE', name, { lead: 'a', ...args }), /worktree of a was cleaned away.*new task/, name);
  }
  assert.deepEqual([getRow(readFleet(home), 'a').status, pending(home, 'a')], ['failed', []]);
  assert.equal((await tool('soma_resume', { lead: 'b' })).status, 'queued', 'one that never had a turn has nothing to lose and starts afresh');
  assert.equal((await tool('soma_resume', { lead: 'c' })).status, 'queued', 'one that still has everything goes on');
});

test('a lead that spent its budget needs a larger one before it can go on', async () => {
  const home = newHome({ a: 'parked' });
  const { tool, no } = await holder(home);
  writeJsonAtomic(paths(home).lead('a').usage, { est_tokens: 4000001, requests: 5, active_minutes: 2 });
  assert.match(await no('BAD_STATE', 'soma_resume', { lead: 'a' }), /soma_budget/);
  assert.equal(getRow(readFleet(home), 'a').status, 'parked');
  const raised = await tool('soma_budget', { lead: 'a', tokens: 6000000 });
  assert.deepEqual([raised.budget.tokens, raised.budget.requests, raised.still_spent], [6000000, 600, false]);
  assert.equal((await tool('soma_budget', { lead: 'a', tokens: 5 })).budget.tokens, 6000000);
  assert.equal((await tool('soma_resume', { lead: 'a' })).status, 'queued');
});

test('soma_budget says when a raise is not enough, and needs at least one cap', async () => {
  const home = newHome({ a: 'parked', d: 'done' });
  const { tool, no } = await holder(home);
  writeJsonAtomic(paths(home).lead('a').usage, { est_tokens: 9000000, requests: 5, active_minutes: 2 });
  assert.equal((await tool('soma_budget', { lead: 'a', tokens: 5000000 })).still_spent, true);
  assert.match(await no('BAD_ARGUMENT', 'soma_budget', { lead: 'a' }), /tokens, requests, active_minutes/);
  await no('BAD_ARGUMENT', 'soma_budget', { lead: 'a', tokens: -1 });
  await no('BAD_STATE', 'soma_budget', { lead: 'd', tokens: 9000000 });
});

test('soma_queue pauses and resumes admission', async () => {
  const home = newHome();
  const { tool, no } = await holder(home);
  assert.equal((await tool('soma_queue', { action: 'status' })).paused, false);
  assert.deepEqual(await tool('soma_queue', { action: 'pause', reason: 'release day' }), { ok: true, paused: true, pause_reason: 'release day' });
  assert.deepEqual(readJson(paths(home).queuePaused), { by: 'orchestrator', reason: 'release day', at: T });
  assert.equal((await tool('soma_queue', { action: 'pause', reason: 'another' })).pause_reason, 'release day', 'the first one stays, since it still holds');
  assert.equal((await tool('soma_queue', { action: 'resume' })).paused, false);
  assert.equal((await tool('soma_queue', { action: 'resume' })).paused, false);
  assert.match(await no('BAD_ARGUMENT', 'soma_queue', { action: 'stop' }), /pause.*resume.*status/);
});

test('soma_transcript shows the end of what a lead did', async () => {
  const home = newHome({ a: 'running' });
  const { tool, no } = await holder(home);
  assert.match((await tool('soma_transcript', { lead: 'a' })).text, /nothing yet/);
  const { turns } = paths(home).lead('a');
  mkdirSync(dirname(turns), { recursive: true });
  const say = (text) => `${JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text } })}\n`;
  writeFileSync(turns, `garbage\n${Array.from({ length: 300 }, (_, i) => say(`step ${i}`)).join('')}${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5 } })}\n`);
  const { text } = await tool('soma_transcript', { lead: 'a', lines: 3 });
  assert.equal(text.split('\n').length, 3);
  assert.match(text, /step 298[\s\S]*step 299[\s\S]*turn ended/);
  writeFileSync(turns, Array.from({ length: 300 }, (_, i) => say(`"${i}" ${'x'.repeat(i % 50 === 0 ? 9000 : 300)} end`)).join(''));
  const long = (await tool('soma_transcript', { lead: 'a', lines: 400 })).text.split('\n');
  assert.ok(long.length > 50 && long.length < 300, String(long.length));
  assert.match(long.at(-1), /"299" x+ end$/);
  assert.ok(long.some((line) => line.length < 2100 && line.endsWith('…')), 'a very long line is cut, so that others have room');
  await no('BAD_ARGUMENT', 'soma_transcript', { lead: 'a', lines: 401 });
});

test('soma_digest hands the fleet and its whole log to the composer', async () => {
  const home = newHome({ a: 'running' });
  const { tool } = await holder(home, { composeDigest: ({ fleet, events, now }) => `# ${fleet.tasks.length} ${events.length} ${now}` });
  appendEvent(home, 'a', { type: 'STARTED', payload: {} });
  assert.equal((await tool('soma_digest')).markdown, `# 1 1 ${T}`);
});

test('a digest that is too long is cut at the end, and says where the rest is', async () => {
  const { tool } = await holder(newHome(), { composeDigest: () => Array.from({ length: 3000 }, (_, i) => `- line ${i}`).join('\n') });
  const { markdown } = await tool('soma_digest');
  assert.match(markdown, /^- line 0\n- line 1\n/);
  assert.match(markdown, /codex-soma digest/);
});

test('trouble with the state has its own codes, and an unknown failure is still an answer', async () => {
  const home = newHome({ a: 'running' });
  let thrown;
  const logged = [];
  const { no } = await holder(home, { composeDigest: () => { throw thrown; }, log: (line) => logged.push(line) });
  for (const [code, expected] of [['E_LOCK_TIMEOUT', 'LOCK_TIMEOUT'], ['E_CORRUPT', 'CORRUPT_STATE'], ['E_CONFIG_JSON', 'CORRUPT_STATE'], ['E_CONFIG_INVALID', 'CORRUPT_STATE'], ['E_TRANSITION', 'BAD_STATE']]) {
    thrown = new SomaError(code, 'why');
    assert.equal(await no(expected, 'soma_digest'), 'why');
  }
  assert.deepEqual(logged, []);
  thrown = new TypeError('boom');
  assert.match(await no('INTERNAL', 'soma_digest'), /boom/);
  assert.match(logged[0], /soma_digest: TypeError: boom\n +at /, 'the stack goes to stderr, for whoever has to find the bug');
  writeFileSync(paths(home).config, '{');
  assert.match(await no('CORRUPT_STATE', 'soma_status'), /codex-soma\.json/);
  writeFileSync(paths(home).fleet, '{');
  assert.match(await no('CORRUPT_STATE', 'soma_send', { lead: 'a', message: 'x' }), /fleet\.json/);
});

test('the controls work for the CLI too, without a lease and under the operator\'s name', async () => {
  const home = newHome({ a: 'queued' });
  const controls = createControls({ home, by: 'operator', deps: fakeDeps() });
  assert.equal((await controls.kill({ lead: 'a', reason: 'x' })).status, 'killed');
  assert.equal(readStream(home, 'fleet')[0].payload.by, 'operator');
  await assert.rejects(controls.kill({ lead: 'a', reason: 'x' }), (e) => e instanceof SomaError && e.code === 'E_BAD_STATE');
});

// ------------------------------------------------------------------------------------------------------------- process

/** Start the real program. It ends with the test, also when an assertion fails while it still runs. */
function startBus(t, env) {
  const proc = spawn(process.execPath, [BUS], { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: 'pipe' });
  t.after(() => proc.kill('SIGKILL'));
  proc.out = '';
  proc.err = '';
  proc.stdout.on('data', (d) => { proc.out += d; });
  proc.stderr.on('data', (d) => { proc.err += d; });
  proc.replies = () => proc.out.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  proc.say = (message) => proc.stdin.write(`${JSON.stringify(message)}\n`);
  return proc;
}

test('the program speaks MCP on stdio, and ends when Codex does', async (t) => {
  const home = newHome({ a: 'running' });
  const { id } = post(home, 'a', { kind: 'message', text: 'hello' });
  const proc = startBus(t, { CODEX_SOMA_HOME: home, CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'a', CODEX_SOMA_TURN: 'turn-5' });
  proc.say({ jsonrpc: '2.0', id: 1, method: 'server/discover' });
  proc.say({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  proc.say({ jsonrpc: '2.0', method: 'notifications/initialized' });
  proc.say({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'soma_checkpoint', arguments: { note: 'alive' } } });
  await waitFor(() => proc.replies().length === 3, { what: () => proc.out + proc.err });
  assert.deepEqual(proc.replies().map((r) => [r.jsonrpc, r.id]), [['2.0', 1], ['2.0', 2], ['2.0', 3]]);
  assert.equal(readStream(home, 'a')[0].payload.note, 'alive');
  assert.equal(readJson(paths(home).lead('a').delivered)[id].turn, 'turn-5');
  proc.stdin.end();
  const [exit] = await once(proc, 'exit');
  assert.deepEqual([exit, proc.err], [0, '']);
});

test('it ends on SIGTERM, also in the middle of a wait, but not on the Ctrl-C that is meant for Codex', async (t) => {
  const home = newHome({ a: 'running' });
  const proc = startBus(t, { CODEX_SOMA_HOME: home, CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'a' });
  proc.say({ id: 1, method: 'tools/call', params: { name: 'soma_ask', arguments: { question: 'Which?' } } });
  await waitFor(() => readStream(home, 'a').length === 1);
  proc.kill('SIGINT');
  proc.say({ id: 2, method: 'ping' });
  await waitFor(() => proc.replies().some((r) => r.id === 2));
  proc.kill('SIGTERM');
  assert.deepEqual(await once(proc, 'exit'), [0, null]);
});

test('it refuses to start without a usable home or lead, so that Codex fails before it spends anything', async (t) => {
  for (const env of [{ CODEX_SOMA_HOME: 'relative' }, { CODEX_SOMA_HOME: newHome(), CODEX_SOMA_ROLE: 'lead' }, { CODEX_SOMA_HOME: newHome(), CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: '../x' }]) {
    const proc = startBus(t, env);
    const [exit] = await once(proc, 'exit');
    assert.equal(exit, 1, JSON.stringify(env));
    assert.match(proc.err, /codex-soma-bus: /);
    assert.equal(proc.out, '');
  }
});

test('a state folder that cannot be written is an answer to the lead, not the end of the bus', { skip: process.getuid?.() === 0 && 'root can write anywhere' }, async () => {
  const home = newHome({ a: 'running' });
  chmodSync(paths(home).eventsDir, 0o500);
  const bus = leadBus(home);
  await refused('INTERNAL', bus, 'soma_checkpoint', { note: 'x' });
  chmodSync(paths(home).eventsDir, 0o700);
  assert.equal((await call(bus, 'soma_checkpoint', { note: 'x' })).ok, true);
});
