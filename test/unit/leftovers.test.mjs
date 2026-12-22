import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorld, isAlive, sleep } from '../helpers.mjs';
import { processDeps, run } from '../../lib/codex.mjs';
import { pidStart, writeJsonAtomic } from '../../lib/fsutil.mjs';
import { endAll, endOfLife, logTo } from '../../lib/leftovers.mjs';
import { paths } from '../../lib/paths.mjs';

/** A lead with a worktree, and processes without a parent. */
function scene(t) {
  const w = createWorld({ t, label: 'leftovers' });
  const files = paths(w.home).lead('a');
  const tree = path.join(w.dir, 'tree');
  for (const dir of [tree, files.tmp]) fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(files.tree, { dir: tree });
  const orphan = async (cwd, program = 'sleep', args = ['60']) => {
    const code = `const c = require('node:child_process').spawn(${JSON.stringify(program)}, ${JSON.stringify(args)}, { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' }); console.log(c.pid); c.unref();`;
    const pid = Number((await run(process.execPath, ['-e', code], { env: w.env })).stdout);
    t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ } });
    return pid;
  };
  return { w, files, tree, orphan, of: (pid) => ({ pid, start: pidStart(pid) }) };
}
const pids = (list) => list.map(({ pid }) => pid).sort();
const NOW = Number.MAX_SAFE_INTEGER; // for tests that are not about time

test('what a lead has left ends, whether somebody wrote it down or not', async (t) => {
  const s = scene(t);
  const [codex, moved, inTree, inTmp, elsewhere] = [await s.orphan(s.w.dir), await s.orphan('/'), await s.orphan(s.tree), await s.orphan(s.files.tmp), await s.orphan(s.w.dir)];
  writeJsonAtomic(s.files.runner, { pid: 4_000_000, start: Date.now() - 60_000, codex: s.of(codex), children: [s.of(moved)] });
  const log = path.join(s.w.dir, 'a.log');
  const { ended, left } = await endAll(s.files, { until: NOW, say: logTo(log) });
  assert.deepEqual([pids(ended), left], [[codex, moved, inTree, inTmp].sort(), []]);
  assert.deepEqual([codex, moved, inTree, inTmp, elsewhere].map(isAlive), [false, false, false, false, true], 'gone by the time that it says so');
  const said = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(said.length, 4, 'and each one is named once');
  assert.ok(said.some((line) => line === `ended a leftover process: ${inTree} /bin/sleep in ${fs.realpathSync(s.tree)}`), said.join('\n'));
  assert.deepEqual(await endAll(s.files, { until: NOW }), { ended: [], left: [], unsure: null });
});

