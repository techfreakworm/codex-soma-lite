import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, ensureTree, paths } from '../../lib/paths.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import {
  STATUSES, enqueue, getRow, holdsSlot, nextQueued, readFleet, slotsUsed, transition, tryAcquireSlot, updateFleet, validateTask, waitsFor,
} from '../../lib/fleet.mjs';

const newHome = () => ensureTree(mkdtempSync(join(world.tmp, 'fleet-'))).home;
const code = (expected) => (e) => e instanceof SomaError && e.code === expected;
const config = { ...structuredClone(DEFAULTS), repos: { app: { path: '/abs/app', base_branch: 'develop', setup: '' } } };
const T = 1_800_000_000_000;
const task = (id, extra = {}) => ({ id, title: `Task ${id}`, repo: 'app', brief: 'Do it.', ...extra });
const newRow = (id = 'task-1', extra = {}) => validateTask(task(id, extra), config).row;
/** A row brought to `status` by the shortest legal way. */
function rowIn(status) {
  const row = newRow();
  const ways = {
    queued: [], running: ['running'], waiting: ['running', 'waiting'], parked: ['running', 'parked'], completing: ['running', 'completing'],
    done: ['running', 'completing', 'done'], failed: ['running', 'failed'], killed: ['killed'],
  };
  for (const to of ways[status]) transition(row, to, { now: T });
  return row;
}

// ---------------------------------------------------------------------------------------------------------------- tasks

test('a valid task becomes a queued row with every field of the contract', () => {
  const { ok, row } = validateTask(task('task-1', { verify_hint: 'npm test', source: { ref: 'BACKLOG.md:3' }, budget_class: 'research' }), config);
  assert.equal(ok, true);
  assert.deepEqual(row, {
    id: 'task-1', title: 'Task task-1', repo: 'app', brief: 'Do it.', verify_hint: 'npm test', base_branch: 'develop',
    source: { ref: 'BACKLOG.md:3' }, budget_class: 'research', caps: null,
    status: 'queued', reason: null, resume: false, parked_until: null, harness: null, verify_command: null, thread_id: null,
    worktree: null, branch: null, base_sha: null, setup_done: false, attempts: 0, not_before: null, nudges: 0, launched_at: null,
    question: null, gate_rounds: 0, gate_result: null, base_over: false, created: null, updated: null, started_at: null, finished_at: null,
  });
  assert.equal(newRow('task-2', { base_branch: 'release/2' }).base_branch, 'release/2');
  assert.equal(newRow('task-3', { verify_hint: '   ' }).verify_hint, null);
});

test('a bad task is refused with a reason a caller can act on', () => {
  const reason = (input) => validateTask(input, config).reason;
  for (const id of ['TASK-1', '../x', '', undefined, 'orch', 'fleet', 'watchdog', 'a'.repeat(65)]) assert.equal(reason(task(id)), 'invalid-id', String(id));
  assert.equal(reason(task('a', { repo: 'other' })), 'unknown-repo');
  assert.equal(reason(task('a', { repo: 'constructor' })), 'unknown-repo');
  assert.equal(reason(task('a', { brief: 'x'.repeat(16385) })), 'brief-too-long');
  assert.equal(reason(task('a', { brief: 'ü'.repeat(9000) })), 'brief-too-long', 'measured in bytes: it travels on a command line');
  assert.equal(reason(task('a', { budget_class: 'huge' })), 'bad-budget-class');
  assert.equal(reason(task('a', { title: ' ' })), 'missing-title');
  assert.equal(reason(task('a', { brief: undefined })), 'missing-brief');
  assert.equal(reason(task('a', { verify_hint: 'a\nb' })), 'bad-verify-hint', 'one line: it is quoted in the instructions');
  assert.equal(reason(task('a', { base_branch: '--force' })), 'bad-base-branch');
  assert.equal(reason(task('a', { source: { x: 'y'.repeat(3000) } })), 'source-too-long');
  assert.equal(reason(null), 'invalid-id');
});

test('a field nobody reads is a refusal, because dropping it would lose what the caller meant', () => {
  assert.equal(validateTask(task('a', { verify: 'npm test' }), config).reason, 'unknown-field verify');
  assert.equal(validateTask(task('a', { depends_on: 'b' }), config).reason, 'unknown-field depends_on');
  assert.equal(validateTask(task('a', { source: null, budget_class: null, base_branch: null, verify_hint: null }), config).ok, true, 'null means not given');
});

