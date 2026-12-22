import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError } from '../../lib/paths.mjs';
import {
  appendNdjson, isAlive, needDeps, pidStart, readJson, readNdjson, realDeps, withLock, writeJsonAtomic, writeTextAtomic,
} from '../../lib/fsutil.mjs';

const scratch = () => mkdtempSync(join(world.tmp, 'fsutil-'));
const code = (expected) => (e) => e instanceof SomaError && e.code === expected;
const FSUTIL = new URL('../../lib/fsutil.mjs', import.meta.url).href;

/** Run `source` as a separate node process; `lock` and `file` are its arguments. */
function child(source, ...args) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', `import * as fsu from ${JSON.stringify(FSUTIL)};\nimport fs from 'node:fs';\nconst [,...argv] = process.argv;\n${source}`, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  proc.out = '';
  proc.err = '';
  proc.stdout.on('data', (d) => { proc.out += d; });
  proc.stderr.on('data', (d) => { proc.err += d; });
  proc.closed = once(proc, 'close'); // by then all its output has arrived
  return proc;
}
const finished = (proc) => proc.closed;

/** Deps with a hand-moved clock and a table of fake processes: `{pid: startMs}`. Sleeping moves the clock. */
function fakeDeps({ pid = 100, alive = { 100: 1_000 }, unreadable = new Set() } = {}) {
  const deps = {
    clock: 1_800_000_000_000,
    slept: 0,
    pid,
    alive,
    now: () => deps.clock,
    isAlive: (p) => p in alive,
    pidStart: (p) => {
      if (unreadable.has(p)) throw new SomaError('E_PROCESS_UNREADABLE', 'ps failed');
      return alive[p] ?? null;
    },
    sleepSync: (ms) => { deps.clock += ms; deps.slept += ms; },
  };
  return deps;
}

/** Leave `lock` held by someone who will never release it. */
function abandon(lock, deps) {
  try {
    withLock(lock, () => {
      const held = readdirSync(lock).find((name) => /^\d+$/.test(name));
      throw Object.assign(new Error('stop'), { file: join(lock, held), text: readFileSync(join(lock, held), 'utf8') });
    }, { deps });
  } catch (e) {
    writeFileSync(e.file, e.text);
    return e.file;
  }
  throw new Error('unreachable');
}

// ---------------------------------------------------------------------------------------------------------------- json

test('readJson returns what writeJsonAtomic wrote, and leaves no scratch file', () => {
  const dir = scratch();
  const file = join(dir, 'deep', 'er', 'a.json');
  writeJsonAtomic(file, { a: [1, 'ü', null] });
  assert.deepEqual(readJson(file), { a: [1, 'ü', null] });
  assert.deepEqual(readdirSync(join(dir, 'deep', 'er')), ['a.json']);
  writeTextAtomic(join(dir, 'x.md'), 'hello\n');
  assert.equal(readFileSync(join(dir, 'x.md'), 'utf8'), 'hello\n');
});

test('a file is replaced, never written into, so nobody reads half of it', () => {
  const file = join(scratch(), 'replaced.json');
  writeJsonAtomic(file, { text: 'old' });
  const reader = fs.openSync(file, 'r'); // somebody has just opened it
  writeJsonAtomic(file, { text: 'new and longer' });
  assert.deepEqual(JSON.parse(readFileSync(reader, 'utf8')), { text: 'old' });
  fs.closeSync(reader);
  assert.deepEqual(readJson(file), { text: 'new and longer' });
});

test('a missing file is the caller\'s default, or an error when there is none', () => {
  const file = join(scratch(), 'none.json');
  assert.deepEqual(readJson(file, { missing: { tasks: [] } }), { tasks: [] });
  assert.equal(readJson(file, { missing: null }), null);
  assert.throws(() => readJson(file), (e) => code('E_MISSING')(e) && e.message.includes(file));
});

test('damaged JSON is an error that names the file, never "empty"', () => {
  const file = join(scratch(), 'bad.json');
  for (const text of ['', '{', '{"a":1}}']) {
    writeFileSync(file, text);
    assert.throws(() => readJson(file, { missing: {} }), (e) => code('E_CORRUPT')(e) && e.message.includes(file), JSON.stringify(text));
  }
});

test('writing undefined is refused before the old file is touched', () => {
  const file = join(scratch(), 'a.json');
  writeJsonAtomic(file, 1);
  assert.throws(() => writeJsonAtomic(file, undefined), code('E_BAD_ARGUMENT'));
  assert.equal(readJson(file), 1);
});

