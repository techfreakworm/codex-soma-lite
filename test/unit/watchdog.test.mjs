import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorld } from '../helpers.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { appendEvent, readStream, unread } from '../../lib/events.mjs';
import { enqueue, getRow, readFleet, updateFleet } from '../../lib/fleet.mjs';
import { readJson, realDeps, writeJsonAtomic } from '../../lib/fsutil.mjs';
import { pending, post } from '../../lib/mailbox.mjs';
import { paths } from '../../lib/paths.mjs';
import { loop, tick } from '../../lib/watchdog.mjs';

const START = 1_800_000_000_000;
const MIN = 60_000;

/** A fleet on disk with a watchdog whose clock, processes, tmux and toasts are ours. */
function scene(t, ids, settings = {}) {
  const w = createWorld({ t, label: 'watchdog' });
  const p = paths(w.home);
  const s = { p, home: w.home, now: START, alive: new Map(), launched: [], gates: [], toasts: [], wakes: [], cleaned: [], back: [], told: [], env: {}, sessions: [], wakeResult: { delivered: true, why: 'typed' } };
  s.configure = (more) => writeJsonAtomic(p.config, { repos: { app: { path: w.dir } }, admission_stagger_s: 0, ...settings, ...more });
  s.configure({});
  s.enqueue = (...names) => updateFleet(w.home, (fleet) => enqueue(fleet, names.map((id) => ({ id, title: `T ${id}`, repo: 'app', brief: 'b' })), loadConfig(w.home).config, s.now));
  s.enqueue(...ids);
  s.row = (id) => getRow(readFleet(w.home), id);
  s.set = (id, status, patch = {}) => updateFleet(w.home, (fleet) => { Object.assign(getRow(fleet, id), { status, ...patch }); });
  s.events = (from = 0) => readStream(w.home, 'fleet').slice(from).map((e) => [e.type, e.lead, e.payload]);
  s.types = () => s.events().map(([type]) => type);
  s.file = (id, name, value) => writeJsonAtomic(p.lead(id)[name], value);
  /** A runner that is up: pid 100 and more. */
  s.runner = (id, pid, more = {}) => { s.alive.set(pid, 5000); s.file(id, 'runner', { pid, start: 5000, phase: 'turn', beat: s.now, ...more }); };
  s.deps = {
    ...realDeps, home: w.home, now: () => s.now, memory: {}, env: s.env,
    isAlive: (pid) => pid === process.pid || s.alive.has(pid), pidStart: (pid) => (pid === process.pid ? 1 : s.alive.get(pid) ?? null),
    tmux: { list: async () => s.sessions, capture: async (name) => `last words of ${name}` },
    kill: (pid, signal) => { s.told.push([pid, signal]); },
    launchRunner: async (id) => { s.launched.push(id); }, startGate: async (id, { onlyPutBack } = {}) => { (onlyPutBack ? s.back : s.gates).push(id); }, launchOrch: async () => { s.launched.push('orch'); },
    endAll: async (files) => { s.cleaned.push(path.basename(files.dir)); return { ended: [], left: [] }; },
    toast: async (toast) => { s.toasts.push(toast); return true; }, wake: async (call) => { s.wakes.push(call.text); return s.wakeResult; },
  };
  s.tick = async (after = 0) => { s.now += after; const result = await tick(s.deps); assert.deepEqual(result.errors, []); return result; };
  return s;
}

// ----------------------------------------------------------------------------------------------------------- admission

test('one task starts per tick, resumed ones first, never more than there are slots', async (t) => {
  const s = scene(t, ['a', 'b', 'c', 'd']);
  s.set('c', 'queued', { resume: true });
  await s.tick();
  assert.deepEqual(s.launched, ['c']);
  assert.deepEqual([s.row('c').status, s.row('c').launched_at], ['running', START]);
  s.runner('c', 101);
  await s.tick(1000);
  s.runner('a', 102);
  await s.tick(1000);
  assert.deepEqual(s.launched, ['c', 'a'], 'max_leads is 2');
  assert.deepEqual(s.events(), [['SPAWNED', 'c', { attempt: 0, resume: true }], ['SPAWNED', 'a', { attempt: 0, resume: false }]]);
});

test('a paused queue, a frozen account and the stagger each hold admission back', async (t) => {
  const s = scene(t, ['a', 'b'], { admission_stagger_s: 15 });
  writeJsonAtomic(s.p.queuePaused, {});
  await s.tick();
  assert.deepEqual(s.launched, []);
  fs.rmSync(s.p.queuePaused);
  await s.tick();
  s.runner('a', 101);
  await s.tick(14_000);
  assert.deepEqual(s.launched, ['a']);
  await s.tick(1000);
  assert.deepEqual(s.launched, ['a', 'b']);
});

test('the stagger counts from the start of a lead, not from the start of its tick', async (t) => {
  const s = scene(t, ['a', 'b'], { admission_stagger_s: 15 });
  s.deps.tmux.list = async () => { s.now += 500; return []; }; // a slow tmux
  await s.tick();
  s.runner('a', 101);
  s.deps.tmux.list = async () => [];
  await s.tick(14_500);
  assert.deepEqual(s.launched, ['a'], '14.5 s after it');
  await s.tick(500);
  assert.deepEqual(s.launched, ['a', 'b']);
});

