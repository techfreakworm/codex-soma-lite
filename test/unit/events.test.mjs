import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, ensureTree, paths } from '../../lib/paths.mjs';
import { readJson, realDeps } from '../../lib/fsutil.mjs';
import {
  EVENT_TYPES, allEvents, appendEvent, clampPayload, commitCursors, isUrgent, nextId, openQuestion, readStream, unread, wantsToast,
} from '../../lib/events.mjs';

const newHome = () => ensureTree(mkdtempSync(join(world.tmp, 'events-'))).home;
const code = (expected) => (e) => e instanceof SomaError && e.code === expected;
const at = (ms, pid = 4242) => ({ ...realDeps, now: () => ms, pid });
const T = 1_800_000_000_000;
const note = (n) => ({ type: 'MILESTONE', payload: { note: String(n) } });
const tell = (n) => ({ type: 'TELL', payload: { text: String(n) } });

// --------------------------------------------------------------------------------------------------------------- table

test('the table knows who may write each type, what it needs, and whom it reaches', () => {
  for (const [type, spec] of Object.entries(EVENT_TYPES)) {
    assert.ok(Array.isArray(spec.by) && spec.by.length > 0, `${type}.by`);
    assert.ok(Array.isArray(spec.required), `${type}.required`);
    for (const key of ['urgent', 'toast']) assert.ok(['boolean', 'function'].includes(typeof spec[key]), `${type}.${key}`);
  }
  assert.deepEqual(Object.keys(EVENT_TYPES).filter((type) => EVENT_TYPES[type].by.includes('lead')), ['STARTED', 'HARNESS', 'MILESTONE', 'NEEDS_INPUT', 'COMPLETED', 'ERROR']);
  assert.ok(Object.isFrozen(EVENT_TYPES) && Object.isFrozen(EVENT_TYPES.STARTED));
});

test('urgent events wake the orchestrator; the class of some depends on the payload', () => {
  const urgent = (type, payload = {}) => isUrgent({ type, payload });
  for (const type of ['HARNESS', 'NEEDS_INPUT', 'ERROR', 'TELL', 'SETUP_FAILED', 'STALLED', 'GAVE_UP', 'LEAD_FAILED', 'FLEET_DRAINED']) assert.equal(urgent(type), true, type);
  for (const type of ['STARTED', 'MILESTONE', 'COMPLETED', 'SPAWNED', 'VERIFY', 'WRITEBACK_OK', 'PARKED', 'LIMITED', 'LEAD_DEAD', 'REVIVED', 'KILLED', 'RESUMED', 'DEMOTED', 'METER_BLIND', 'WATCHDOG_ERROR']) assert.equal(urgent(type), false, type);
  assert.equal(urgent('BUDGET', { pct: 80 }), false);
  assert.equal(urgent('BUDGET', { pct: 100 }), true);
  assert.equal(urgent('GATE_FAILED', { round: 1, final: false }), false);
  assert.equal(urgent('GATE_FAILED', { round: 2, final: true }), true);
  assert.equal(urgent('METER_BLIND', { stopped: true }), true);
  assert.equal(urgent('SOMETHING_OLD'), false, 'an old log must stay readable');
});

test('toasts follow urgency, except where the plan says otherwise', () => {
  const toast = (type, payload = {}) => wantsToast({ type, payload });
  for (const type of ['HARNESS', 'TELL', 'STARTED', 'COMPLETED', 'VERIFY']) assert.equal(toast(type), false, type);
  for (const type of ['NEEDS_INPUT', 'ERROR', 'GAVE_UP', 'WRITEBACK_OK', 'LIMITED', 'WATCHDOG_ERROR', 'FLEET_DRAINED']) assert.equal(toast(type), true, type);
  assert.equal(toast('BUDGET', { pct: 80 }), false);
  assert.equal(toast('BUDGET', { pct: 100 }), true);
  assert.equal(toast('GATE_FAILED', { final: true }), true);
  assert.equal(toast('SOMETHING_OLD'), false);
});

// ------------------------------------------------------------------------------------------------------------------ ids