// -------------------------------------------------------------------------------------------------------------- ndjson

test('appendNdjson and readNdjson round-trip, and nextOffset resumes exactly', () => {
  const file = join(scratch(), 'sub', 's.ndjson');
  appendNdjson(file, { n: 1, text: 'line\nbreak ü' });
  appendNdjson(file, { n: 2 });
  const first = readNdjson(file);
  assert.deepEqual(first.records, [{ n: 1, text: 'line\nbreak ü' }, { n: 2 }]);
  assert.equal(first.skipped, 0);
  assert.deepEqual(readNdjson(file, { fromOffset: first.nextOffset }), { records: [], nextOffset: first.nextOffset, skipped: 0 });
  appendNdjson(file, { n: 3 });
  assert.deepEqual(readNdjson(file, { fromOffset: first.nextOffset }).records, [{ n: 3 }]);
});

test('a missing stream is empty, and a file that shrank is read from the start', () => {
  const file = join(scratch(), 's.ndjson');
  assert.deepEqual(readNdjson(file), { records: [], nextOffset: 0, skipped: 0 });
  writeFileSync(file, '{"n":1}\n');
  assert.deepEqual(readNdjson(file, { fromOffset: 999 }).records, [{ n: 1 }]);
});

test('a torn last line is left for the next read; a bad complete line is counted and skipped', () => {
  const file = join(scratch(), 's.ndjson');
  writeFileSync(file, '{"n":1}\nnot json\n{"n":2}\n{"n":3');
  const first = readNdjson(file);
  assert.deepEqual(first.records, [{ n: 1 }, { n: 2 }]);
  assert.equal(first.skipped, 1);
  appendFileSync(file, '3}\n');
  assert.deepEqual(readNdjson(file, { fromOffset: first.nextOffset }).records, [{ n: 33 }]);
});

test('appending after a crash mid-line loses the torn line only', () => {
  const file = join(scratch(), 's.ndjson');
  writeFileSync(file, '{"n":1}\n{"n":2,"te');
  appendNdjson(file, { n: 3 });
  assert.deepEqual(readNdjson(file).records, [{ n: 1 }, { n: 3 }]);
  assert.equal(readNdjson(file).skipped, 1);
});

// ---------------------------------------------------------------------------------------------------------------- deps

test('a dep that is missing is refused by name', () => {
  assert.throws(() => needDeps({ now: () => 0 }, ['now', 'pid'], 'thing'), (e) => code('E_DEPS')(e) && /thing.*pid/.test(e.message));
  assert.throws(() => withLock(join(scratch(), 'l'), () => 1, { deps: { now: Date.now } }), code('E_DEPS'));
  needDeps(realDeps, ['now', 'pid', 'isAlive', 'pidStart', 'sleepSync', 'sleep'], 'realDeps');
});

test('pidStart tells a running process from one that is gone, in any locale and time zone', async () => {
  const mine = pidStart(process.pid);
  assert.ok(Math.abs(mine - performance.timeOrigin) < 60_000, `start time ${new Date(mine).toISOString()}`);
  const other = spawnSync(process.execPath, ['--input-type=module', '-e', `import { pidStart } from ${JSON.stringify(FSUTIL)}; console.log(pidStart(${process.pid}));`], { env: { ...process.env, LC_ALL: 'de_DE.UTF-8', TZ: 'Asia/Tokyo' }, encoding: 'utf8' });
  assert.equal(Number(other.stdout), mine);

  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await once(gone, 'exit');
  assert.equal(pidStart(gone.pid), null);
  assert.equal(isAlive(gone.pid), false);
  assert.equal(isAlive(process.pid), true);
  for (const bad of [0, -1, 1.5, NaN, null, '1']) assert.equal(isAlive(bad), false, `kill(${bad}) must not signal a process group`);
});

// ---------------------------------------------------------------------------------------------------------------- lock

test('withLock returns what fn returns and frees the lock, also when fn throws', () => {
  const lock = join(scratch(), 'a.lock');
  assert.equal(withLock(lock, () => 42), 42);
  assert.throws(() => withLock(lock, () => { throw new RangeError('mine'); }), RangeError);
  assert.equal(withLock(lock, () => 'free again', { timeoutMs: 0 }), 'free again');
});

