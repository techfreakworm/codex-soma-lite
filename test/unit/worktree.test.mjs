import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, isAlive, waitFor, world } from '../helpers.mjs';
import { run } from '../../lib/codex.mjs';
import { paths } from '../../lib/paths.mjs';
import { branchFacts, dirtyFiles, discard, prepare, readTree, recordTree, restoreGitFolder, runSetup, signCommits, writableRoots } from '../../lib/worktree.mjs';

// A stand-in for `codex sandbox … -- command`. It runs the command without a sandbox, and notes that it was asked to.
const sandboxLog = path.join(world.dir, 'sandboxed');
fs.writeFileSync(path.join(world.bin, 'codex'), `#!${process.execPath}
const args = process.argv.slice(2); const at = args.indexOf('--');
require('node:fs').appendFileSync(${JSON.stringify(sandboxLog)}, args.slice(at + 1).join(' ') + '\\n');
process.exit(require('node:child_process').spawnSync(args[at + 1], args.slice(at + 2), { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });
const SANDBOX = { tmp: path.join(world.dir, 'sandbox-tmp'), env: world.env, limits: { closed: false, denied: [], git: [], readable: [], hosts: null } };

let made = 0;
/** A repository and a prepared worktree for task `id`. */
async function setup({ sign = false, files } = {}) {
  made += 1;
  const repo = createRepo(world, { name: `repo${made}`, sign, ...(files && { files }) });
  const id = `task-${made}`;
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
  assert.deepEqual(tree.files, { commondir: '../..\n', gitdir: `${tree.dir}/.git\n`, 'config.worktree': null });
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
  await assert.rejects(prepare({ repo: dir, repoKey: 'reftable', id: 'task-r', base: 'main', home: world.home }), { code: 'E_REF_FORMAT' });
});

test("the repository's hooks don't run for our git commands", async () => {
  const { repo, where } = await setup();
  const note = path.join(world.dir, 'hook-ran');
  fs.mkdirSync(path.join(repo.dir, '.git/hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo.dir, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch ${note}\n`, { mode: 0o755 });
  await prepare(where);
  assert.ok(!fs.existsSync(note));
});

test('a lead may write its own ref and what a commit needs, but no file that says where git looks', () => {
  const roots = writableRoots({ gitdir: '/m/.git/worktrees/task-1', common: '/m/.git', branch: 'soma/task-1' });
  for (const name of ['worktrees/task-1/index', 'worktrees/task-1/index.lock', 'worktrees/task-1/HEAD.lock', 'worktrees/task-1/logs/HEAD', 'objects', 'refs/heads/soma/task-1', 'refs/heads/soma/task-1.lock', 'logs/refs/heads/soma/task-1']) {
    assert.ok(roots.includes(`/m/.git/${name}`), name);
  }
  // A root covers everything below it, so neither these files nor a folder above them may be on the list.
  for (const name of ['commondir', 'gitdir', 'config.worktree', 'HEAD', 'locked', 'info/attributes', 'hooks/post-commit', 'rebase-merge/git-rebase-todo']) {
    const file = `/m/.git/worktrees/task-1/${name}`;
    assert.ok(!roots.some((root) => file === root || file.startsWith(`${root}/`)), name);
  }
});

// ------------------------------------------------------------------------------------- a git folder that was tampered with

/** Point the worktree at a shared folder of its own, whose settings would start a program for every changed file. */
function tamper(tree) {
  const own = path.join(tree.dir, 'own');
  const ran = path.join(world.dir, `ran-${path.basename(tree.dir)}`);
  fs.cpSync(tree.common, own, { recursive: true });
  fs.appendFileSync(path.join(own, 'config'), `[filter "x"]\n\tclean = touch ${ran}; cat\n`);
  fs.writeFileSync(path.join(tree.dir, '.gitattributes'), '* filter=x\n');
  fs.writeFileSync(path.join(tree.dir, 'README.md'), '# FIXTURE\n'); // of the same size, or git need not look inside
  fs.writeFileSync(path.join(tree.gitdir, 'commondir'), `${own}\n`);
  return { ran: () => fs.existsSync(ran) };
}

test('our git commands go where the record says, not where the worktree says', async () => {
  const { where } = await setup();
  const tree = await prepare(where);
  const planted = tamper(tree);
  await inTree(tree.dir, 'status', '--porcelain');
  assert.ok(planted.ran(), 'plain git falls for it, so this test tests something');
  const fresh = await setup();
  const other = await prepare(fresh.where);
  const trap = tamper(other);
  assert.ok((await dirtyFiles(other, { untouched: true })).includes('README.md'));
  assert.ok((await branchFacts(other, SANDBOX)).dirty.includes('README.md'));
  assert.ok(!trap.ran());
});