test('a runner that is slow to start is not dead', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  s.sessions = [{ session: 'lead-a', dead: false }];
  await s.tick(20_000);
  assert.deepEqual([s.types(), s.row('a').attempts], [['SPAWNED'], 0], 'its pane is alive, so give it time');
  s.sessions = [{ session: 'lead-a', dead: true }];
  await s.tick(1000);
  assert.deepEqual([s.types().at(-1), s.row('a').attempts], ['LEAD_DEAD', 1]);
  s.runner('a', 101); // it had written its sign of life in the very last moment
  await s.tick(1000);
  assert.deepEqual([s.row('a').attempts, s.row('a').not_before], [0, null], 'so that was no death');
});

test('a runner that hangs before its first sign of life is given up on some time', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  s.sessions = [{ session: 'lead-a', dead: false }];
  await s.tick(5 * MIN);
  assert.equal(s.types().at(-1), 'LEAD_DEAD');
});

test('a leftover stop file does not end a lead that was resumed', async (t) => {
  const s = scene(t, ['a']);
  s.file('a', 'stop', {});
  await s.tick();
  assert.ok(!fs.existsSync(s.p.lead('a').stop));
});

// ------------------------------------------------------------------------------------------------------------- revival

test('a runner that could still say why it died is believed, and its death is not reported twice', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  s.file('a', 'runner', { pid: 101, start: 5000, phase: 'died', beat: s.now + 1000 });
  appendEvent(s.home, 'fleet', { type: 'LEAD_DEAD', lead: 'a', payload: { attempt: 1, error: 'a full disk' } }, s.deps);
  await s.tick(MIN);
  assert.deepEqual([s.types(), s.row('a').attempts], [['SPAWNED', 'LEAD_DEAD'], 1], 'it counts all the same');
  await s.tick(MIN);
  assert.equal(s.types().at(-1), 'REVIVED');
  await s.tick(MIN);
  assert.equal(s.types().at(-1), 'LEAD_DEAD', 'the next one said nothing');
});

test('somebody is told once that a variable has no value, because it was named after the fleet had been started', async (t) => {
  const s = scene(t, []);
  const settings = readJson(s.p.config);
  const name = (...names) => writeJsonAtomic(s.p.config, { ...settings, repos: { app: { ...settings.repos.app, env: names } } });
  const said = () => s.events().filter(([type]) => type === 'WATCHDOG_ERROR').map(([, , { error }]) => error);
  s.env.JAVA_HOME = '/opt/jdk';
  name('JAVA_HOME');
  await s.tick();
  assert.deepEqual(said(), []);
  name('JAVA_HOME', 'ANDROID_HOME');
  for (let i = 0; i < 3; i += 1) await s.tick(1000);
  assert.equal(said().length, 1);
  assert.match(said()[0], /ANDROID_HOME.*"env".*codex-soma down.*codex-soma up/);
  assert.doesNotMatch(said()[0], /JAVA_HOME/);
  assert.equal(s.toasts.length, 1);
  name('JAVA_HOME');
  await s.tick(1000);
  name('JAVA_HOME', 'ANDROID_HOME');
  await s.tick(1000);
  assert.equal(said().length, 2, 'and again when somebody has done something about it, and it is back');
});

test('a dead runner is revived after 1, 5 and 15 minutes, and then given up', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  await s.tick(14_000);
  assert.deepEqual(s.types(), ['SPAWNED'], 'a runner gets a moment to come up');
  for (const [i, minutes] of [1, 5, 15].entries()) {
    await s.tick(MIN);
    assert.equal(s.row('a').attempts, i + 1);
    await s.tick(minutes * MIN - 1000);
    assert.equal(s.launched.length, i + 1, `not before ${minutes} min`);
    await s.tick(1000);
    assert.equal(s.launched.length, i + 2);
  }
  await s.tick(MIN);
  assert.equal(s.row('a').status, 'failed');
  assert.deepEqual(s.types(), ['SPAWNED', 'LEAD_DEAD', 'REVIVED', 'LEAD_DEAD', 'REVIVED', 'LEAD_DEAD', 'REVIVED', 'LEAD_DEAD', 'GAVE_UP', 'FLEET_DRAINED']);
  assert.equal(s.events()[1][2].tail, 'last words of lead-a');
});

test('a lead that is given up leaves nothing running', async (t) => {
  const s = scene(t, ['a'], { revive: { max: 0, cooldown_s: [1] } });
  await s.tick();
  await s.tick(MIN);
  assert.deepEqual([s.row('a').status, s.types().includes('GAVE_UP'), s.cleaned], ['failed', true, ['a']]);
});

test('what the watchdog could not end is said, and the task is over all the same', async (t) => {
  const s = scene(t, ['a', 'b'], { revive: { max: 0, cooldown_s: [1] } });
  await s.tick();
  await s.tick(1000);
  s.file('b', 'stop', { reason: 'enough' });
  s.deps.endAll = async (files) => (files.dir.endsWith('a') ? { ended: [], left: [{ pid: 7, program: '/usr/bin/stuck', cwd: '/' }], unsure: null } : { ended: [], left: [], unsure: 'lsof took too long' });
  await s.tick(MIN);
  assert.deepEqual([s.row('a').status, s.row('b').status], ['failed', 'killed'], 'or it would keep its slot for ever');
  const said = s.events().filter(([type]) => type === 'WATCHDOG_ERROR').map(([, lead, { error }]) => [lead, error]);
  assert.deepEqual(said, [
    ['a', 'could not stop a: process 7 (/usr/bin/stuck) is still there'],
    ['b', 'could not look whether anything of b is still running: lsof took too long'],
  ]);
});

