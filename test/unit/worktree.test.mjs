import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, isAlive, waitFor, world } from '../helpers.mjs';
import { run } from '../../lib/codex.mjs';
import { paths } from '../../lib/paths.mjs';
import { branchFacts, inspect, prepare, runSetup, writableRoots } from '../../lib/worktree.mjs';

let made = 0;
/** A repository and a prepared worktree for task `id`. */
async function setup({ sign = false, files } = {}) {
  made += 1;
  const repo = createRepo(world, { name: `repo${made}`, sign, ...(files && { files }) });
  const id = `cr-${made}`;
  const where = { repo: repo.dir, repoKey: `app${made}`, id, base: 'main', home: world.home };
  return { repo, id, where };
}
const inTree = (dir, ...args) => run('git', ['-C', dir, ...args], { env: world.env });
async function commit(dir, message, files = { 'work.txt': `${message}\n` }) {
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  await inTree(dir, 'add', '-A');
  const done = await inTree(dir, 'commit', '--quiet', '-m', message);
  assert.equal(done.code, 0, done.stderr);
}

test('prepare cuts soma/<id> from the local base branch, in the state root', async () => {
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  assert.equal(tree.dir, paths(world.home).worktree(where.repoKey, id));
  assert.equal(tree.branch, `soma/${id}`);
  assert.equal(tree.base_sha, repo.head);
  assert.equal(fs.readFileSync(path.join(tree.dir, 'README.md'), 'utf8'), '# fixture\n');
  assert.equal((await inTree(tree.dir, 'branch', '--show-current')).stdout.trim(), `soma/${id}`);
  assert.equal(tree.common, fs.realpathSync(path.join(repo.dir, '.git')));
  assert.ok(tree.gitdir.startsWith(`${tree.common}/worktrees/`), tree.gitdir);
  assert.deepEqual(await inspect(tree.dir), { gitdir: tree.gitdir, common: tree.common });
});

test('the git folder is asked for, not guessed: git renames a duplicate', async () => {
  const { repo, id, where } = await setup();
  repo.git('worktree', 'add', '--quiet', '-b', 'other', path.join(world.dir, `elsewhere${made}`, id));
  const tree = await prepare(where);
  assert.equal(path.basename(tree.gitdir), `${id}1`);
});

test('prepare refuses instead of reusing what another fleet or an earlier task left', async () => {
  const { repo, id, where } = await setup();
  repo.git('branch', `soma/${id}`);
  await assert.rejects(prepare(where), { code: 'E_BRANCH_EXISTS' });
  assert.ok(!fs.existsSync(paths(world.home).worktree(where.repoKey, id)), 'and leaves nothing behind');
  await assert.rejects(prepare({ ...where, id: 'fresh', base: 'develop' }), { code: 'E_BASE_MISSING', message: /local branch.*develop/ });
  await assert.rejects(prepare({ ...where, id: 'fresh', repo: world.tmp }), { code: 'E_NOT_A_REPO' });
  const dir = paths(world.home).worktree(where.repoKey, 'taken');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'x'), '');
  await assert.rejects(prepare({ ...where, id: 'taken' }), { code: 'E_DIR_EXISTS' });
});

test('prepare clears what it had begun before a crash, and nothing else', async () => {
  const { repo, id, where } = await setup();
  const begun = [];
  const again = { ...where, onBegin: (made) => begun.push(made) };
  // A crash can leave the branch alone, both, or, when it came during the clearing, only the folder.
  repo.git('branch', `soma/${id}`);
  await prepare({ ...again, begun: repo.head });
  await prepare({ ...again, begun: repo.head });
  repo.git('update-ref', '-d', `refs/heads/soma/${id}`);
  const tree = await prepare({ ...again, begun: repo.head });
  assert.ok(fs.existsSync(path.join(tree.dir, 'README.md')));
  assert.equal((await inTree(tree.dir, 'branch', '--show-current')).stdout.trim(), `soma/${id}`);
  assert.deepEqual(begun, Array(3).fill({ branch: `soma/${id}`, base_sha: repo.head }));

  await commit(tree.dir, 'work');
  await assert.rejects(prepare({ ...again, begun: repo.head }), { code: 'E_BRANCH_EXISTS' }, 'a branch with commits is never deleted');
  assert.equal(repo.git('log', '-1', '--format=%s', `soma/${id}`), 'work');
  assert.equal(begun.length, 3, 'what is refused was not begun');
});

test('a repository that keeps refs in a table is refused: the writable roots name ref files', async () => {
  const dir = path.join(world.dir, 'reftable');
  const made = await run('git', ['init', '--quiet', '--ref-format=reftable', '-b', 'main', dir], { env: world.env });
  if (made.code !== 0) return; // this git has no reftable
  await inTree(dir, 'commit', '--quiet', '--allow-empty', '-m', 'x');
  await assert.rejects(prepare({ repo: dir, repoKey: 'reftable', id: 'cr-r', base: 'main', home: world.home }), { code: 'E_REF_FORMAT' });
});