test('an async fn keeps the lock until it settles', async () => {
  const lock = join(scratch(), 'a.lock');
  let finish;
  const running = withLock(lock, () => new Promise((resolve) => { finish = resolve; }));
  assert.throws(() => withLock(lock, () => 1, { timeoutMs: 0 }), code('E_LOCK_NESTED'), 'waiting would block the loop that has to finish fn');
  finish('done');
  assert.equal(await running, 'done');
  await assert.rejects(withLock(lock, async () => { throw new RangeError('mine'); }), RangeError);
  assert.equal(withLock(lock, () => 'free', { timeoutMs: 0 }), 'free');
});

test('taking a lock this process already holds fails at once instead of deadlocking', () => {
  const lock = join(scratch(), 'a.lock');
  withLock(lock, () => assert.throws(() => withLock(lock, () => 1), code('E_LOCK_NESTED')));
});

test('a lock held by a live process is waited for, then reported with its holder', () => {
  const lock = join(scratch(), 'a.lock');
  abandon(lock, fakeDeps({ pid: 100 }));
  const me = fakeDeps({ pid: 200, alive: { 100: 1_000, 200: 5_000 } });
  assert.throws(() => withLock(lock, () => assert.fail('entered'), { timeoutMs: 300, deps: me }), (e) => code('E_LOCK_TIMEOUT')(e) && /pid 100/.test(e.message) && e.message.includes(lock));
  assert.ok(me.slept >= 300 && me.slept < 400, `waited ${me.slept} ms`);
});

test('a dead holder\'s lock is taken over at once', () => {
  const lock = join(scratch(), 'a.lock');
  abandon(lock, fakeDeps({ pid: 100 }));
  const me = fakeDeps({ pid: 200, alive: { 200: 5_000 } });
  assert.equal(withLock(lock, () => 'mine', { timeoutMs: 0, deps: me }), 'mine');
});

test('a reused pid does not keep a dead holder\'s lock alive', () => {
  const lock = join(scratch(), 'a.lock');
  abandon(lock, fakeDeps({ pid: 100, alive: { 100: 1_000 } }));
  const me = fakeDeps({ pid: 200, alive: { 100: 900_000, 200: 5_000 } });
  assert.equal(withLock(lock, () => 'mine', { timeoutMs: 0, deps: me }), 'mine');
  abandon(lock, fakeDeps({ pid: 100, alive: { 100: 1_000 } }));
  const rounding = fakeDeps({ pid: 200, alive: { 100: 1_999, 200: 5_000 } });
  assert.throws(() => withLock(lock, () => 1, { timeoutMs: 0, deps: rounding }), code('E_LOCK_TIMEOUT'), 'one second of rounding is the same process');
});

test('a holder whose start time cannot be read is left alone', () => {
  const lock = join(scratch(), 'a.lock');
  abandon(lock, fakeDeps({ pid: 100 }));
  const me = fakeDeps({ pid: 200, alive: { 100: 900_000, 200: 5_000 }, unreadable: new Set([100]) });
  assert.throws(() => withLock(lock, () => 1, { timeoutMs: 50, deps: me }), code('E_LOCK_TIMEOUT'));
});

test('a lock that a power cut left damaged is free', () => {
  const dir = scratch();
  for (const [name, left] of [['empty', ''], ['cut', '{"pid":1'], ['garbage', '\0\0\0']]) {
    const lock = join(dir, `${name}.lock`);
    writeFileSync(abandon(lock, fakeDeps({ pid: 100 })), left);
    // The holder would still count as alive, so only the state of its record can let anybody in.
    const me = fakeDeps({ pid: 200, alive: { 100: 1_000, 200: 5_000 } });
    assert.equal(withLock(lock, () => 'in', { timeoutMs: 50, deps: me }), 'in', name);
    assert.equal(withLock(lock, () => 'again', { timeoutMs: 50, deps: me }), 'again', name);
  }
});

test('a lock that cannot be read may be held, so it is never stolen', { skip: process.getuid?.() === 0 && 'root can read anything' }, () => {
  const lock = join(scratch(), 'locked.lock');
  chmodSync(abandon(lock, fakeDeps({ pid: 100 })), 0);
  const me = fakeDeps({ pid: 200, alive: { 200: 5_000 } });
  assert.throws(() => withLock(lock, () => assert.fail('stolen'), { timeoutMs: 50, deps: me }), (e) => code('E_LOCK_TIMEOUT')(e) && /cannot be read/.test(e.message));
});