test('nobody is declared dead while tmux cannot be read, or while the process is there', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  s.sessions = null;
  await s.tick(MIN);
  assert.deepEqual(s.types(), ['SPAWNED']);
  s.sessions = [];
  s.runner('a', 101);
  await s.tick(MIN);
  assert.deepEqual(s.types(), ['SPAWNED']);
  s.alive.set(101, 999_999);
  await s.tick(MIN);
  assert.deepEqual(s.types(), ['SPAWNED', 'LEAD_DEAD'], 'the same pid, but another process');
});

test('a runner that nobody can look up is not declared dead: a second one would do more harm', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  s.runner('a', 101);
  const { pidStart } = s.deps;
  s.deps.pidStart = (pid) => { if (pid === 101) throw new Error('ps took too long'); return pidStart(pid); };
  await s.tick(MIN);
  assert.deepEqual([s.types(), s.launched, s.row('a').status], [['SPAWNED'], ['a'], 'running']);
});

test('a row that somebody moves on while the watchdog looks at it stays where it is', async (t) => {
  const s = scene(t, ['a', 'b']);
  await s.tick();
  // It is long dead. But while its last words are read, the operator kills it.
  s.deps.tmux.capture = async () => { s.set('a', 'killed', { reason: 'by hand' }); return ''; };
  await s.tick(MIN);
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.row('a').attempts, s.row('a').not_before], ['killed', 'by hand', 0, null]);
  // The same for one that is given up.
  s.configure({ revive: { max: 0, cooldown_s: [1] } });
  s.set('b', 'running', { launched_at: s.now });
  s.deps.tmux.capture = async () => { s.set('b', 'completing'); return ''; };
  s.deps.startGate = async () => {};
  await s.tick(MIN);
  assert.equal(s.row('b').status, 'completing');
});

test('a runner that was shut down, or died while waiting, comes back without using an attempt', async (t) => {
  const s = scene(t, ['a', 'b']);
  s.set('a', 'running', { launched_at: START - MIN });
  s.file('a', 'runner', { pid: 1, start: 1, phase: 'stopped', beat: START - 1000 });
  s.set('b', 'waiting', { launched_at: START - 60 * MIN });
  await s.tick();
  assert.deepEqual(s.launched, ['a', 'b']);
  assert.deepEqual([s.row('a').attempts, s.row('b').attempts], [0, 0]);
  await s.tick(MIN);
  assert.equal(s.row('a').attempts, 1, 'but one that never came up after that counts');
});

test('a stop that finds no runner is carried out by the watchdog', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'running', { launched_at: START - MIN });
  s.file('a', 'runner', { pid: 77, start: 1, phase: 'turn' });
  s.file('a', 'stop', {});
  await s.tick();
  assert.deepEqual([s.row('a').status, s.cleaned, s.launched], ['killed', ['a'], []]);
});

// ---------------------------------------------------------------------------------------------------------------- gate

const VERDICT = { state: 'done', round: 1, tries: 1, pass: true, reasons: [], verify_files: [], verify: { status: 'pass', source: 'task', command: 'npm test', exit_code: 0, secs: 3 }, facts: { head: 'abc', ahead: 2, signed: true, dirty: [], trailers: [], on_branch: true } };
const completing = (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'completing', { branch: 'soma/a', thread_id: 'x', launched_at: START });
  s.verdict = (more = {}) => s.file('a', 'gate', { ...VERDICT, launched_at: s.row('a').launched_at, ...more });
  return s;
};

test('a finished task is checked by a worker, and only then done', async (t) => {
  const s = completing(t);
  await s.tick();
  assert.deepEqual(s.gates, ['a']);
  await s.tick(1000);
  s.alive.set(300, 5000);
  s.verdict({ state: 'running', pid: 300, start: 5000 });
  await s.tick(10 * MIN);
  assert.deepEqual([s.gates.length, s.row('a').status], [1, 'completing'], 'a long verify is waited for, but does not hold up the tick');
  s.verdict();
  await s.tick();
  assert.equal(s.row('a').status, 'done');
  assert.equal(s.row('a').gate_result.facts.head, 'abc');
  assert.deepEqual(s.events().slice(0, 2), [
    ['VERIFY', 'a', { status: 'pass', source: 'task', exit_code: 0, secs: 3, round: 1 }],
    ['WRITEBACK_OK', 'a', { target: 'branch', ref: 'soma/a', head: 'abc', ahead: 2, signed: true, verify: 'pass', verify_source: 'task' }],
  ]);
});

test('a task whose commits could not be signed is done, and nobody can miss that they are not', async (t) => {
  const s = completing(t);
  s.verdict({ facts: { ...VERDICT.facts, signed: false, wants_signature: true, sign_error: 'the key wants a password' } });
  await s.tick();
  assert.equal(s.row('a').status, 'done');
  assert.deepEqual(s.events().find(([type]) => type === 'WRITEBACK_OK')[2].sign_error, 'the key wants a password');
  await s.tick(MIN);
  const about = (scene_) => scene_.toasts.find(({ title }) => / done$/.test(title)).body;
  assert.match(about(s), /a: soma\/a, 2 commits, checks pass, NOT SIGNED: the key wants a password/);
  const plain = completing(t);
  plain.verdict({ facts: { ...VERDICT.facts, signed: false, wants_signature: false } });
  await plain.tick();
  await plain.tick(MIN);
  assert.doesNotMatch(about(plain), /SIGNED/, 'whoever never signs need not be told');
});