test('after a lead has worked, git looks at its files inside the sandbox only', async () => {
  const { where } = await setup();
  const tree = await prepare(where);
  fs.rmSync(sandboxLog, { force: true });
  await dirtyFiles(tree, { untouched: true });
  assert.ok(!fs.existsSync(sandboxLog));
  await branchFacts(tree, SANDBOX);
  assert.match(fs.readFileSync(sandboxLog, 'utf8'), /^git .*status --porcelain/);
  await assert.rejects(dirtyFiles(tree), 'nobody gets the unsafe way by leaving something out');
});

test('the git folder is put back as it was, without following a link', async () => {
  const { where } = await setup();
  const tree = await prepare(where);
  assert.deepEqual(restoreGitFolder(tree), [], 'nothing to do');
  const precious = path.join(world.dir, 'precious');
  fs.writeFileSync(precious, 'mine');
  const at = (name) => path.join(tree.gitdir, name);
  fs.rmSync(at('commondir'));
  fs.symlinkSync(precious, at('commondir'));
  fs.rmSync(at('gitdir'));
  fs.mkdirSync(path.join(at('gitdir'), 'deep'), { recursive: true });
  fs.writeFileSync(at('config.worktree'), '[core]\n');
  assert.deepEqual(restoreGitFolder(tree).sort(), ['commondir', 'config.worktree', 'gitdir']);
  assert.equal(fs.readFileSync(precious, 'utf8'), 'mine');
  assert.ok(fs.lstatSync(at('commondir')).isFile());
  assert.equal(fs.readFileSync(at('commondir'), 'utf8'), '../..\n');
  assert.equal(fs.readFileSync(at('gitdir'), 'utf8'), `${tree.dir}/.git\n`);
  assert.ok(!fs.existsSync(at('config.worktree')));
  fs.writeFileSync(path.join(tree.dir, '.git'), 'gitdir: /somewhere/else\n');
  assert.deepEqual(restoreGitFolder(tree), ['.git']);
  assert.equal((await inTree(tree.dir, 'rev-parse', '--absolute-git-dir')).stdout.trim(), tree.gitdir);
});

test('what is known about a worktree is written down where a lead cannot reach it', async () => {
  const { id, where } = await setup();
  const tree = await prepare(where);
  assert.throws(() => readTree(world.home, id), { code: 'E_TREE' });
  recordTree(world.home, id, tree);
  assert.deepEqual(readTree(world.home, id), tree);
});

test('a branch that points at another one is not a branch of its own', async () => {
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  assert.equal((await branchFacts(tree, SANDBOX)).plain, true);
  const ref = path.join(tree.common, `refs/heads/soma/${id}`);
  fs.writeFileSync(ref, 'ref: refs/heads/main\n');
  assert.equal((await branchFacts(tree, SANDBOX)).plain, false);
  await assert.rejects(discard(tree, { alsoBranch: true, force: true }), { code: 'E_BRANCH_FORGED' });
  assert.equal(repo.git('rev-parse', 'main'), repo.head, 'and main is still there');
  fs.rmSync(ref);
  fs.symlinkSync('../main', ref);
  assert.equal((await branchFacts(tree, SANDBOX)).plain, false);
});