test("the repository's hooks don't run for our git commands", async () => {
  const { repo, where } = await setup();
  const note = path.join(world.dir, 'hook-ran');
  fs.mkdirSync(path.join(repo.dir, '.git/hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch ${note}\n`, { mode: 0o755 });
  await prepare(where);
  assert.ok(!fs.existsSync(note));
});

test('a lead may write its own ref and nothing beside it', () => {
  assert.deepEqual(writableRoots({ gitdir: '/m/.git/worktrees/cr-1', common: '/m/.git', branch: 'soma/cr-1' }), [
    '/m/.git/worktrees/cr-1', '/m/.git/objects', '/m/.git/refs/heads/soma/cr-1', '/m/.git/refs/heads/soma/cr-1.lock', '/m/.git/logs/refs/heads/soma/cr-1',
  ]);
});

// --------------------------------------------------------------------------------------------------------------- setup

const setupIn = (tree, id, command, extra = {}) => runSetup({ dir: tree.dir, command, log: paths(world.home).log(id), timeoutMs: 10_000, env: world.env, ...extra });

test('setup runs in the worktree, may leave ignored files, and its output is kept', async () => {
  const { id, where } = await setup({ files: { '.gitignore': 'node_modules/\n' } });
  const tree = await prepare(where);
  assert.deepEqual(await setupIn(tree, id, 'mkdir node_modules && pwd && echo oops >&2'), { ok: true });
  const log = fs.readFileSync(paths(world.home).log(id), 'utf8');
  assert.match(log, new RegExp(`${tree.dir}\\n`));
  assert.match(log, /oops/);
});

test('setup that fails, leaves changes or never ends is told apart', async () => {
  const { id, where } = await setup();
  const tree = await prepare(where);
  assert.deepEqual(await setupIn(tree, id, 'exit 3'), { ok: false, reason: 'exit', exit_code: 3, files: [] });
  assert.deepEqual(await setupIn(tree, id, 'echo x > "new file"; echo y >> README.md'), { ok: false, reason: 'dirty-tree', exit_code: 0, files: ['README.md', 'new file'] });
  const pidFile = path.join(world.dir, 'sleeper');
  const slow = await setupIn(tree, id, `sleep 300 & echo $! > ${pidFile}; wait`, { timeoutMs: 300 });
  assert.equal(slow.reason, 'timeout');
  await waitFor(() => !isAlive(Number(fs.readFileSync(pidFile, 'utf8'))), { timeout: 3000, what: 'the setup command to die with its shell' });
});

// --------------------------------------------------------------------------------------------------------------- facts

const facts = (repo, tree) => branchFacts({ repo: repo.dir, dir: tree.dir, branch: tree.branch, base_sha: tree.base_sha });

test('facts about a finished branch: how far ahead, signed, clean, no trailers', async () => {
  const { repo, where } = await setup({ sign: true });
  const tree = await prepare(where);
  assert.deepEqual(await facts(repo, tree), { head: repo.head, ahead: 0, dirty: [], signed: true, trailers: [], on_branch: true });
  await commit(tree.dir, 'feat: one');
  await commit(tree.dir, 'feat: two');
  const seen = await facts(repo, tree);
  assert.equal(seen.ahead, 2);
  assert.equal(seen.signed, true);
  assert.equal(seen.head, (await inTree(tree.dir, 'rev-parse', 'HEAD')).stdout.trim());
});

test('facts name every uncommitted file, but not ignored ones', async () => {
  const { repo, where } = await setup({ files: { '.gitignore': 'out/\n', 'a.txt': 'a\n', 'b.txt': 'b\n' } });
  const tree = await prepare(where);
  fs.mkdirSync(path.join(tree.dir, 'out'));
  fs.writeFileSync(path.join(tree.dir, 'out/x'), '');
  fs.writeFileSync(path.join(tree.dir, 'a.txt'), 'changed\n');
  fs.rmSync(path.join(tree.dir, 'b.txt'));
  fs.mkdirSync(path.join(tree.dir, 'new dir'));
  fs.writeFileSync(path.join(tree.dir, 'new dir/ü.txt'), '');
  assert.deepEqual((await facts(repo, tree)).dirty, ['a.txt', 'b.txt', 'new dir/ü.txt']);
});

test('facts find unsigned commits and trailers in any commit, in any case', async () => {
  const { repo, where } = await setup();
  const tree = await prepare(where);
  await commit(tree.dir, 'feat: one\n\nco-authored-by: Someone <a@b.c>');
  await commit(tree.dir, 'feat: two\n\nGenerated with a tool');
  await commit(tree.dir, 'docs: how co-authored-by lines work');
  const seen = await facts(repo, tree);
  assert.equal(seen.signed, false);
  assert.equal(seen.trailers.length, 2);
  assert.match(seen.trailers.join('\n'), /[0-9a-f]{7,}: co-authored-by: Someone[\s\S]*Generated with a tool/);
});

test('commits on a detached HEAD are not on the branch, and the facts say so', async () => {
  const { repo, where } = await setup();
  const tree = await prepare(where);
  await inTree(tree.dir, 'checkout', '--quiet', '--detach');
  await commit(tree.dir, 'feat: lost');
  const seen = await facts(repo, tree);
  assert.equal(seen.ahead, 0);
  assert.equal(seen.on_branch, false);
});