test('an order that came while the checks ran is carried out, not filed away', async (t) => {
  const s = completing(t);
  post(s.home, 'a', { kind: 'budget', text: 'nearly spent' });
  s.verdict();
  post(s.home, 'a', { kind: 'message', text: 'Also update the changelog' });
  await s.tick();
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.launched], ['running', 'new orders', ['a']]);
  assert.deepEqual(s.types(), ['VERIFY']);
  const other = completing(t);
  post(other.home, 'a', { kind: 'budget', text: 'nearly spent' });
  other.verdict();
  await other.tick();
  assert.equal(other.row('a').status, 'done', 'a note about the budget is no order');
});

test('a fix round on a spent budget says that it is spent', async (t) => {
  const s = completing(t);
  s.file('a', 'budgetTripped', {});
  s.verdict({ pass: false, reasons: ['Tests fail.'] });
  await s.tick();
  assert.equal(s.row('a').status, 'running');
  assert.ok(!fs.existsSync(s.p.lead('a').budgetTripped), 'whoever trips it again writes the event that somebody hears');
});

test('a lead that was killed a moment ago is not announced as done', async (t) => {
  const s = completing(t);
  s.verdict();
  s.deps.tmux.list = async () => { s.set('a', 'killed'); return []; }; // after this tick has read the fleet
  await s.tick();
  assert.deepEqual([s.row('a').status, s.types()], ['killed', ['FLEET_DRAINED']]);
});

test('the first failure gives one fix round, the second ends the task', async (t) => {
  const s = completing(t);
  await s.tick();
  s.verdict({ pass: false, reasons: ['No commit.', 'Tests fail.'] });
  await s.tick();
  assert.deepEqual([s.row('a').status, s.row('a').gate_rounds, s.row('a').attempts], ['running', 1, 0]);
  assert.deepEqual(s.launched, ['a']);
  const [mail] = pending(s.home, 'a');
  assert.equal(mail.kind, 'gate');
  assert.match(mail.text, /No commit\.[\s\S]*Tests fail\./);
  s.runner('a', 101);
  s.set('a', 'completing');
  await s.tick();
  assert.deepEqual(s.gates, ['a', 'a'], 'the verdict of round 1 is not used again');
  s.verdict({ round: 2, pass: false, reasons: ['Tests fail.'] });
  await s.tick();
  assert.equal(s.row('a').status, 'failed');
  assert.deepEqual(s.events().filter(([type]) => type === 'GATE_FAILED').map(([, , payload]) => payload), [
    { round: 1, final: false, reasons: ['No commit.', 'Tests fail.'] }, { round: 2, final: true, reasons: ['Tests fail.'] },
  ]);
});

test('a worker that is slow to start is waited for, and not joined by a second one', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'completing', { worktree: '/w/a' });
  s.deps.startGate = async (id) => { s.gates.push(id); s.alive.set(300, 5000); return { pid: 300, start: 5000 }; };
  await s.tick();
  await s.tick(40_000);
  assert.deepEqual(s.gates, ['a'], 'it is there, and has not said anything yet');
  s.alive.delete(300);
  await s.tick(1000);
  assert.deepEqual(s.gates, ['a', 'a'], 'now it is gone');
  await s.tick(10 * MIN);
  assert.deepEqual([s.gates, s.cleaned], [['a', 'a', 'a'], ['a', 'a']], 'and one that hangs is ended some time');
});

test('checks that cannot be run are tried three times', async (t) => {
  const s = completing(t);
  await s.tick();
  await s.tick(MIN);
  assert.equal(s.gates.length, 2, 'the first worker never reported');
  s.verdict({ state: 'error', tries: 2, message: 'git broke', verify_files: ['x'], at: s.now });
  await s.tick(MIN);
  assert.equal(s.gates.length, 2, 'whatever broke gets two minutes to pass, as the second wait of retry_delays_s says');
  await s.tick(MIN);
  assert.equal(readJson(s.p.lead('a').gate).tries, 3);
  assert.deepEqual(readJson(s.p.lead('a').gate).verify_files, ['x']);
  s.verdict({ state: 'error', tries: 3, message: 'git broke', at: s.now });
  await s.tick(MIN);
  assert.equal(s.row('a').status, 'failed');
  assert.match(s.events().find(([type]) => type === 'GATE_FAILED')[2].reasons[0], /git broke/);
});

test('checks that were interrupted start again, as often as it takes', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'completing', { worktree: '/w/a' });
  for (let i = 1; i <= 5; i += 1) {
    s.file('a', 'gate', { state: 'stopped', round: 1, launched_at: null, tries: 0, at: s.now });
    await s.tick(1000);
    assert.deepEqual([s.gates.length, s.row('a').status], [i, 'completing']);
  }
});

test('a worker that was killed leaves its sandbox behind, which is ended before the next one starts', async (t) => {
  const s = completing(t);
  s.verdict({ state: 'running', pid: 300, start: 5000 });
  await s.tick();
  assert.deepEqual([s.cleaned, s.gates], [['a'], ['a']]);
});