test('a finished worktree is removed, and its branch only when asked and merged', async () => {
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  await commit(tree.dir, 'work');
  fs.writeFileSync(path.join(tree.dir, 'left over'), '');
  const branches = () => repo.git('branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();
  await assert.rejects(discard(tree, { alsoBranch: true }), { code: 'E_NOT_MERGED', message: /1 commit/ });
  assert.ok(fs.existsSync(tree.dir), 'a refusal changes nothing');
  await discard(tree);
  assert.ok(!fs.existsSync(tree.dir) && !fs.existsSync(tree.gitdir));
  assert.deepEqual(branches(), ['main', `soma/${id}`]);

  const second = await setup();
  const merged = await prepare(second.where);
  await commit(merged.dir, 'work');
  second.repo.git('merge', '--quiet', `soma/${second.id}`);
  await discard(merged, { alsoBranch: true });
  assert.equal(second.repo.git('branch', '--format=%(refname:short)').trim(), 'main');
});

// --------------------------------------------------------------------------------------------------------------- setup

const setupIn = (tree, id, command, extra = {}) => runSetup({ tree, command, log: paths(world.home).log(id), timeoutMs: 10_000, env: world.env, ...extra });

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

const facts = (repo, tree) => branchFacts(tree, SANDBOX);

test('facts about a finished branch: how far ahead, signed, clean, no trailers', async () => {
  const { repo, where } = await setup({ sign: true });
  const tree = await prepare(where);
  assert.deepEqual(await facts(repo, tree), { head: repo.head, ahead: 0, dirty: [], signed: true, wants_signature: true, trailers: [], on_branch: true, plain: true });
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

// ------------------------------------------------------------------------------------------------------------- signing

/** One commit without a signature, the way a lead makes it. `extra` goes into git's environment. */
async function unsigned(tree, name, message, extra = {}) {
  fs.writeFileSync(path.join(tree.dir, name), `${name}\n`);
  fs.writeFileSync(path.join(world.dir, 'message'), message);
  await inTree(tree.dir, 'add', '-A');
  const done = await run('git', ['-C', tree.dir, 'commit', '--quiet', '--no-gpg-sign', '--cleanup=verbatim', '-F', path.join(world.dir, 'message')], { env: { ...world.env, ...extra } });
  assert.equal(done.code, 0, done.stderr);
}
const ALL_BUT_THE_SIGNATURE = '--format=%T%x00%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd%x00%B';

test('commits are signed for the lead, and nothing else about them changes', async () => {
  const { repo, id, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: Zoë  \n\n  indented, blanks at the end   \n\n\nno newline at the end', { GIT_AUTHOR_NAME: 'Ann Ön', GIT_AUTHOR_DATE: '1700000000 +0530', GIT_COMMITTER_DATE: '1700000100 -0800' });
  await unsigned(tree, 'b', 'feat: two');
  const before = await facts(repo, tree);
  assert.deepEqual([before.signed, before.wants_signature], [false, true]);
  const look = () => repo.git('log', '--date=raw', ALL_BUT_THE_SIGNATURE, `main..soma/${id}`);
  const old = look();
  const head = await signCommits(tree, before.head);
  const after = await facts(repo, tree);
  assert.deepEqual([after.head, after.ahead, after.signed, after.dirty], [head, 2, true, []]);
  assert.notEqual(head, before.head);
  assert.equal(look(), old);
  assert.equal(repo.git('log', '--format=%G?', `main..soma/${id}`), 'G\nG');
  assert.equal(repo.git('rev-parse', 'main'), repo.head);
});

test('a history that is not a line keeps its shape', async () => {
  const { repo, id, where } = await setup({ sign: true });
  const tree = await prepare(where);
  const tip = (parents, message) => repo.git('commit-tree', '--no-gpg-sign', `${repo.head}^{tree}`, ...parents.flatMap((sha) => ['-p', sha]), '-m', message);
  const [one, two] = [tip([repo.head], 'one'), tip([repo.head], 'two')];
  const both = tip([one, two], 'both');
  repo.git('update-ref', `refs/heads/soma/${id}`, both);
  const shape = (sha) => repo.git('log', '--format=%s:%p', '--topo-order', `main..${sha}`).split('\n').map((line) => `${line.split(':')[0]} has ${line.split(' ').length} parent(s)`);
  const old = shape(both);
  assert.deepEqual(shape(await signCommits(tree, both)), old);
  assert.equal(repo.git('log', '--format=%G?', `main..soma/${id}`), 'G\nG\nG');
});

test('without a key that works, the branch stays as it is', async () => {
  const { repo, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  fs.rmSync(repo.signingKey);
  await assert.rejects(signCommits(tree, head), { code: 'E_SIGN' });
  assert.equal((await facts(repo, tree)).head, head);
});

test('signing never follows a branch that has become a link', async () => {
  const { repo, id, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  repo.git('update-ref', 'refs/heads/other', head);
  fs.writeFileSync(path.join(tree.common, `refs/heads/soma/${id}`), 'ref: refs/heads/other\n');
  await assert.rejects(signCommits(tree, head), { code: 'E_SIGN', message: /link/ });
  assert.equal(repo.git('rev-parse', 'other'), head, 'the other branch has not moved');
});

test('a branch that moved while we signed is not overwritten', async () => {
  const { repo, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  await unsigned(tree, 'b', 'feat: b');
  await assert.rejects(signCommits(tree, head), { code: 'E_SIGN' });
  assert.equal((await facts(repo, tree)).ahead, 2);
});