test('enqueue adds the good tasks, and names every one it skipped', () => {
  const fleet = readFleet(newHome());
  const { added, skipped } = enqueue(fleet, [task('a'), task('a'), task('B'), task('c', { repo: 'x' }), task('d')], config, T);
  assert.deepEqual(added, ['a', 'd']);
  assert.deepEqual(skipped, [{ id: 'a', reason: 'duplicate' }, { id: 'B', reason: 'invalid-id' }, { id: 'c', reason: 'unknown-repo' }]);
  assert.deepEqual(fleet.tasks.map((r) => [r.id, r.status, r.created, r.updated]), [['a', 'queued', T, T], ['d', 'queued', T, T]]);
  assert.deepEqual(enqueue(fleet, [task('a')], config, T).skipped, [{ id: 'a', reason: 'duplicate' }], 'an id is never reused, whatever became of it');
});

// ------------------------------------------------------------------------------------------------------------ the file

test('a fleet that does not exist yet is empty, and a damaged one is an error', () => {
  const home = newHome();
  assert.deepEqual(readFleet(home), { version: 1, tasks: [] });
  assert.equal(existsSync(paths(home).fleet), false, 'reading creates nothing');
  for (const text of ['{', '[]', '{"tasks":{}}', '{"version":2,"tasks":[]}']) {
    writeFileSync(paths(home).fleet, text);
    assert.throws(() => readFleet(home), code('E_CORRUPT'), text);
    assert.throws(() => updateFleet(home, () => {}), code('E_CORRUPT'), text);
  }
});

test('updateFleet stores what fn did and returns what it returned', () => {
  const home = newHome();
  const { fleet, result } = updateFleet(home, (f) => enqueue(f, [task('a')], config, T).added);
  assert.deepEqual(result, ['a']);
  assert.equal(fleet.tasks.length, 1);
  assert.equal(getRow(readFleet(home), 'a').title, 'Task a');
  assert.equal(getRow(readFleet(home), 'b'), null);
});

test('nothing is written when nothing changed, or when fn throws', () => {
  const home = newHome();
  updateFleet(home, (f) => enqueue(f, [task('a')], config, T));
  const before = statSync(paths(home).fleet);
  updateFleet(home, (f) => f.tasks.length);
  assert.throws(() => updateFleet(home, (f) => { f.tasks.length = 0; throw new RangeError('mine'); }), RangeError);
  const after = statSync(paths(home).fleet);
  assert.equal(after.ino, before.ino, 'the file was replaced');
  assert.equal(readFleet(home).tasks.length, 1);
});

test('an async fn is refused: the lock would be gone before it had finished', () => {
  const home = newHome();
  assert.throws(() => updateFleet(home, async (f) => { f.tasks.push({}); }), code('E_BAD_ARGUMENT'));
  assert.equal(existsSync(paths(home).fleet), false);
});

test('processes that change the fleet at the same time do not overwrite each other', async () => {
  const home = newHome();
  const lib = (name) => JSON.stringify(new URL(`../../lib/${name}.mjs`, import.meta.url).href);
  const source = `import { updateFleet } from ${lib('fleet')}; const [, home, who] = process.argv;
    for (let i = 0; i < 25; i += 1) updateFleet(home, (f) => { f.tasks.push({ id: who + '-' + i }); });`;
  const procs = ['a', 'b', 'c', 'd'].map((who) => spawn(process.execPath, ['--input-type=module', '-e', source, home, who], { stdio: 'inherit' }));
  await Promise.all(procs.map((p) => once(p, 'exit')));
  assert.equal(new Set(readFleet(home).tasks.map((r) => r.id)).size, 100);
});

// --------------------------------------------------------------------------------------------------------- transitions

const EDGES = {
  queued: ['running', 'killed'],
  running: ['waiting', 'parked', 'completing', 'failed', 'killed'],
  waiting: ['running', 'parked', 'failed', 'killed'],
  parked: ['queued', 'killed'],
  completing: ['running', 'done', 'failed', 'killed'],
  failed: ['queued'],
  killed: ['queued'],
  done: [],
};

test('exactly the edges of the status table are allowed', () => {
  assert.deepEqual([...STATUSES].sort(), Object.keys(EDGES).sort());
  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const row = rowIn(from);
      const before = structuredClone(row);
      if (EDGES[from].includes(to)) {
        assert.equal(transition(row, to, { now: T + 1 }), row, `${from} → ${to}`);
        assert.equal(row.status, to);
        assert.equal(row.updated, T + 1);
      } else {
        assert.throws(() => transition(row, to, { now: T + 1 }), (e) => code('E_TRANSITION')(e) && e.message.includes(from) && e.message.includes(to), `${from} → ${to}`);
        assert.deepEqual(row, before, `${from} → ${to} must leave the row alone`);
      }
    }
  }
  assert.throws(() => transition(newRow(), 'sleeping', { now: T }), code('E_TRANSITION'));
  assert.throws(() => transition(newRow(), 'running', {}), code('E_DEPS'), 'a transition needs its time');
});

