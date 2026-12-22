import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, ensureTree, paths } from '../../lib/paths.mjs';
import { realDeps } from '../../lib/fsutil.mjs';
import { readStream } from '../../lib/events.mjs';
import { acquire, heartbeat, isStale, readLease, release } from '../../lib/lease.mjs';

const newHome = () => ensureTree(mkdtempSync(join(world.tmp, 'lease-'))).home;
const code = (expected) => (e) => e instanceof SomaError && e.code === expected;
const T = 1_800_000_000_000;
const MINUTE = 60_000;

/** Real locks, a fixed clock, and fake processes: `{pid: start time}`. The lock's own process stays real. */
const at = (now, processes = {}) => ({
  ...realDeps,
  now: () => now,
  pidStart: (pid) => (pid === process.pid ? realDeps.pidStart(pid) : processes[pid] ?? null),
});
const headless = (holder_id, pid = 501) => ({ holder_id, kind: 'headless', pid, wake: null });
const WAKE = { socket: '/private/tmp/tmux-501/default', pane: '%3', tty: 'ttys004', host_pid: 77 };
const session = (holder_id, wake = null) => ({ holder_id, kind: 'session', pid: wake?.host_pid ?? null, wake });
const demotions = (home) => readStream(home, 'fleet').map((e) => [e.type, e.payload]);

test('a free fleet goes to whoever asks first', () => {
  const home = newHome();
  assert.equal(readLease(home), null);
  const { ok, lease, stolen_from } = acquire(home, headless('orch-a'), { deps: at(T, { 501: 9000 }) });
  assert.equal(ok, true);
  assert.equal(stolen_from, null);
  assert.deepEqual(lease, { seq: 1, holder_id: 'orch-a', kind: 'headless', pid: 501, pid_start: 9000, wake: null, acquired_at: T, heartbeat_at: T });
  assert.deepEqual(readLease(home), lease);
  assert.deepEqual(demotions(home), []);
});

test('a live holder is not displaced, and the refusal says who it is', () => {
  const home = newHome();
  acquire(home, headless('orch-a'), { deps: at(T, { 501: 9000 }) });
  const answer = acquire(home, session('thread-b'), { deps: at(T + MINUTE, { 501: 9000 }) });
  assert.equal(answer.ok, false);
  assert.equal(answer.holder.holder_id, 'orch-a');
  assert.equal(readLease(home).holder_id, 'orch-a');
});

test('force takes the fleet, counts up, and leaves a DEMOTED event', () => {
  const home = newHome();
  acquire(home, headless('orch-a'), { deps: at(T, { 501: 9000 }) });
  const { ok, lease, stolen_from } = acquire(home, session('thread-b'), { force: true, deps: at(T + MINUTE, { 501: 9000 }) });
  assert.deepEqual([ok, lease.seq, lease.holder_id, stolen_from.holder_id], [true, 2, 'thread-b', 'orch-a']);
  assert.deepEqual(demotions(home), [['DEMOTED', { from: 'orch-a', to: 'thread-b', seq: 2 }]]);
});

test('the holder may ask again: same turn number, fresh heartbeat, current pane', () => {
  const home = newHome();
  acquire(home, session('thread-a'), { deps: at(T) });
  const { ok, lease, stolen_from } = acquire(home, session('thread-a', WAKE), { deps: at(T + 5, { 77: 4000 }) });
  assert.deepEqual([ok, lease.seq, lease.heartbeat_at, lease.acquired_at, stolen_from], [true, 1, T + 5, T, null]);
  assert.deepEqual(lease.wake, WAKE);
  assert.deepEqual([lease.pid, lease.pid_start], [77, 4000]);
  assert.deepEqual(demotions(home), []);
});

test('a lease is stale when its process is gone, or its pid belongs to another one now', () => {
  const home = newHome();
  const { lease } = acquire(home, headless('orch-a'), { deps: at(T, { 501: 9000 }) });
  assert.equal(isStale(lease, at(T + 1, { 501: 9000 })), false);
  assert.equal(isStale(lease, at(T + 1, { 501: 9900 })), false, 'ps rounds to seconds');
  assert.equal(isStale(lease, at(T + 1, {})), true);
  assert.equal(isStale(lease, at(T + 1, { 501: 999_000 })), true);
  const blind = { ...at(T + 1), pidStart: () => { throw new SomaError('E_PROCESS_UNREADABLE', 'ps failed'); } };
  assert.equal(isStale(lease, blind), false, 'not being able to look proves nothing');
});