test('ids sort as text in the order they were made, whatever the clock does', () => {
  assert.equal(nextId(null, { now: () => T, pid: 35 }), `${T}-0000-z`);
  assert.equal(nextId(`${T}-0000-z`, { now: () => T, pid: 1 }), `${T}-0001-1`);
  assert.equal(nextId(`${T}-0009-z`, { now: () => T - 60_000, pid: 1 }), `${T}-0010-1`, 'a clock that went back');
  assert.equal(nextId(`${T}-9999-z`, { now: () => T, pid: 1 }), `${T + 1}-0000-1`, 'a full millisecond');
  assert.equal(nextId('garbage', { now: () => T, pid: 1 }), `${T}-0000-1`);
});

// ------------------------------------------------------------------------------------------------------- append and read

test('an event comes back as it was stored, and ts is the time in its id', () => {
  const home = newHome();
  const event = appendEvent(home, 'task-1', { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: 'Which?\nOne' } }, at(T));
  assert.deepEqual(event, { id: `${T}-0000-39u`, ts: T, type: 'NEEDS_INPUT', lead: 'task-1', payload: { question_id: 'q1', question: 'Which?\nOne' } });
  assert.deepEqual(readStream(home, 'task-1'), [event]);
  assert.deepEqual(readStream(home, 'task-1', { sinceId: event.id }), []);
  assert.deepEqual(readStream(home, 'task-2'), [], 'a stream nobody wrote to is empty');
  const fleet = appendEvent(home, 'fleet', { type: 'KILLED', lead: 'task-1', payload: { by: 'operator' } }, at(T));
  assert.equal(fleet.lead, 'task-1');
  assert.equal(appendEvent(home, 'fleet', tell('x'), at(T)).lead, null);
});

test('a type that is not in the table, or in the wrong stream, is refused', () => {
  const home = newHome();
  assert.throws(() => appendEvent(home, 'fleet', { type: 'KILED', payload: {} }), code('E_EVENT_TYPE'));
  assert.throws(() => appendEvent(home, 'fleet', { type: 'constructor', payload: {} }), code('E_EVENT_TYPE'));
  assert.throws(() => appendEvent(home, 'task-1', { type: 'KILLED', payload: { by: 'x' } }), code('E_EVENT_TYPE'), 'only its own bus writes a lead\'s stream');
  assert.throws(() => appendEvent(home, 'fleet', { type: 'COMPLETED', payload: { summary: 'x' } }), code('E_EVENT_TYPE'));
  assert.throws(() => appendEvent(home, '../x', note(1)), code('E_BAD_ID'));
  assert.deepEqual(readStream(home, 'fleet'), []);
});

test('a payload without a required field is refused by name; false and 0 count as present', () => {
  const home = newHome();
  assert.throws(() => appendEvent(home, 'task-1', { type: 'COMPLETED', payload: { paths: [] } }), (e) => code('E_EVENT_PAYLOAD')(e) && /summary/.test(e.message));
  assert.throws(() => appendEvent(home, 'task-1', { type: 'NEEDS_INPUT', payload: { question_id: 'q', question: '  ' } }), code('E_EVENT_PAYLOAD'));
  assert.throws(() => appendEvent(home, 'task-1', { type: 'COMPLETED', payload: 'done' }), code('E_EVENT_PAYLOAD'));
  appendEvent(home, 'fleet', { type: 'GATE_FAILED', lead: 'task-1', payload: { round: 0, final: false, reasons: ['x'] } });
});

test('damaged lines are skipped, and the next id still sorts after everything readable', () => {
  const home = newHome();
  const first = appendEvent(home, 'task-1', note(1), at(T + 5));
  appendFileSync(paths(home).stream('task-1'), 'garbage\n{"no":"id"}\n{"id":"17');
  const second = appendEvent(home, 'task-1', note(2), at(T));
  assert.ok(second.id > first.id, `${second.id} must sort after ${first.id}`);
  assert.deepEqual(readStream(home, 'task-1').map((e) => e.payload.note), ['1', '2']);
});