test('a lead that starts again is checked again, whatever an earlier check said', async (t) => {
  const s = completing(t);
  s.verdict({ verify_files: ['report.xml'] });
  s.set('a', 'queued', { resume: true }); // it was killed and resumed before the watchdog saw the verdict
  await s.tick(1000);
  s.runner('a', 101);
  s.set('a', 'completing');
  await s.tick(1000);
  assert.equal(s.row('a').status, 'completing', 'the verdict was about older commits');
  assert.deepEqual(s.gates, ['a']);
  assert.deepEqual(readJson(s.p.lead('a').gate).verify_files, ['report.xml'], 'what our own command left is still not the fault of the lead');
});

test('a check that has to stop is asked first, because it has moved files of the lead', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'completing', { worktree: '/w/a' });
  s.alive.set(300, 5000);
  s.file('a', 'gate', { state: 'running', round: 1, launched_at: null, tries: 1, pid: 300, start: 5000 });
  s.file('a', 'stop', { reason: 'enough' });
  await s.tick();
  await s.tick(1000);
  assert.deepEqual([s.told, s.row('a').status], [[[300, 'SIGTERM']], 'completing'], 'once, and then it gets a moment');
  s.alive.delete(300);
  s.file('a', 'gate', { state: 'stopped', round: 1, launched_at: null, tries: 0 });
  await s.tick(1000);
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.gates], ['killed', 'enough', []]);

});

/** A check that does not listen, or was killed, with files of the lead still aside. */
function cutShort(t) {
  const s = scene(t, ['a']);
  s.set('a', 'completing', { worktree: '/w/a' });
  s.file('a', 'gate', { state: 'running', round: 1, launched_at: null, tries: 1, pid: 301, start: 5000 });
  s.list = path.join(s.p.lead('a').aside, 'list');
  fs.mkdirSync(s.p.lead('a').aside, { recursive: true });
  fs.writeFileSync(s.list, '');
  return s;
}

test('a task is only over once the files that a check had moved are back', async (t) => {
  const s = cutShort(t);
  s.alive.set(301, 5000);
  s.file('a', 'stop', { reason: 'enough' });
  s.deps.startGate = async (id, { onlyPutBack }) => { assert.ok(onlyPutBack, 'nothing may be checked any more'); s.back.push(id); s.alive.set(302, 6000); return { pid: 302, start: 6000 }; };
  await s.tick();
  await s.tick(MIN);
  await s.tick(1000);
  assert.deepEqual([s.cleaned.includes('a'), s.back, s.row('a').status], [true, ['a'], 'completing'], 'one worker is enough, and it is waited for');
  s.alive.delete(302);
  fs.rmSync(s.list);
  await s.tick(1000);
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.back], ['killed', 'enough', ['a']]);
  assert.ok(!s.types().includes('WATCHDOG_ERROR'));
});

test('when the files can\'t be put back, somebody is told where they are', async (t) => {
  const s = cutShort(t);
  s.file('a', 'gate', { state: 'error', round: 1, launched_at: null, tries: 3, message: 'git broke', at: s.now });
  for (let i = 0; i < 5; i += 1) await s.tick(1000);
  assert.deepEqual([s.row('a').status, s.back], ['failed', ['a', 'a', 'a']]);
  const said = s.events().filter(([type]) => type === 'WATCHDOG_ERROR');
  assert.deepEqual([said.length, said[0][1]], [1, 'a']);
  assert.ok(said[0][2].error.includes(path.join(s.p.lead('a').aside, 'files')), said[0][2].error);
});

test('work whose repository is not in the settings waits for somebody, takes no slot, and is checked when it is back', async (t) => {
  const s = scene(t, ['a', 'b', 'c'], { max_leads: 1 });
  const settings = readJson(s.p.config);
  s.set('a', 'completing');
  s.file('a', 'gate', { state: 'error', round: 1, launched_at: null, tries: 3, message: 'its repository went away while it was being checked', at: s.now });
  s.set('b', 'queued', { repo: 'other' });
  s.set('c', 'failed');
  writeJsonAtomic(s.p.config, { ...settings, repos: { other: settings.repos.app } });
  await s.tick(MIN);
  await s.tick(MIN);
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.gates, s.launched], ['completing', 'unknown-repo', [], ['b']]);
  assert.deepEqual(s.events().filter(([type]) => type === 'STALLED'), [['STALLED', 'a', { kind: 'unknown-repo', repo: 'app' }]], 'said once');
  assert.deepEqual(s.toasts.find(({ title }) => /can't be checked/.test(title)), { title: 'codex-soma: a can\'t be checked', body: 'its repository "app" is no longer in the settings' });
  writeJsonAtomic(s.p.config, settings);
  await s.tick(1000);
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.gates], ['completing', null, ['a']], 'whatever went wrong before');
  s.set('a', 'completing', { reason: 'unknown-repo' });
  s.file('a', 'stop', { reason: 'enough' });
  writeJsonAtomic(s.p.config, { ...settings, repos: {} });
  await s.tick(1000);
  assert.equal(s.row('a').status, 'killed', 'and nobody has to put it back only to get rid of the task');
});

// ------------------------------------------------------------------------------------------- parked, limits and budgets

