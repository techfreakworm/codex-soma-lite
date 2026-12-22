import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CLI, createRepo, isAlive, sleep, waitFor, world } from '../helpers.mjs';
import { processDeps, run } from '../../lib/codex.mjs';
import { recordSetup } from '../../lib/aside.mjs';
import { DEFAULTS, loadConfig } from '../../lib/config.mjs';
import { enqueue, getRow, readFleet, updateFleet } from '../../lib/fleet.mjs';
import { readJson, writeJsonAtomic } from '../../lib/fsutil.mjs';
import { paths } from '../../lib/paths.mjs';
import { judgeGate, resolveVerify, runGate, runVerify } from '../../lib/verify.mjs';
import { prepare, recordTree } from '../../lib/worktree.mjs';

// A stand-in for `codex sandbox … -- command`: it records its arguments and runs the command, without any sandbox.
fs.writeFileSync(path.join(world.bin, 'codex'), `#!${process.execPath}
const { appendFileSync } = require('node:fs'); const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2); const at = args.indexOf('--');
appendFileSync(${JSON.stringify(path.join(world.dir, 'codex-calls'))}, JSON.stringify({ args: args.slice(0, at), tmp: process.env.TMPDIR, secret: process.env.SECRET ?? null }) + '\\n');
process.exit(spawnSync(args[at + 1], args.slice(at + 2), { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });
const OPEN = { closed: false, denied: [], git: [], readable: [], hosts: null };
const lastCall = () => JSON.parse(fs.readFileSync(path.join(world.dir, 'codex-calls'), 'utf8').trim().split('\n').at(-1));

test("the task's own command comes first, then the one the lead proposed", () => {
  assert.deepEqual(resolveVerify({ verify_hint: 'npm test', verify_command: 'true' }), { command: 'npm test', source: 'task' });
  assert.deepEqual(resolveVerify({ verify_hint: null, verify_command: 'make check' }), { command: 'make check', source: 'lead' });
  assert.deepEqual(resolveVerify({ verify_hint: null, verify_command: null }), { command: null, source: 'none' });
});

test('verify runs in the sandbox profile without /tmp, and reports how the command ended', async () => {
  process.env.SECRET = 'x';
  const at = { dir: world.dir, tmp: path.join(world.dir, 'lead-tmp'), timeoutMs: 10_000 };
  const good = await runVerify({ limits: OPEN, ...at, command: 'echo "it\'s fine"; echo warned >&2' });
  assert.deepEqual({ ...good, secs: 0 }, { status: 'pass', exit_code: 0, secs: 0, tail: "it's fine\nwarned" });
  const call = lastCall();
  delete process.env.SECRET;
  assert.deepEqual(call.args, ['sandbox', '-P', 'soma', '-c', 'permissions.soma={extends=":workspace",filesystem={":slash_tmp"="read"}}', '-C', world.dir]);
  assert.equal(call.tmp, at.tmp);
  assert.equal(call.secret, null);
  const bad = await runVerify({ limits: OPEN, ...at, command: 'seq 1 5000; exit 7' });
  assert.equal(bad.status, 'fail');
  assert.equal(bad.exit_code, 7);
  assert.ok(bad.tail.endsWith('4999\n5000') && bad.tail.length <= 1500, 'the end of the output is what matters');
  assert.deepEqual(await runVerify({ limits: OPEN, ...at, command: null }), { status: 'none', exit_code: null, secs: 0, tail: '' });
});

test('a verify command that hangs is ended with everything it started', async () => {
  const note = path.join(world.dir, 'verify.pid');
  const slow = await runVerify({ limits: OPEN, dir: world.dir, tmp: world.tmp, timeoutMs: 1000, command: `sleep 300 & echo $! > ${note}; wait` });
  assert.equal(slow.status, 'timeout');
  await waitFor(() => !isAlive(Number(fs.readFileSync(note, 'utf8'))), { timeout: 3000, what: 'the hung command to die' });
});

// --------------------------------------------------------------------------------------------------------------- judge

const FINE = { head: 'h', fork: '1a2b3c4', ahead: 1, dirty: [], signed: true, trailers: [], on_branch: true, plain: true };
const PASS = { status: 'pass', source: 'task', command: 'npm test', exit_code: 0, tail: '' };
const judge = (facts = {}, verify = {}, more = {}) => judgeGate({ branch: 'soma/a', facts: { ...FINE, ...facts }, verify: { ...PASS, ...verify }, config: DEFAULTS, ...more });

test('a finished branch passes, also when there was no command to run', () => {
  assert.deepEqual(judge(), { pass: true, reasons: [] });
  assert.equal(judge({}, { status: 'none', source: 'none', command: null }).pass, true);
});

test('every check fails on its own, and the reasons say what to do', () => {
  assert.match(judge({ ahead: 0 }).reasons.join(), /no commit on soma\/a/);
  assert.match(judge({ ahead: 0, on_branch: false }).reasons.join(), /not on soma\/a/);
  assert.match(judge({ dirty: ['a.txt', 'b c'] }).reasons.join(), /a\.txt[\s\S]*b c/);
  assert.match(judge({ trailers: ['abc: Co-authored-by: X'] }).reasons.join(), /abc: Co-authored-by: X/);
  assert.match(judge({ trailers: ['t'] }).reasons.join(), /git reset --soft 1a2b3c4\b/, 'a rebase would fail, and there is only one round');
  assert.match(judge({}, { status: 'fail', exit_code: 2, tail: '1 failing' }).reasons.join(), /npm test[\s\S]*exit code 2[\s\S]*1 failing/);
  assert.match(judge({}, { status: 'timeout', exit_code: null }).reasons.join(), /npm test[\s\S]*900 s/);
  assert.equal(judge({ ahead: 0, dirty: ['x'], trailers: ['t'] }, { status: 'fail' }).reasons.length, 4, 'all at once: there is one fix round');
});

test('however long the names and the output are, the reasons fit into one message', async () => {
  const fox = '🦊'.repeat(1000); // four bytes each, and a message may have 16000
  const verify = await runVerify({ limits: OPEN, dir: world.dir, command: `printf '${fox}'; echo the end; false`, tmp: path.join(world.dir, 'verify-tmp'), timeoutMs: 10_000 });
  assert.match(verify.tail, /the end$/);
  const many = Array.from({ length: 50 }, (_, i) => `${i} ${fox}`);
  const { reasons } = judge({ ahead: 0, dirty: many, trailers: many }, { ...verify, command: fox });
  assert.equal(reasons.length, 4);
  const size = Buffer.byteLength(reasons.join('\n'));
  assert.ok(size < 15_000, `${size} bytes`);
});

test('a branch that is a link is refused, whatever is behind it', () => {
  const { pass, reasons } = judge({ plain: false });
  assert.equal(pass, false);
  assert.match(reasons.join(), /soma\/a is only a link/);
});

test('trailers are allowed when the operator says so, and files our own verify left do not count', () => {
  assert.equal(judge({ trailers: ['x'] }, {}, { config: { ...DEFAULTS, forbid_trailers: false } }).pass, true);
  assert.equal(judge({ dirty: ['report.xml'] }, {}, { ignore: ['report.xml'] }).pass, true);
  assert.equal(judge({ dirty: ['report.xml', 'mine'] }, {}, { ignore: ['report.xml'] }).pass, false);
  assert.match(judge({ dirty: Array.from({ length: 40 }, (_, i) => `f${i}`) }).reasons.join(), /and 20 more/);
});

// -------------------------------------------------------------------------------------------------------------- worker

let made = 0;
/** A task in `completing` with a prepared worktree. */
async function completing({ verify_hint = null, sign = false } = {}) {
  made += 1;
  const id = `gate-${made}`;
  const repo = createRepo(world, { name: `gate-repo${made}`, sign });
  const settings = readJson(paths(world.home).config, { missing: { deny_read: false, repos: {} } });
  settings.repos[`app${made}`] = { path: repo.dir };
  writeJsonAtomic(paths(world.home).config, settings);
  const tree = await prepare({ repo: repo.dir, repoKey: `app${made}`, id, base: 'main', home: world.home });
  updateFleet(world.home, (fleet) => {
    enqueue(fleet, [{ id, title: 't', repo: `app${made}`, brief: 'b', verify_hint }], loadConfig(world.home).config, 1);
    Object.assign(getRow(fleet, id), { status: 'completing', worktree: tree.dir, branch: tree.branch, base_sha: tree.base_sha });
  });
  recordTree(world.home, id, tree);
  const git = (...args) => run('git', ['-C', tree.dir, ...args]);
  const gate = () => readJson(paths(world.home).lead(id).gate);
  return { id, repo, tree, git, gate, work: async (name) => { fs.writeFileSync(path.join(tree.dir, name), 'x\n'); await git('add', name); await git('commit', '-qm', `feat: ${name}`); } };
}

test('the worker writes its verdict and leaves the row alone', async () => {
  const task = await completing({ verify_hint: 'test -f one.txt' });
  await task.work('one.txt');
  updateFleet(world.home, (fleet) => { getRow(fleet, task.id).launched_at = 77; });
  await runGate({ home: world.home, id: task.id });
  const verdict = task.gate();
  assert.equal(verdict.state, 'done');
  assert.equal(verdict.launched_at, 77, 'it says which launch of the lead it is about');
  assert.equal(verdict.round, 1);
  assert.equal(verdict.pass, true);
  assert.deepEqual([verdict.verify.status, verdict.verify.source], ['pass', 'task']);
  assert.equal(verdict.facts.ahead, 1);
  assert.equal(getRow(readFleet(world.home), task.id).status, 'completing');
});

test('files a verify run leaves behind do not fail the round after it', async () => {
  const task = await completing({ verify_hint: 'echo x > report.xml; test -f fixed.txt' });
  await task.work('one.txt');
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().reasons.length, 1, 'only the command failed');
  updateFleet(world.home, (fleet) => { getRow(fleet, task.id).gate_rounds = 1; });
  await task.work('fixed.txt');
  await runGate({ home: world.home, id: task.id });
  assert.deepEqual(task.gate().reasons, []);
  assert.equal(task.gate().round, 2);
});

test('a check that something else ended is not a failure of the lead', async () => {
  const task = await completing({ verify_hint: 'kill -9 $PPID' }); // which is codex, outside the sandbox
  await task.work('one.txt');
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().state, 'error');
  assert.match(task.gate().message, /SIGKILL/);
});

test('a check does not count what only lies there, says so, and leaves the lead everything', async () => {
  const task = await completing({ verify_hint: 'cat node_modules/dep && cat build/result' });
  fs.writeFileSync(path.join(task.tree.dir, '.gitignore'), 'build/\nnode_modules/\n');
  await task.git('add', '.');
  await task.git('commit', '-qm', 'feat: ignore');
  for (const dir of ['node_modules', 'build']) fs.mkdirSync(path.join(task.tree.dir, dir));
  fs.writeFileSync(path.join(task.tree.dir, 'node_modules/dep'), 'from setup\n');
  await recordSetup(task.tree, paths(world.home).lead(task.id).setupFiles);
  fs.writeFileSync(path.join(task.tree.dir, 'build/result'), 'made by hand\n');
  await runGate({ home: world.home, id: task.id });
  const { pass, reasons, verify } = task.gate();
  assert.deepEqual([pass, verify.status, reasons.length], [false, 'fail', 1], reasons.join());
  assert.match(reasons[0], /from setup[\s\S]*ran without[\s\S]*\n {2}build\/result$/, 'the lead has to know why it works for the lead and not here');
  assert.equal(fs.readFileSync(path.join(task.tree.dir, 'build/result'), 'utf8'), 'made by hand\n');
  await task.git('add', '-f', 'build/result');
  await task.git('commit', '-qm', 'feat: result');
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().pass, true);
});

test('what setup has made is there for a check, whoever has changed it since, and the verdict says so', async () => {
  const task = await completing({ verify_hint: 'test -f local.db && echo run >> local.db && test -f two.txt' }); // tests that write to their database
  const git = (...args) => run('git', ['-C', task.tree.dir, ...args]);
  fs.writeFileSync(path.join(task.tree.dir, '.gitignore'), 'local.db\n');
  await git('add', '.gitignore');
  await task.work('one.txt');
  fs.writeFileSync(path.join(task.tree.dir, 'local.db'), 'fresh\n');
  await recordSetup(task.tree, paths(world.home).lead(task.id).setupFiles);
  await runGate({ home: world.home, id: task.id });
  assert.deepEqual([task.gate().pass, task.gate().verify.exit_code, task.gate().verify.setup_changed], [false, 1, undefined], 'the first check finds it as setup made it');
  updateFleet(world.home, (fleet) => { getRow(fleet, task.id).gate_rounds = 1; });
  await task.work('two.txt');
  await runGate({ home: world.home, id: task.id });
  assert.deepEqual([task.gate().pass, task.gate().verify.setup_changed], [true, 1], 'the second one as the first has left it');
});

test('a check first puts back what an earlier one, which was killed, had moved', async () => {
  const seen = path.join(world.dir, 'seen');
  const task = await completing({ verify_hint: `ls > ${seen}` });
  const { aside } = paths(world.home).lead(task.id);
  fs.writeFileSync(path.join(task.tree.dir, '.gitignore'), '*.log\n');
  await run('git', ['-C', task.tree.dir, 'add', '.gitignore']);
  await task.work('one.txt');
  fs.mkdirSync(path.join(aside, 'files'), { recursive: true });
  fs.writeFileSync(path.join(aside, 'files/earlier.log'), 'mine\n');
  fs.writeFileSync(path.join(aside, 'list'), ['.', '1', 'earlier.log'].map((part) => `${part}\0`).join(''));
  fs.writeFileSync(path.join(task.tree.dir, 'later.log'), 'mine too\n');
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().pass, true);
  assert.doesNotMatch(fs.readFileSync(seen, 'utf8'), /\.log/);
  assert.deepEqual(['earlier.log', 'later.log'].map((name) => fs.readFileSync(path.join(task.tree.dir, name), 'utf8')), ['mine\n', 'mine too\n'], 'or the list of this check would have taken the place of the other one');
});

test('checks that are interrupted count for nothing', async () => {
  const note = path.join(world.dir, 'check.pid');
  const task = await completing({ verify_hint: `[ -e ${note} ] || { echo $$ > ${note}; sleep 60; }` });
  await task.work('one.txt');
  fs.appendFileSync(path.join(task.tree.common, 'info/exclude'), '*.log\n');
  fs.writeFileSync(path.join(task.tree.dir, 'by-hand.log'), '');
  writeJsonAtomic(paths(world.home).lead(task.id).gate, { state: 'starting', round: 1, launched_at: null, tries: 2, at: 1 });
  const stop = new AbortController();
  const running = runGate({ home: world.home, id: task.id, signal: stop.signal });
  const command = await waitFor(() => fs.existsSync(note) && Number(fs.readFileSync(note, 'utf8')), { what: 'the check' });
  assert.ok(!fs.existsSync(path.join(task.tree.dir, 'by-hand.log')));
  stop.abort();
  await running;
  assert.ok(fs.existsSync(path.join(task.tree.dir, 'by-hand.log')), 'and it has put everything back');
  assert.deepEqual([task.gate().state, task.gate().tries, isAlive(command)], ['stopped', 1, false], 'it was not the third try, but none');
  const { halt } = paths(world.home);
  writeJsonAtomic(halt, {});
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().state, 'stopped', 'one that is started into a halted fleet does nothing');
  fs.rmSync(halt);
  await runGate({ home: world.home, id: task.id });
  assert.deepEqual([task.gate().state, task.gate().pass], ['done', true]);
});

test('a branch that passes is signed when the operator signs, and only then', async () => {
  const task = await completing({ verify_hint: 'test -f two.txt', sign: true });
  const commit = async (name) => { fs.writeFileSync(path.join(task.tree.dir, name), 'x\n'); await task.git('add', name); await task.git('commit', '--no-gpg-sign', '-qm', `feat: ${name}`); };
  await commit('one.txt');
  const old = (await task.git('rev-parse', 'HEAD')).stdout.trim();
  await runGate({ home: world.home, id: task.id });
  assert.deepEqual([task.gate().pass, task.gate().facts.head, task.gate().facts.signed], [false, old, false], 'what has to be done again is not signed');
  await commit('two.txt');
  await runGate({ home: world.home, id: task.id });
  const { pass, facts } = task.gate();
  assert.deepEqual([pass, facts.signed, facts.ahead], [true, true, 2]);
  assert.equal(facts.head, (await task.git('rev-parse', 'HEAD')).stdout.trim());
  assert.equal((await task.git('status', '--porcelain')).stdout, '');
});

test('a task whose commits could not be signed is done, and says so', async () => {
  const task = await completing({ sign: true });
  await task.git('commit', '--no-gpg-sign', '--allow-empty', '-qm', 'feat: x');
  fs.rmSync(task.repo.signingKey);
  await runGate({ home: world.home, id: task.id });
  const { pass, facts } = task.gate();
  assert.deepEqual([pass, facts.signed], [true, false]);
  assert.match(facts.sign_error, /sign/);
});

test('the check puts the git folder back before anything looks at it', async () => {
  const task = await completing({ verify_hint: 'true' });
  await task.work('one.txt');
  fs.writeFileSync(path.join(task.tree.gitdir, 'commondir'), '/nowhere\n');
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().state, 'done', task.gate().message);
  assert.equal(fs.readFileSync(path.join(task.tree.gitdir, 'commondir'), 'utf8'), '../..\n');
});

test('a check that is cut short takes along the server that it had started', async () => {
  const note = path.join(world.dir, 'server.pid');
  const server = `${process.execPath} -e 'const c = require("child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" }); require("fs").writeFileSync("${note}", String(c.pid)); c.unref()'`;
  const task = await completing({ verify_hint: `${server}; sleep 60` });
  await task.work('one.txt');
  const stop = new AbortController();
  const running = runGate({ home: world.home, id: task.id, signal: stop.signal });
  const pid = await waitFor(() => fs.existsSync(note) && Number(fs.readFileSync(note, 'utf8')), { what: 'the server' });
  await sleep(300); // its parent has to be gone
  stop.abort();
  await running;
  assert.equal(task.gate().state, 'stopped');
  await waitFor(() => !isAlive(pid), { timeout: 2000, what: 'the server to be ended' });
});

test('a long check shows now and then that it lives', async () => {
  const task = await completing({ verify_hint: 'sleep 1.5' });
  await task.work('one.txt');
  let slept = 0;
  const running = runGate({ home: world.home, id: task.id, deps: { ...processDeps, now: () => Date.now() + slept } });
  await waitFor(() => fs.existsSync(paths(world.home).lead(task.id).gate) && task.gate().state === 'running', { what: 'the check' });
  slept = 600_000;
  await waitFor(() => task.gate().state === 'running' && task.gate().at > Date.now() + 500_000, { timeout: 1400, what: 'a new sign of life' });
  await running;
  assert.deepEqual([task.gate().state, task.gate().pass], ['done', true]);
});

test('one task has one check at a time: a second worker leaves everything to the first', async () => {
  const twice = path.join(world.dir, 'twice');
  const task = await completing({ verify_hint: `echo x >> ${twice}; sleep 1` });
  await task.work('one.txt');
  const first = runGate({ home: world.home, id: task.id });
  await waitFor(() => fs.existsSync(twice), { what: 'the first check' });
  const worker = await run(process.execPath, [CLI, 'gate', task.id], { env: { ...world.env, CODEX_SOMA_HOME: world.home } });
  assert.deepEqual([worker.code, task.gate().state, task.gate().pid], [0, 'running', process.pid], worker.stderr);
  await first;
  assert.deepEqual([task.gate().pass, fs.readFileSync(twice, 'utf8')], [true, 'x\n']);
});

test('without its repository in the settings nobody knows the limits of a lead, so nothing is run', async () => {
  const note = path.join(world.dir, 'ran-anyway');
  const task = await completing({ verify_hint: `touch ${note}` });
  await task.work('one.txt');
  const settings = readJson(paths(world.home).config);
  const { [`app${made}`]: gone, ...repos } = settings.repos;
  writeJsonAtomic(paths(world.home).config, { ...settings, repos: { ...repos, renamed: gone } });
  await runGate({ home: world.home, id: task.id });
  assert.deepEqual([task.gate().state, fs.existsSync(note)], ['error', false]);
  assert.match(task.gate().message, new RegExp(`no repository "app${made}"`));
});

test('a gate that cannot run says why instead of vanishing', async () => {
  const task = await completing();
  fs.rmSync(task.tree.dir, { recursive: true });
  await runGate({ home: world.home, id: task.id });
  assert.equal(task.gate().state, 'error');
  assert.match(task.gate().message, /worktree .* is gone/);
});

test('a row that is no longer completing has nothing to check', async () => {
  const task = await completing();
  updateFleet(world.home, (fleet) => { getRow(fleet, task.id).status = 'killed'; });
  assert.equal(await runGate({ home: world.home, id: task.id }), null);
  assert.equal(fs.existsSync(paths(world.home).lead(task.id).gate), false);
});