test('processes that write one stream at the same time never share an id or lose a line', async () => {
  const home = newHome();
  const events = new URL('../../lib/events.mjs', import.meta.url).href;
  const source = `import { appendEvent } from ${JSON.stringify(events)}; for (let i = 0; i < 40; i += 1) appendEvent(process.argv[1], 'fleet', { type: 'TELL', payload: { text: process.pid + ':' + i } });`;
  const procs = Array.from({ length: 5 }, () => spawn(process.execPath, ['--input-type=module', '-e', source, home], { stdio: 'inherit' }));
  await Promise.all(procs.map((p) => once(p, 'exit')));
  const seen = readStream(home, 'fleet');
  assert.equal(seen.length, 200);
  const ids = seen.map((e) => e.id);
  assert.equal(new Set(ids).size, 200);
  assert.deepEqual(ids, [...ids].sort());
});

// -------------------------------------------------------------------------------------------------------------- cursors

test('unread merges all streams by time, stops at the limit, and says how many are left', () => {
  const home = newHome();
  appendEvent(home, 'task-1', note('a'), at(T + 1));
  appendEvent(home, 'fleet', tell('b'), at(T + 2));
  appendEvent(home, 'task-1', note('c'), at(T + 3));
  const first = unread(home, 'orch', { limit: 2 });
  assert.deepEqual(first.events.map((e) => e.payload.note ?? e.payload.text), ['a', 'b']);
  assert.equal(first.remaining, 1);
  assert.deepEqual(unread(home, 'orch', { limit: 2 }).events.length, 2, 'reading alone moves nothing');
  commitCursors(home, 'orch', first.cursors);
  const second = unread(home, 'orch', { limit: 2 });
  assert.deepEqual(second.events.map((e) => e.payload.note), ['c']);
  assert.equal(second.remaining, 0);
});

test('allEvents gives the whole log in one order, and needs no cursor', () => {
  const home = newHome();
  assert.deepEqual(allEvents(home), []);
  appendEvent(home, 'task-1', note('a'), at(T + 1));
  appendEvent(home, 'fleet', tell('b'), at(T + 2));
  appendEvent(home, 'task-2', note('c'), at(T));
  assert.deepEqual(allEvents(home).map((e) => e.payload.note ?? e.payload.text), ['c', 'a', 'b']);
  assert.ok(allEvents(home).every(({ stream, id }) => stream && id), 'an id is only unique within its stream, so both are there');
  assert.equal(unread(home, 'orch').events.length, 3);
});

test('an event that arrives late in a quiet stream is still delivered', () => {
  // With one cursor for all streams, reading b (T+9) would skip a (T+5) for good.
  const home = newHome();
  appendEvent(home, 'fleet', tell('b'), at(T + 9));
  commitCursors(home, 'orch', unread(home, 'orch').cursors);
  appendEvent(home, 'task-1', note('a'), at(T + 5));
  assert.deepEqual(unread(home, 'orch').events.map((e) => e.payload.note), ['a']);
});

test('each reader has its own cursors, and a cursor never moves back', () => {
  const home = newHome();
  const a = appendEvent(home, 'task-1', note('a'), at(T));
  const b = appendEvent(home, 'task-1', note('b'), at(T + 1));
  commitCursors(home, 'orch', { 'task-1': b.id });
  assert.equal(unread(home, 'orch-wake').events.length, 2);
  commitCursors(home, 'orch', { 'task-1': a.id });
  assert.equal(unread(home, 'orch').events.length, 0);
  assert.deepEqual(readJson(paths(home).cursors), { orch: { 'task-1': b.id } });
});

test('damaged cursors are reported, not treated as "nothing read yet"', () => {
  const home = newHome();
  writeFileSync(paths(home).cursors, '{');
  assert.throws(() => unread(home, 'orch'), code('E_CORRUPT'));
  assert.throws(() => commitCursors(home, 'orch', { fleet: `${T}-0000-1` }), code('E_CORRUPT'));
});

// --------------------------------------------------------------------------------------------------------------- clamps