test('a lead that parked just before it saw the request to stop is stopped, not started again', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'parked', { reason: 'stalled' });
  s.file('a', 'stop', { reason: 'wrong task' });
  post(s.home, 'a', { kind: 'message', text: 'go on' }); // which would bring it back
  await s.tick();
  assert.deepEqual([s.row('a').status, s.row('a').reason, s.launched], ['killed', 'wrong task', []]);
  assert.ok(!fs.existsSync(s.p.lead('a').stop));
});

test('a parked lead returns to the queue when what stopped it is gone', async (t) => {
  const s = scene(t, ['ask', 'cash', 'limit', 'still'], { max_leads: 1 });
  s.enqueue('busy');
  s.set('busy', 'running', { launched_at: START });
  s.runner('busy', 101);
  s.set('ask', 'parked', { reason: 'needs-input', question: { id: 'q1', text: '?', asked_at: 1 } });
  s.set('cash', 'parked', { reason: 'budget' });
  s.file('cash', 'budgetTripped', {});
  s.file('cash', 'usage', { est_tokens: 5_000_000, requests: 1, active_minutes: 1 });
  s.set('limit', 'parked', { reason: 'usage-limit', parked_until: START + MIN });
  s.set('still', 'parked', { reason: 'stalled' });
  await s.tick();
  assert.deepEqual(['ask', 'cash', 'limit', 'still'].map((id) => s.row(id).status), ['parked', 'parked', 'parked', 'parked']);
  post(s.home, 'ask', { kind: 'budget', text: 'x' });
  post(s.home, 'still', { kind: 'message', text: 'go on' });
  await s.tick();
  assert.deepEqual([s.row('ask').status, s.row('still').status], ['parked', 'queued']);
  post(s.home, 'ask', { kind: 'answer', question_id: 'q1', text: 'x' });
  s.set('cash', 'parked', { caps: { tokens: 6_000_000, requests: null, active_minutes: null } });
  await s.tick(2 * MIN);
  assert.deepEqual(['ask', 'cash', 'limit'].map((id) => [s.row(id).status, s.row(id).resume]), [['queued', true], ['queued', true], ['queued', true]]);
  assert.ok(!fs.existsSync(s.p.lead('cash').budgetTripped));
});

test('a nearly full rate-limit window holds admission until it resets, and is reported once', async (t) => {
  const s = scene(t, ['a', 'b']);
  s.set('a', 'running', { launched_at: START });
  s.runner('a', 101);
  s.file('a', 'usage', { est_tokens: 1, requests: 1, active_minutes: 1, rate: { at: START, primary: { used_percent: 20, resets_at_s: START / 1000 + 60 }, secondary: { used_percent: 97, window_minutes: 10080, resets_at_s: START / 1000 + 600 } } });
  await s.tick();
  await s.tick(5000);
  assert.deepEqual(s.launched, []);
  assert.deepEqual(s.events(), [['LIMITED', null, { reason: 'threshold', window: 'secondary', used_percent: 97, resets_at: START + 600_000 }]]);
  assert.equal(readJson(s.p.backpressure).active, true);
  await s.tick(10 * MIN);
  assert.equal(readJson(s.p.backpressure).active, false);
  assert.deepEqual(s.launched, ['b']);
});

test('one lead at its usage limit holds back all others', async (t) => {
  const s = scene(t, ['a', 'b']);
  s.set('a', 'parked', { reason: 'usage-limit', parked_until: START + 5 * MIN });
  await s.tick();
  assert.deepEqual(s.launched, []);
  assert.equal(s.events()[0][2].reason, 'usage-limit');
  await s.tick(5 * MIN);
  assert.deepEqual(s.launched, ['a']);
});

test('the watchdog trips a budget the runner did not', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'running', { launched_at: START });
  s.runner('a', 101);
  s.file('a', 'usage', { est_tokens: 4_000_000, requests: 5, active_minutes: 1 });
  await s.tick();
  await s.tick(5000);
  assert.ok(fs.existsSync(s.p.lead('a').budgetTripped));
  assert.deepEqual(s.events().map(([type, , payload]) => [type, payload.pct]), [['BUDGET', 100]]);
});

// ------------------------------------------------------------------------------------------------------ settle and notify

test('a fleet that has nothing left to do says so once, with a digest', async (t) => {
  const s = scene(t, ['a', 'b']);
  await s.tick();
  s.set('a', 'done', { gate_result: VERDICT });
  s.set('b', 'parked', { reason: 'stalled' });
  await s.tick(1000);
  await s.tick(1000);
  assert.deepEqual(s.events().filter(([type]) => type === 'FLEET_DRAINED').map(([, , payload]) => payload), [{ counts: { done: 1, parked: 1 } }]);
  assert.match(fs.readFileSync(s.p.digest('2027-01-15'), 'utf8'), /1 done, 1 parked/);
  s.enqueue('c');
  await s.tick(1000);
  s.set('c', 'killed');
  await s.tick(1000);
  assert.equal(s.types().filter((type) => type === 'FLEET_DRAINED').length, 2, 'and again after more work');
});