test('a transition records the reason and applies the patch, which cannot change the status', () => {
  const row = rowIn('running');
  transition(row, 'parked', { reason: 'usage-limit', now: T + 5, patch: { parked_until: T + 9, thread_id: 'th' } });
  assert.equal(row.reason, 'usage-limit');
  assert.equal(row.parked_until, T + 9);
  assert.equal(row.thread_id, 'th');
  transition(row, 'queued', { now: T + 10 });
  assert.equal(row.reason, null, 'the reason belongs to the status it came with');
  assert.throws(() => transition(rowIn('running'), 'failed', { now: T, patch: { status: 'done' } }), code('E_BAD_ARGUMENT'));
  assert.throws(() => transition(rowIn('running'), 'failed', { now: T, patch: { verfy: 1 } }), (e) => code('E_BAD_ARGUMENT')(e) && /verfy/.test(e.message));
});

test('a lead that finished, failed or was killed has no open question left', () => {
  for (const [from, to] of [['running', 'completing'], ['running', 'failed'], ['waiting', 'killed']]) {
    const row = Object.assign(rowIn(from), { question: { id: 'q1', text: 'Which?', asked_at: T } });
    assert.equal(transition(row, to, { now: T }).question, null, to);
  }
  const waiting = Object.assign(rowIn('running'), { question: { id: 'q1', text: 'Which?', asked_at: T } });
  assert.equal(transition(waiting, 'waiting', { now: T }).question.id, 'q1');
});

test('start and finish times: the first start stays, a finish ends with a resume', () => {
  const row = newRow();
  transition(row, 'running', { now: T + 1 });
  transition(row, 'failed', { now: T + 2 });
  assert.deepEqual([row.started_at, row.finished_at], [T + 1, T + 2]);
  transition(row, 'queued', { now: T + 3 });
  assert.deepEqual([row.started_at, row.finished_at], [T + 1, null]);
  transition(row, 'running', { now: T + 4 });
  assert.equal(row.started_at, T + 1);
});

test('going back to the queue marks a resume and clears what stopped the lead', () => {
  const used = { attempts: 3, nudges: 2, not_before: T + 99, gate_rounds: 2, gate_result: { round: 2, pass: false } };
  const failed = Object.assign(rowIn('failed'), used);
  transition(failed, 'queued', { now: T });
  assert.deepEqual([failed.resume, failed.attempts, failed.nudges, failed.not_before, failed.gate_rounds, failed.gate_result], [true, 0, 0, null, 0, null], 'otherwise the next death or gate failure would end it at once');

  const parked = Object.assign(rowIn('parked'), used, { parked_until: T + 5 });
  transition(parked, 'queued', { now: T });
  assert.deepEqual([parked.resume, parked.attempts, parked.nudges, parked.parked_until, parked.gate_rounds], [true, 3, 0, null, 2], 'parking is not a fresh start');

  transition(parked, 'running', { now: T });
  assert.equal(parked.resume, false);
  assert.equal(newRow().resume, false);
});

// --------------------------------------------------------------------------------------------------------------- slots

test('running, waiting and completing hold a slot', () => {
  assert.deepEqual([...STATUSES].filter((s) => holdsSlot(rowIn(s))).sort(), ['completing', 'running', 'waiting']);
  assert.equal(slotsUsed({ tasks: [...STATUSES].map(rowIn) }), 3);
});

test('tryAcquireSlot starts a queued row only while there is room', () => {
  const fleet = { version: 1, tasks: [] };
  enqueue(fleet, [task('a'), task('b'), task('c')], config, T);
  const two = { ...config, max_leads: 2 };
  assert.equal(tryAcquireSlot(fleet, 'a', two, { now: T + 1, patch: { launched_at: T + 1 } }), true);
  assert.deepEqual([getRow(fleet, 'a').status, getRow(fleet, 'a').launched_at], ['running', T + 1]);
  assert.equal(tryAcquireSlot(fleet, 'b', two, { now: T + 1 }), true);
  assert.equal(tryAcquireSlot(fleet, 'c', two, { now: T + 1 }), false);
  assert.equal(getRow(fleet, 'c').status, 'queued');
  assert.equal(tryAcquireSlot(fleet, 'a', two, { now: T + 2 }), true, 'it already has one');
  transition(getRow(fleet, 'b'), 'failed', { now: T + 3 });
  assert.equal(tryAcquireSlot(fleet, 'c', two, { now: T + 3 }), true);
  assert.throws(() => tryAcquireSlot(fleet, 'zz', two, { now: T }), code('E_UNKNOWN_LEAD'));
  assert.throws(() => tryAcquireSlot(fleet, 'b', two, { now: T }), code('E_TRANSITION'), 'a failed row has to be resumed first');
});