test('a waiter that acts on an old look at the lock backs off from a newer holder', () => {
  // The race that a single lock file cannot close: B sees a dead holder, A takes over and releases, C takes the lock, and
  // only then does B act on what it saw. B's stale move must not touch C.
  const lock = join(scratch(), 'a.lock');
  abandon(lock, fakeDeps({ pid: 100 }));
  const c = fakeDeps({ pid: 300, alive: { 200: 5_000, 300: 6_000 } });
  let interfered = false;
  const b = fakeDeps({ pid: 200, alive: { 200: 5_000, 300: 6_000 } });
  b.isAlive = (pid) => {
    if (!interfered) {
      interfered = true; // between B's look and B's move: a full turn of the lock, then C holds it
      withLock(lock, () => {}, { deps: c });
      abandon(lock, c);
      return false;
    }
    return pid in b.alive;
  };
  assert.throws(() => withLock(lock, () => assert.fail('two holders'), { timeoutMs: 50, deps: b }), (e) => code('E_LOCK_TIMEOUT')(e) && /pid 300/.test(e.message));
});

test('a waiter whose late record is cleaned up by somebody else goes on waiting', (t) => {
  // B acts on an old look and links a number that is no longer the highest. Before B looks again, the next holder deletes
  // all lower numbers, B's among them. That is no reason to fail.
  const lock = join(scratch(), 'a.lock');
  abandon(lock, fakeDeps({ pid: 100 }));
  const other = fakeDeps({ pid: 300, alive: { 200: 5_000, 300: 6_000 } });
  const turn = () => withLock(lock, () => {}, { deps: other });
  const b = fakeDeps({ pid: 200, alive: { 200: 5_000, 300: 6_000 } });
  let looked = false;
  b.isAlive = (pid) => {
    if (!looked) { looked = true; turn(); turn(); } // between B's look and B's link: numbers 2 and 3, and 2 is gone again
    return pid in b.alive;
  };
  const { linkSync } = fs;
  let linked = false;
  fs.linkSync = (from, to) => {
    linkSync(from, to);
    if (!linked && from.includes('.200-')) { linked = true; assert.match(to, /\/2$/); turn(); } // right after B's link
  };
  syncBuiltinESMExports();
  t.after(() => { fs.linkSync = linkSync; syncBuiltinESMExports(); });
  assert.equal(withLock(lock, () => 'in', { timeoutMs: 50, deps: b }), 'in');
  assert.ok(linked);
  turn();
  assert.equal(readdirSync(lock).length, 1, 'late records do not pile up');
});

test('separate processes never lose an update', async () => {
  const dir = scratch();
  const [lock, file] = [join(dir, 'c.lock'), join(dir, 'count.json')];
  writeFileSync(file, '0');
  const source = `
    for (let i = 0; i < 60; i += 1) {
      fsu.withLock(argv[0], () => fs.writeFileSync(argv[1], String(Number(fs.readFileSync(argv[1], 'utf8')) + 1)), { timeoutMs: 20000 });
    }`;
  const procs = Array.from({ length: 6 }, () => child(source, lock, file));
  await Promise.all(procs.map(finished));
  assert.deepEqual(procs.map((p) => p.exitCode), [0, 0, 0, 0, 0, 0], procs.map((p) => p.err).join(''));
  assert.equal(readFileSync(file, 'utf8'), '360');
});

test('holders that are killed inside the lock never let two processes in', async () => {
  // Each worker marks the critical section with its pid and dies there one time in five. A worker that finds the mark of
  // a live process has been let in beside it.
  const dir = scratch();
  const [lock, mark] = [join(dir, 'k.lock'), join(dir, 'inside')];
  const source = `
    for (let i = 0; i < 40; i += 1) {
      fsu.withLock(argv[0], () => {
        const other = fs.existsSync(argv[1]) ? Number(fs.readFileSync(argv[1], 'utf8')) : 0;
        if (other && fsu.isAlive(other)) { console.log('VIOLATION'); process.exit(3); }
        fs.writeFileSync(argv[1], String(process.pid));
        if (Math.random() < 0.2) process.kill(process.pid, 'SIGKILL');
        fs.rmSync(argv[1]);
      }, { timeoutMs: 20000 });
    }`;
  let killed = 0;
  for (let round = 0; round < 4; round += 1) {
    const procs = Array.from({ length: 8 }, () => child(source, lock, mark));
    await Promise.all(procs.map(finished));
    killed += procs.filter((p) => p.signalCode === 'SIGKILL').length;
    assert.deepEqual(procs.map((p) => p.out + p.err).join(''), '');
  }
  assert.ok(killed > 10, `only ${killed} takeovers were provoked`);
  assert.ok(existsSync(lock));
});