test('a task that waits for another one starts when that is done, and does not keep the fleet going by itself', async (t) => {
  const s = scene(t, ['a']);
  updateFleet(s.home, (fleet) => enqueue(fleet, [{ id: 'b', title: 'On top', repo: 'app', brief: 'b', base_branch: 'soma/a' }], loadConfig(s.home).config, s.now));
  await s.tick();
  s.runner('a', 101);
  await s.tick(1000);
  assert.deepEqual(s.launched, ['a'], 'although there is a second slot');
  s.set('a', 'failed', { reason: 'no way' });
  await s.tick(1000);
  assert.deepEqual([s.launched, s.types().at(-1)], [['a'], 'FLEET_DRAINED'], 'nothing goes on without a person');
  assert.match(fs.readFileSync(s.p.digest('2027-01-15'), 'utf8'), /## Needs you[^]*\*\*b\*\* On top\n {2}- waits for a, which failed[^]*## For the backlog/);
  s.set('a', 'done');
  await s.tick(1000);
  assert.deepEqual(s.launched, ['a', 'b']);
});

test('a lead that will continue by itself keeps the fleet from being drained', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'parked', { reason: 'usage-limit', parked_until: START + MIN });
  await s.tick();
  assert.deepEqual(s.types(), ['LIMITED']);
});

test('urgent events are shown at once, finished tasks together, and nobody\'s inbox is read', async (t) => {
  const s = scene(t, []);
  appendEvent(s.home, 'x', { type: 'NEEDS_INPUT', payload: { question_id: 'q', question: 'Which\none?' } });
  appendEvent(s.home, 'x', { type: 'MILESTONE', payload: { note: 'n' } });
  appendEvent(s.home, 'fleet', { type: 'LEAD_FAILED', payload: { class: 'auth', message: 'Log in.' } });
  for (const lead of ['a', 'b']) appendEvent(s.home, 'fleet', { type: 'WRITEBACK_OK', lead, payload: { ref: `soma/${lead}`, ahead: 2, verify: 'pass' } });
  await s.tick();
  assert.deepEqual(s.toasts, [{ title: 'codex-soma: x needs an answer', body: 'Which one?' }, { title: 'codex-soma: the orchestrator failed', body: 'Log in.' }]);
  await s.tick(9000);
  assert.equal(s.toasts.length, 2);
  await s.tick(1000);
  assert.deepEqual(s.toasts[2], { title: 'codex-soma: 2 tasks done', body: 'a: soma/a, 2 commits, checks pass · b: soma/b, 2 commits, checks pass' });
  assert.equal(unread(s.home, 'orch').events.length, 5);
});

test('an interactive orchestrator is woken for urgent mail, once per piece of news', async (t) => {
  const s = scene(t, []);
  const lease = (more) => writeJsonAtomic(s.p.lease, { seq: 1, holder_id: 'h', kind: 'session', pid: null, pid_start: null, heartbeat_at: s.now, wake: { pane: '%1' }, ...more });
  lease();
  const news = (id) => appendEvent(s.home, 'fleet', { type: 'LEAD_FAILED', lead: id, payload: { class: 'auth', message: 'm' } }, { ...s.deps });
  news('a');
  await s.tick();
  await s.tick(MIN);
  assert.deepEqual(s.wakes, ['[codex-soma] a LEAD_FAILED. Call soma_inbox.']);
  news('b');
  await s.tick(1000);
  assert.equal(s.wakes.length, 2);
  news('c');
  await s.tick(1000);
  assert.equal(s.wakes.length, 2, 'at most every 30 s');
  s.wakeResult = { delivered: false, why: 'not-at-the-prompt' };
  await s.tick(30_000);
  await s.tick(30_000);
  assert.equal(s.wakes.length, 4, 'and tried again while the pane is busy');
  lease({ kind: 'headless', wake: null });
  s.wakeResult = { delivered: true };
  await s.tick(30_000);
  assert.equal(s.wakes.length, 4);
});

// -------------------------------------------------------------------------------------------------------------- trouble

test('a broken fleet file stops everything and is reported once', async (t) => {
  const s = scene(t, ['a']);
  fs.writeFileSync(s.p.fleet, '{ broken');
  for (let i = 0; i < 2; i += 1) assert.equal((await tick(s.deps)).errors.length, 1);
  assert.deepEqual(s.launched, []);
  assert.equal(fs.readFileSync(s.p.fleet, 'utf8'), '{ broken');
  assert.deepEqual(s.types(), ['WATCHDOG_ERROR']);
  assert.equal(s.toasts.length, 1);
});

test('a broken setting keeps the last good settings in force', async (t) => {
  const s = scene(t, ['a', 'b', 'c']);
  await s.tick();
  s.runner('a', 101);
  s.configure({ max_leads: 'many' });
  const result = await tick(s.deps);
  assert.match(result.errors[0].error, /max_leads/);
  assert.deepEqual(s.launched, ['a', 'b']);
});

test('trouble with one lead does not reach the others', async (t) => {
  const s = scene(t, ['bad', 'good']);
  s.set('bad', 'completing');
  fs.mkdirSync(s.p.lead('bad').dir, { recursive: true });
  fs.writeFileSync(s.p.lead('bad').gate, 'not json');
  const result = await tick(s.deps);
  assert.deepEqual(result.errors.map(({ phase, lead }) => [phase, lead]), [['gate', 'bad']]);
  assert.deepEqual(s.launched, ['good']);
});

test('every tick leaves a sign of life', async (t) => {
  const s = scene(t, []);
  await s.tick();
  assert.equal(readJson(s.p.watchdog).beat, START);
  await s.tick(5000);
  assert.equal(readJson(s.p.watchdog).beat, START + 5000);
});


// ------------------------------------------------------------------------------------------- the watchdog and the orchestrator