test('the queue serves resumed rows first, then the oldest', () => {
  const fleet = { version: 1, tasks: [] };
  assert.equal(nextQueued(fleet), null);
  enqueue(fleet, [task('new')], config, T + 50);
  enqueue(fleet, [task('old')], config, T);
  assert.equal(nextQueued(fleet).id, 'old');
  const back = Object.assign(rowIn('failed'), { id: 'back', created: T + 90 });
  transition(back, 'queued', { now: T + 100 });
  fleet.tasks.push(back);
  assert.equal(nextQueued(fleet).id, 'back');
});

test('a task on the branch of another one waits until that one is done, and says when somebody has to help', () => {
  const fleet = { version: 1, tasks: [] };
  enqueue(fleet, [task('late', { base_branch: 'soma/early' }), task('early'), task('later', { base_branch: 'soma/late' })], config, T);
  const [late, early, later] = fleet.tasks;
  const waits = (row) => waitsFor(fleet, row);
  assert.deepEqual(waits(late), { id: 'early', status: 'queued', stuck: false });
  assert.equal(nextQueued(fleet).id, 'early');
  for (const status of ['running', 'waiting', 'parked', 'completing']) {
    early.status = status;
    assert.deepEqual([waits(late), nextQueued(fleet)], [{ id: 'early', status, stuck: false }, null], status);
  }
  for (const status of ['failed', 'killed']) {
    early.status = status;
    assert.deepEqual([waits(late).stuck, waits(later)], [true, { id: 'late', status: 'queued', stuck: true }], 'and so on down the line');
  }
  early.status = 'done';
  assert.deepEqual([waits(late), nextQueued(fleet).id], [null, 'late']);
  Object.assign(late, { status: 'killed' });
  Object.assign(later, { worktree: '/w' });
  assert.equal(waits(later), null, 'one that has begun has all it needs');
});

test('whoever queues a task on the branch of one that has failed already knows what it builds on', () => {
  const fleet = { version: 1, tasks: [] };
  enqueue(fleet, [task('first'), task('before', { base_branch: 'soma/first' })], config, T);
  const [first, before] = fleet.tasks;
  Object.assign(first, { status: 'failed', finished_at: T + 10 });
  enqueue(fleet, [task('after', { base_branch: 'soma/first' })], config, T + 20);
  const after = fleet.tasks.at(-1);
  assert.deepEqual([waitsFor(fleet, before).stuck, waitsFor(fleet, after), nextQueued(fleet).id], [true, null, 'after']);
  for (const [status, finished_at] of [['running', null], ['failed', T + 90]]) { // it is resumed, and fails again
    Object.assign(first, { status, finished_at });
    assert.equal(waitsFor(fleet, after), null, `${status}: what counts is how it was when this one was queued`);
  }
  enqueue(fleet, [task('killed'), task('at-once', { base_branch: 'soma/killed' })], config, T + 95);
  Object.assign(getRow(fleet, 'killed'), { status: 'killed', finished_at: T + 90 });
  assert.equal(waitsFor(fleet, getRow(fleet, 'at-once')).stuck, true, 'whatever the clock says');
});

test('a damaged list of tasks says what still works and how to repair it', () => {
  const home = mkdtempSync(join(world.tmp, 'damaged-'));
  const { fleet: file } = paths(home);
  mkdirSync(dirname(file), { recursive: true });
  for (const text of ['{ "version": 1, "tasks": [ { "id": "a", ', '{"version": 7, "tasks": []}', '[]']) {
    writeFileSync(file, text);
    assert.throws(() => readFleet(home), (e) => {
      assert.equal(e.code, 'E_CORRUPT');
      for (const part of [file, 'damaged', 'was not changed', 'codex-soma down --all', 'move it away', 'branches']) assert.ok(e.message.includes(part), `${part}: ${e.message}`);
      return true;
    });
  }
});

test('only a branch of this fleet, in the same repository, is waited for', () => {
  const two = { ...config, repos: { ...config.repos, lib: { path: '/abs/lib', base_branch: 'main', setup: '' } } };
  const fleet = { version: 1, tasks: [] };
  enqueue(fleet, [task('a'), task('b', { base_branch: 'soma/elsewhere' }), task('c', { repo: 'lib', base_branch: 'soma/a' }), task('d', { base_branch: 'soma/d' }), task('e', { base_branch: 'soma/f' }), task('f', { base_branch: 'soma/e' })], two, T);
  const [, b, c, d, e] = fleet.tasks;
  assert.deepEqual([waitsFor(fleet, b), waitsFor(fleet, c)], [null, null]);
  assert.deepEqual([waitsFor(fleet, d).stuck, waitsFor(fleet, e).stuck], [true, true], 'two that wait for each other wait for ever');
});