test('without a heartbeat for ten minutes a lease is stale, whatever its process does', () => {
  const home = newHome();
  const { lease } = acquire(home, session('thread-a'), { deps: at(T) });
  assert.equal(isStale(lease, at(T + 10 * MINUTE)), false);
  assert.equal(isStale(lease, at(T + 10 * MINUTE + 1)), true);
  assert.equal(isStale(lease, at(T + 501), { staleMs: 500 }), true);
  assert.equal(isStale(lease, at(T - MINUTE)), false, 'a clock that went back');
});

test('a stale lease can be taken without force; that is a steal too', () => {
  const home = newHome();
  acquire(home, headless('orch-a'), { deps: at(T, { 501: 9000 }) });
  const { ok, lease, stolen_from } = acquire(home, headless('orch-b', 502), { deps: at(T + 1, { 502: 9500 }) });
  assert.deepEqual([ok, lease.seq, stolen_from.holder_id], [true, 2, 'orch-a']);
  assert.equal(demotions(home).length, 1);
  acquire(home, session('thread-c'), { deps: at(T + 1000, { 502: 9500 }), staleMs: 500 });
  assert.equal(readLease(home).holder_id, 'thread-c');
});

test('only the holder can beat or release; everybody else hears that it is not theirs', () => {
  const home = newHome();
  assert.throws(() => heartbeat(home, 'orch-a', at(T)), code('E_NOT_HOLDER'), 'nobody holds it');
  assert.throws(() => release(home, 'orch-a'), code('E_NOT_HOLDER'));
  acquire(home, headless('orch-a'), { deps: at(T, { 501: 9000 }) });
  heartbeat(home, 'orch-a', at(T + 7));
  assert.equal(readLease(home).heartbeat_at, T + 7);
  assert.throws(() => heartbeat(home, 'thread-b', at(T + 8)), code('E_NOT_HOLDER'));
  assert.throws(() => release(home, 'thread-b'), code('E_NOT_HOLDER'));
  assert.equal(readLease(home).heartbeat_at, T + 7);
  release(home, 'orch-a');
  assert.equal(readLease(home), null);
  assert.equal(existsSync(paths(home).lease), false);
});

test('a holder needs an id and a kind', () => {
  const home = newHome();
  for (const bad of [{ holder_id: '', kind: 'session' }, { kind: 'session' }, { holder_id: 'x', kind: 'boss' }, null]) {
    assert.throws(() => acquire(home, bad, {}), code('E_BAD_ARGUMENT'));
  }
});

test('a damaged lease is an error, and only force replaces it', () => {
  const home = newHome();
  for (const text of ['{', '{}', '[]', '"x"']) {
    writeFileSync(paths(home).lease, text);
    assert.throws(() => readLease(home), (e) => e.code === 'E_CORRUPT' && /orch\.lease/.test(e.message) && /with force/.test(e.message), text);
    assert.throws(() => acquire(home, session('thread-b'), { deps: at(T) }), code('E_CORRUPT'), text);
    assert.equal(acquire(home, session('thread-b'), { force: true, deps: at(T) }).ok, true, text);
    release(home, 'thread-b');
  }
});

test('of several processes that ask at once, exactly one gets it', async () => {
  const home = newHome();
  const lib = JSON.stringify(new URL('../../lib/lease.mjs', import.meta.url).href);
  const source = `import { acquire } from ${lib}; const [, home, me] = process.argv;
    console.log(acquire(home, { holder_id: me, kind: 'session', pid: null, wake: null }, {}).ok);`;
  const answers = await Promise.all(['a', 'b', 'c', 'd', 'e'].map(async (me) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', source, home, me], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    await once(proc, 'close');
    return out.trim();
  }));
  assert.deepEqual(answers.sort(), ['false', 'false', 'false', 'false', 'true']);
});