test('a lead can\'t write into the log of the operator with the names of its folders', async (t) => {
  const s = scene(t);
  const folder = path.join(fs.realpathSync(s.tree), 'red \u001b[31m\nand a line of its own');
  fs.mkdirSync(folder);
  await s.orphan(folder);
  // lsof writes such a name as text. On Linux it comes as it is.
  const deps = { ...processDeps, whereabouts: async (pids) => Object.fromEntries(Object.entries(await processDeps.whereabouts(pids)).map(([pid, seen]) => [pid, seen.cwd?.includes('/red ') ? { ...seen, cwd: folder } : seen])) };
  const said = [];
  await endAll(s.files, { until: NOW, say: (line) => said.push(line) }, deps);
  assert.equal(said.length, 1);
  assert.match(said[0], /sleep in \/.*\/red \[31m and a line of its own$/);
});

test('nothing has to be readable for it but the folders', async (t) => {
  const s = scene(t);
  const pid = await s.orphan(s.tree);
  fs.writeFileSync(s.files.runner, '{ oops');
  assert.deepEqual(pids((await endAll(s.files, { until: NOW })).ended), [pid]);
  assert.deepEqual(await endAll(paths(s.w.home).lead('never-started'), { until: NOW }), { ended: [], left: [], unsure: null });
});

test('a check that was cut short is ended as well, but never the one who calls', async (t) => {
  const s = scene(t);
  const [worker, server] = [await s.orphan('/'), await s.orphan(s.tree)];
  writeJsonAtomic(s.files.gate, { state: 'running', ...s.of(worker) });
  assert.deepEqual(pids((await endAll(s.files, { until: NOW })).ended), [worker, server].sort());
  writeJsonAtomic(s.files.gate, { state: 'done', ...s.of(await s.orphan('/')) });
  assert.deepEqual((await endAll(s.files, { until: NOW })).ended, [], 'that one had ended, and its pid is somebody else\'s by now');
  writeJsonAtomic(s.files.gate, { state: 'running', ...s.of(process.pid) });
  await endAll(s.files, { until: NOW });
  assert.ok(true, 'and we are still here');
});

test('what was started after the life of a lead is somebody else\'s, and whoever forgets to say when that was gets an error', async (t) => {
  const s = scene(t);
  writeJsonAtomic(s.files.runner, { pid: 4_000_000, start: Date.now() - 60_000, codex: null, children: [] });
  const early = await s.orphan(s.tree);
  await sleep(1100); // start times are whole seconds
  const until = Date.now();
  await sleep(1100);
  const late = await s.orphan(s.tree);
  assert.deepEqual(pids((await endAll(s.files, { until })).ended), [early]);
  assert.ok(isAlive(late));
  for (const forgotten of [undefined, {}, { until: undefined }, { until: NaN }]) await assert.rejects(endAll(s.files, forgotten), { code: 'E_BAD_ARGUMENT' });
  assert.ok(isAlive(late));
});

test('a lead lives until a minute after its last sign of life, and never longer than its task', () => {
  const MIN = 60_000;
  const files = paths(createWorld({ label: 'life' }).home).lead('a');
  const T = 1_800_000_000_000;
  const alive = new Map();
  const deps = { ...processDeps, now: () => T, isAlive: (pid) => alive.has(pid), pidStart: (pid) => alive.get(pid) ?? null };
  const life = (row = null) => endOfLife(files, row, deps) - T;
  writeJsonAtomic(files.runner, { pid: 1, start: 10, beat: T - 10 * MIN, codex: { pid: 2, start: 20 }, children: [{ pid: 3, start: 30 }] });
  assert.equal(life(), -9 * MIN);
  alive.set(3, 30);
  assert.equal(life(), -9 * MIN, 'a server that it has left running says nothing about the lead');
  for (const [pid, start] of [[1, 10], [2, 20]]) {
    alive.set(pid, start);
    assert.equal(life(), MIN, 'while its runner or its codex is there, it lives');
    alive.set(pid, 99_999);
    assert.equal(life(), -9 * MIN, 'the pid belongs to somebody else by now');
    alive.delete(pid);
  }
  writeJsonAtomic(files.gate, { state: 'running', pid: 4, start: 40, at: T - 5 * MIN });
  assert.equal(life(), -4 * MIN, 'its check came later, and was cut short');
  for (const status of ['done', 'failed', 'killed']) assert.equal(life({ status, finished_at: T - 7 * MIN }), -7 * MIN, 'it ended with a clean-up, so nothing that came later is its own');
  assert.equal(life({ status: 'killed', finished_at: T }), -4 * MIN, 'somebody has killed it just now, long after it had stopped working');
  assert.equal(life({ status: 'running', finished_at: null }), -4 * MIN);
  writeJsonAtomic(files.gate, { state: 'done', pid: 4, start: 40, at: T - 5 * MIN });
  assert.equal(life(), -5 * MIN, 'whatever ends in good order tidies up last');
  fs.rmSync(files.gate);
  for (const phase of ['ended', 'stopped']) {
    writeJsonAtomic(files.runner, { pid: 1, start: 10, beat: T - 10 * MIN, codex: null, children: [], phase });
    assert.equal(life(), -10 * MIN, phase);
  }
  fs.writeFileSync(files.runner, '{ oops');
  fs.utimesSync(files.runner, new Date(T - 3 * MIN), new Date(T - 3 * MIN));
  assert.equal(life(), -2 * MIN, 'when it can\'t be read, the time when it was written has to do');
  fs.rmSync(files.runner);
  assert.ok(life() < -1000 * MIN, 'nothing has ever lived here');
});

test('it looks again, because a program can start another one in that moment, and says what it could not end', async (t) => {
  const s = scene(t);
  const looks = [];
  let there = [31, 32];
  const row = (pid) => `${pid} 1 Tue Dec 22 10:00:00 2026 ${process.getuid()} node\n`;
  const deps = {
    ...processDeps, now: () => Date.parse('2026-12-22T10:01:00Z'), sleep: async (ms) => { looks.push(ms); }, pidStart: () => Date.parse('2026-12-22T10:00:00Z'),
    ps: async () => there.map(row).join(''), whereabouts: async (list) => Object.fromEntries(list.map((pid) => [pid, { cwd: fs.realpathSync(s.tree), program: '/usr/bin/node' }])),
    kill: (pid) => { there = there.filter((one) => one !== pid); if (pid === 31) there.push(33); },
  };
  const { ended, left } = await endAll(s.files, { until: NOW }, deps);
  assert.deepEqual([pids(ended), left, looks.length], [[31, 32, 33], [], 2]);
  there = [31];
  const said = [];
  const stuck = await endAll(s.files, { until: NOW, say: (line) => said.push(line) }, { ...deps, kill: () => {} });
  assert.deepEqual([pids(stuck.ended), pids(stuck.left)], [[], [31]], 'nobody may say then that it has stopped');
  assert.deepEqual(said, ['process 31 (/usr/bin/node) could not be ended']);
});

test('when nobody could look, nobody says that nothing is left; what is known ends all the same', async (t) => {
  const s = scene(t);
  const codex = await s.orphan('/');
  writeJsonAtomic(s.files.runner, { pid: 4_000_000, start: Date.now() - 60_000, codex: s.of(codex), children: [] });
  let failures = Infinity;
  const said = [];
  const deps = { ...processDeps, sleep: async () => {}, whereabouts: async (pids) => { if (failures > 0) { failures -= 1; throw new Error('lsof took too long'); } return processDeps.whereabouts(pids); } };
  const pid = await s.orphan(s.tree);
  const { left, unsure } = await endAll(s.files, { until: NOW, say: (line) => said.push(line) }, deps);
  assert.deepEqual([left, unsure, isAlive(codex), isAlive(pid)], [[], 'lsof took too long', false, true]);
  assert.match(said.at(-1), /nobody could look.*lsof took too long/);
  failures = 2;
  assert.deepEqual([(await endAll(s.files, { until: NOW }, deps)).unsure, isAlive(pid)], [null, false], 'and it tries again, because that may pass');
});

test('whoever calls it from inside the folder of a lead does not end himself, nor what is above him', async (t) => {
  const s = scene(t);
  // A shell that lost its terminal has no parent. The operator types `codex-soma kill` in it, inside the worktree.
  const note = path.join(s.w.dir, 'said');
  const script = `import { endAll } from ${JSON.stringify(path.resolve('lib/leftovers.mjs'))}; import { paths } from ${JSON.stringify(path.resolve('lib/paths.mjs'))};
    import fs from 'node:fs'; const { ended } = await endAll(paths(${JSON.stringify(s.w.home)}).lead('a'), { until: Date.now() }); fs.writeFileSync(${JSON.stringify(note)}, JSON.stringify(ended));`;
  fs.writeFileSync(path.join(s.w.dir, 'inside.mjs'), script);
  const shell = await s.orphan(s.tree, '/bin/sh', ['-c', `${process.execPath} ${path.join(s.w.dir, 'inside.mjs')}; echo $? > ${note}.code; sleep 60`]);
  for (let i = 0; i < 100 && !fs.existsSync(`${note}.code`); i += 1) await sleep(100);
  assert.deepEqual([fs.readFileSync(note, 'utf8'), fs.readFileSync(`${note}.code`, 'utf8').trim(), isAlive(shell)], ['[]', '0', true]);
});