test('one round that fails does not end the watchdog', async (t) => {
  const s = scene(t, ['a']);
  const said = [];
  let rounds = 0;
  s.deps.print = (line) => said.push(line);
  s.deps.sleep = async () => {
    rounds += 1;
    if (rounds === 1) fs.chmodSync(path.dirname(s.p.watchdog), 0o500); // a full disk fails at the same calls
    if (rounds === 2) fs.chmodSync(path.dirname(s.p.watchdog), 0o700);
    if (rounds === 4) process.listeners('SIGTERM').at(-1)(); // only the one of the loop: the test runner and the helpers have theirs
  };
  s.deps.tmux.list = async () => { throw new Error('red \u001b[31m name'); };
  await loop(s.deps);
  assert.equal(rounds, 4);
  // eslint-disable-next-line no-control-regex
  assert.ok(/red .* name/.test(said.join('\n')) && !/\u001b/.test(said.join('\n')), 'what a lead has named can be in an error');
  assert.match(said.join('\n'), /!! tick: .*EACCES/);
  assert.match(said.at(-1), /stopped/);
});

test('a headless orchestrator that died is started again, with longer and longer pauses', async (t) => {
  const s = scene(t, []);
  const lease = (more) => writeJsonAtomic(s.p.lease, { seq: 1, holder_id: 'orch-1', kind: 'headless', pid: 900, pid_start: 5000, wake: null, heartbeat_at: s.now, ...more });
  const starts = async (ms) => { const before = s.launched.length; await s.tick(ms); return s.launched.length - before; };
  s.alive.set(900, 5000);
  lease();
  assert.equal(await starts(MIN), 0, 'it is alive');
  s.alive.delete(900);
  assert.deepEqual([await starts(1000), await starts(1000), await starts(58_000)], [1, 0, 0], 'once, and then it gets time to come up');
  assert.deepEqual([await starts(2000), await starts(4 * MIN), await starts(MIN)], [1, 0, 1], 'after a minute, and then after five');
  assert.deepEqual(s.events().filter(([type]) => type === 'REVIVED').map(([, lead, { attempt }]) => [lead, attempt]), [[null, 1], [null, 2], [null, 3]]);
  lease({ kind: 'session' });
  assert.equal(await starts(60 * MIN), 0, 'a session of somebody\'s is not ours to start');
  fs.rmSync(s.p.lease);
  assert.equal(await starts(60 * MIN), 0, 'whoever ends in good order gives the lease back');
});

test('the fleet says that it has run dry each time it does', async (t) => {
  const s = scene(t, ['a']);
  await s.tick();
  const dry = () => s.types().filter((type) => type === 'FLEET_DRAINED').length;
  for (const times of [1, 2]) {
    s.set('a', 'failed', { reason: 'no way' });
    await s.tick(1000);
    await s.tick(1000);
    assert.equal(dry(), times);
    s.set('a', 'running', { launched_at: s.now });
    s.runner('a', 101);
    await s.tick(1000);
  }
});

test('a notification is shown once, also while nothing can be written down', async (t) => {
  const s = scene(t, ['a']);
  s.set('a', 'waiting', { launched_at: START });
  s.runner('a', 101);
  appendEvent(s.home, 'a', { type: 'NEEDS_INPUT', payload: { question_id: 'q1', question: 'Which?' } });
  const state = path.dirname(s.p.cursors);
  fs.mkdirSync(state, { recursive: true });
  fs.chmodSync(state, 0o500);
  for (let i = 0; i < 3; i += 1) await tick(s.deps).catch(() => {});
  fs.chmodSync(state, 0o700);
  await s.tick(1000);
  await s.tick(1000);
  assert.equal(s.toasts.filter(({ title }) => /a needs an answer/.test(title)).length, 1);
  appendEvent(s.home, 'a', { type: 'NEEDS_INPUT', payload: { question_id: 'q2', question: 'And now?' } });
  await s.tick(1000);
  assert.equal(s.toasts.filter(({ title }) => /a needs an answer/.test(title)).length, 2);
});

test('a lock that a killed lead left in the repository is removed, but none that anybody may hold', async (t) => {
  const s = scene(t, ['a']);
  const common = path.join(path.dirname(s.home), 'repo.git');
  fs.mkdirSync(common);
  const lock = path.join(common, 'packed-refs.lock');
  s.set('a', 'done', { worktree: '/w/a' });
  writeJsonAtomic(path.join(s.p.lead('a').dir, 'tree.json'), { common });
  const ticks = async (n, ms = 5000) => { for (let i = 0; i < n; i += 1) await s.tick(ms); };
  fs.writeFileSync(lock, '');
  await ticks(10);
  assert.ok(fs.existsSync(lock), 'git needs it for a moment');
  await s.tick(8 * 60 * MIN);
  assert.ok(fs.existsSync(lock), 'while the machine slept, so did whoever holds it');
  fs.rmSync(lock);
  await ticks(1);
  fs.writeFileSync(lock, '');
  await ticks(10);
  assert.ok(fs.existsSync(lock), 'another one, by somebody who is at work');
  fs.rmSync(lock);
  fs.writeFileSync(lock, ''); // and one more, between two looks
  await ticks(10);
  assert.ok(fs.existsSync(lock), 'that there is always one does not make any of them old');
  await ticks(5);
  assert.ok(!fs.existsSync(lock));
});