test('clampPayload bounds every string and list, and says whether it cut anything', () => {
  const small = { summary: 'ok', paths: ['a'] };
  assert.deepEqual(clampPayload('COMPLETED', small), { payload: small, clamped: false });
  const { payload, clamped } = clampPayload('NEEDS_INPUT', { question: 'q'.repeat(5000), recommendation: 'r'.repeat(5000), options: Array.from({ length: 50 }, () => 'o'.repeat(900)) });
  assert.equal(clamped, true);
  assert.equal(payload.question.length, 1000);
  assert.equal(payload.recommendation.length, 2000);
  assert.ok(payload.options.length <= 20);
  assert.ok(payload.options.every((o) => o.length <= 512));
  assert.equal(clampPayload('NEEDS_INPUT', { question: 'q', options: ['o'.repeat(900)] }).payload.options[0].length, 512);
});

test('output keeps its end, because that is where the result is', () => {
  const { payload } = clampPayload('COMPLETED', { summary: 's', verify_output: `${'x'.repeat(9000)}\n12 pass 0 fail` });
  assert.equal(payload.verify_output.length, 2000);
  assert.ok(payload.verify_output.endsWith('12 pass 0 fail'));
});

test('no payload becomes a line over 8 KiB, whatever its shape', () => {
  const deep = {}; let level = deep;
  for (let i = 0; i < 200; i += 1) { level.next = {}; level = level.next; }
  const wide = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, 'v'.repeat(300)]));
  const loop = { summary: 'x' }; loop.self = loop;
  for (const [name, input] of Object.entries({
    deep, wide, loop,
    many: { summary: 's'.repeat(3000), tried: 't'.repeat(3000), message: 'm'.repeat(3000), note: 'n'.repeat(3000), extra: 'e'.repeat(3000) },
    escapes: { summary: '\u0001'.repeat(3000), message: '"'.repeat(3000) },
    emoji: { summary: '😀'.repeat(3000), message: '😀'.repeat(3000) },
    longKey: { ['k'.repeat(9000)]: 1 },
  })) {
    const { payload, clamped } = clampPayload('ERROR', input);
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    assert.ok(bytes <= 8192, `${name}: ${bytes} bytes`);
    assert.equal(clamped, true, name);
    assert.ok(!/\\ud[89ab]/.test(JSON.stringify(payload)), `${name}: half a character was left behind`);
  }
});

test('clampPayload drops what JSON cannot carry and leaves its input alone', () => {
  const input = { note: 'x'.repeat(3000), fn: () => 1, un: undefined, nan: NaN, nil: null, yes: true, n: 5 };
  const { payload } = clampPayload('MILESTONE', input);
  assert.deepEqual(Object.keys(payload), ['note', 'nan', 'nil', 'yes', 'n']);
  assert.equal(payload.nan, null);
  assert.equal(input.note.length, 3000);
});

test('an event is clamped on its way into the log', () => {
  const home = newHome();
  const event = appendEvent(home, 'task-1', note('n'.repeat(5000)));
  assert.equal(event.payload.note.length, 2000);
  assert.ok(readFileSync(paths(home).stream('task-1')).length < 2500);
});

// ------------------------------------------------------------------------------------------------------- open question

test('the open question is the last one asked, until the lead finishes', () => {
  const ask = (n) => ({ ts: n, type: 'NEEDS_INPUT', payload: { question_id: `q${n}`, question: `Q${n}?`, options: ['a'], recommendation: 'a' } });
  assert.equal(openQuestion([]), null);
  assert.deepEqual(openQuestion([ask(1)]), { id: 'q1', text: 'Q1?', asked_at: 1, options: ['a'], recommendation: 'a' });
  assert.equal(openQuestion([ask(1), { type: 'MILESTONE' }, ask(2), { type: 'MILESTONE' }]).id, 'q2');
  assert.equal(openQuestion([ask(1), { type: 'COMPLETED' }]), null);
  assert.equal(openQuestion([ask(1), { type: 'ERROR' }]), null);
  assert.equal(openQuestion([{ type: 'COMPLETED' }, ask(3)]).id, 'q3');
});
