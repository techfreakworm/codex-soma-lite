import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, isAlive, waitFor, world } from '../helpers.mjs';
import { run } from '../../lib/codex.mjs';
import { paths } from '../../lib/paths.mjs';
import { branchFacts, dirtyFiles, discard, lockedFiles, prepare, readTree, recordTree, restoreGitFolder, runSetup, signCommits, writableRoots } from '../../lib/worktree.mjs';

// A stand-in for `codex sandbox … -- command`. It runs the command without a sandbox, and notes that it was asked to.
const sandboxLog = path.join(world.dir, 'sandboxed');
const profileLog = path.join(world.dir, 'profiles');
fs.writeFileSync(path.join(world.bin, 'codex'), `#!${process.execPath}
const args = process.argv.slice(2); const at = args.indexOf('--');
require('node:fs').appendFileSync(${JSON.stringify(sandboxLog)}, args.slice(at + 1).join(' ') + '\\n');
require('node:fs').appendFileSync(${JSON.stringify(profileLog)}, args.slice(0, at).join(' ') + '\\n');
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
  const where = { gitdir: '/m/.git/worktrees/task-1', common: '/m/.git', branch: 'soma/task-1' };
  const roots = writableRoots(where);
  for (const name of [
    'worktrees/task-1/index', 'worktrees/task-1/index.lock', 'worktrees/task-1/HEAD.lock', 'worktrees/task-1/logs/HEAD', 'objects', 'refs/heads/soma/task-1', 'refs/heads/soma/task-1.lock', 'logs/refs/heads/soma/task-1',
    'packed-refs.lock', // without it git can't end a cherry-pick, and takes the next commits for a part of it
    ...['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG', 'MERGE_MSG.lock', 'SQUASH_MSG'].map((file) => `worktrees/task-1/${file}`), // to merge, to revert and to pick commits
  ]) assert.ok(roots.includes(`/m/.git/${name}`), name);
  // What is packed already is history that others may need, and no commit is ever written there.
  assert.deepEqual(lockedFiles(where).filter((file) => file.includes('/objects')), ['/m/.git/objects/pack', '/m/.git/objects/info']);
  // A root covers everything below it, so neither these files nor a folder above them may be on the list.
  assert.ok(!roots.includes('/m/.git/packed-refs'));
  for (const name of ['commondir', 'gitdir', 'config.worktree', 'HEAD', 'locked', 'info/attributes', 'hooks/post-commit', 'rebase-merge/git-rebase-todo']) {
    const file = `/m/.git/worktrees/task-1/${name}`;
    assert.ok(!roots.some((root) => file === root || file.startsWith(`${root}/`)), name);
  }
});

test('where the repository keeps files with Git LFS, a lead can write to its store, and so can the look at its files', async () => {
  const { where } = await setup();
  const tree = await prepare(where);
  const store = path.join(tree.common, 'lfs');
  assert.ok(!writableRoots(tree).includes(store), 'most repositories have none');
  fs.mkdirSync(store);
  assert.ok(writableRoots(tree).includes(store));
  fs.rmSync(profileLog, { force: true });
  await dirtyFiles(tree, SANDBOX); // git asks the filter about files that may have changed, and the filter writes there
  assert.match(fs.readFileSync(profileLog, 'utf8'), /\.git\/lfs"="write"/);
  fs.rmdirSync(store);
  fs.symlinkSync(world.dir, store);
  assert.ok(!writableRoots(tree).includes(store), 'codex refuses links, and then the lead could not do anything at all');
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

test('a worktree whose files name each other by relative paths is as git has made it', async () => {
  const { repo, where } = await setup();
  repo.git('config', 'worktree.useRelativePaths', 'true');
  const tree = await prepare(where);
  assert.match(fs.readFileSync(path.join(tree.dir, '.git'), 'utf8'), /^gitdir: \.\./, 'or this test tests nothing');
  assert.deepEqual(restoreGitFolder(tree), []);
  fs.writeFileSync(path.join(tree.dir, '.git'), 'gitdir: /somewhere/else\n');
  assert.deepEqual(restoreGitFolder(tree), ['.git']);
  assert.equal((await inTree(tree.dir, 'rev-parse', '--absolute-git-dir')).stdout.trim(), tree.gitdir);
});

test('what a lead puts in the place of a git file is removed, and nothing behind it is touched', async () => {
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  await commit(tree.dir, 'work');
  const precious = path.join(world.dir, `precious-${id}`);
  fs.writeFileSync(precious, 'mine');
  const replace = (file, by) => { fs.rmSync(file, { recursive: true, force: true }); by(file); };
  const link = (to) => (file) => fs.symlinkSync(to, file);
  replace(path.join(tree.gitdir, 'index'), link(path.join(tree.common, 'index')));
  replace(path.join(tree.gitdir, 'COMMIT_EDITMSG'), (file) => fs.mkdirSync(path.join(file, 'deep'), { recursive: true }));
  replace(path.join(tree.common, `logs/refs/heads/soma/${id}`), link(precious));
  fs.rmSync(path.join(tree.gitdir, 'ORIG_HEAD'));
  assert.equal((await run('mkfifo', [path.join(tree.gitdir, 'ORIG_HEAD')])).code, 0); // whoever opens one waits for ever
  const [index, work] = [fs.readFileSync(path.join(tree.common, 'index')), repo.git('rev-parse', `soma/${id}`)];
  assert.deepEqual(restoreGitFolder(tree).sort(), ['COMMIT_EDITMSG', 'ORIG_HEAD', 'index', `logs/refs/heads/soma/${id}`]);
  assert.deepEqual([fs.readFileSync(precious, 'utf8'), fs.readFileSync(path.join(tree.common, 'index'))], ['mine', index]);
  assert.equal(repo.git('rev-parse', `soma/${id}`), work);
  assert.deepEqual(restoreGitFolder(tree), []);
  await inTree(tree.dir, 'reset', '--quiet');
  await commit(tree.dir, 'and git works again', { 'more.txt': '' });
});

test('a branch that was replaced by a link becomes a branch again, at the commit it led to', async () => {
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  await commit(tree.dir, 'work');
  const work = repo.git('rev-parse', `soma/${id}`);
  repo.git('branch', 'feature', work);
  const ref = path.join(tree.common, `refs/heads/soma/${id}`);
  const link = (to) => { fs.rmSync(ref); fs.symlinkSync(to, ref); };
  link('../feature');
  assert.deepEqual(restoreGitFolder(tree), [`refs/heads/soma/${id}`]);
  assert.ok(fs.lstatSync(ref).isFile());
  await commit(tree.dir, 'more', { 'more.txt': '' });
  assert.deepEqual([repo.git('rev-parse', `soma/${id}~1`), repo.git('rev-parse', 'feature')], [work, work], 'only its own branch moves');
  for (const to of ['/dev/zero', path.join(repo.dir, 'README.md'), '/not/there']) { // no commit there, and one never ends
    link(to);
    assert.deepEqual(restoreGitFolder(tree), [`refs/heads/soma/${id}`]);
    assert.ok(!fs.existsSync(ref));
    fs.writeFileSync(ref, `${work}\n`);
  }
});

test('locks of a git that was killed are gone before the next turn, except for one that others use as well', async () => {
  const { id, where } = await setup();
  const tree = await prepare(where);
  const shared = path.join(tree.common, 'packed-refs.lock');
  for (const lock of [path.join(tree.gitdir, 'index.lock'), path.join(tree.gitdir, 'HEAD.lock'), path.join(tree.common, `refs/heads/soma/${id}.lock`), shared]) fs.writeFileSync(lock, '');
  assert.deepEqual(restoreGitFolder(tree), [], 'nothing that somebody has to hear of');
  await commit(tree.dir, 'work');
  assert.ok(fs.existsSync(shared), 'the git of the operator may hold it right now');
  fs.rmSync(shared);
  fs.symlinkSync('/somewhere', shared);
  assert.deepEqual(restoreGitFolder(tree), ['packed-refs.lock'], 'but no git makes a link');
});

test('a lead can go on committing when git has packed the refs of the repository', async () => {
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  const folder = path.join(tree.common, 'refs/heads/soma'); // a lead may write files in there, but not make the folder
  repo.git('pack-refs', '--all');
  assert.ok(!fs.existsSync(path.join(folder, id)) && fs.existsSync(folder), 'git removes a folder that has become empty, and the first turn may be a long one');
  fs.rmSync(folder, { recursive: true });
  assert.deepEqual([restoreGitFolder(tree), fs.existsSync(folder)], [[], true], 'should it be gone all the same, the next turn has it again');
  assert.equal(repo.git('for-each-ref', '--format=%(refname:short)', 'refs/heads/soma'), `soma/${id}`);
  assert.equal(repo.git('fsck'), '');
  await commit(tree.dir, 'work');

  const second = await prepare({ ...where, id: `${id}-b` });
  await discard(tree, { sandbox: SANDBOX });
  repo.git('pack-refs', '--all');
  assert.ok(fs.existsSync(folder), 'another lead still needs it');
  await discard(second, { sandbox: SANDBOX, alsoBranch: true });
  assert.ok(!fs.existsSync(folder), 'the last one leaves nothing behind');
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
  await assert.rejects(discard(tree, { sandbox: SANDBOX }), { code: 'E_UNSAVED', message: /not committed: left over/ });
  await assert.rejects(discard(tree, { sandbox: SANDBOX, alsoBranch: true }), { code: 'E_UNSAVED', message: /not committed: left over\n.*not in main: [0-9a-f]{7,} work\n.*--force/ });
  assert.ok(fs.existsSync(path.join(tree.dir, 'left over')), 'a refusal changes nothing');
  assert.deepEqual(branches(), ['main', `soma/${id}`]);
  await discard(tree, { sandbox: SANDBOX, ours: ['left over'] }); // our own check had made it
  assert.ok(!fs.existsSync(tree.dir) && !fs.existsSync(tree.gitdir));
  assert.deepEqual(branches(), ['main', `soma/${id}`]);

  const second = await setup();
  const merged = await prepare(second.where);
  await commit(merged.dir, 'work');
  second.repo.git('merge', '--quiet', `soma/${second.id}`);
  await discard(merged, { sandbox: SANDBOX, alsoBranch: true });
  assert.ok(!fs.existsSync(merged.dir));
  assert.equal(second.repo.git('branch', '--format=%(refname:short)').trim(), 'main');
});

test('what git ignores is named, and kept when it may be all that there is', async () => {
  const { where } = await setup();
  const tree = await prepare(where);
  const asked = [];
  const ignored = async (dirty) => { asked.push(dirty); return ['results/', 'red \u001b[31m.log']; };
  fs.writeFileSync(path.join(tree.dir, 'left over'), '');
  await assert.rejects(discard(tree, { sandbox: SANDBOX, ignored, precious: true }), (e) => {
    assert.deepEqual([e.code, e.message.split('\n').slice(1, 4)], ['E_UNSAVED', ['  not committed: left over', '  ignored by git: results/', '  ignored by git: red [31m.log']]);
    return true;
  });
  assert.deepEqual(asked, [['left over']], 'what git shows is not named twice');
  fs.rmSync(path.join(tree.dir, 'left over'));
  await assert.rejects(discard(tree, { sandbox: SANDBOX, precious: true, ignored: async () => { throw new Error('no such branch'); } }), { code: 'E_UNSAVED', message: /could not look.*no such branch/ });
  assert.deepEqual(await discard(tree, { sandbox: SANDBOX, ignored }), ['results/', 'red [31m.log'], 'of a task that is done it goes along');
  assert.ok(!fs.existsSync(tree.dir));
});

test('with force everything goes, also when nobody can look what there is', async () => {
  const { repo, where } = await setup();
  const tree = await prepare(where);
  await commit(tree.dir, 'work');
  fs.writeFileSync(path.join(tree.dir, 'left over'), '');
  const nowhere = { ...SANDBOX, env: { ...world.env, PATH: '/usr/bin:/bin' } }; // no codex there, so no sandbox to look in
  await assert.rejects(discard(tree, { sandbox: nowhere }), { code: 'E_UNSAVED', message: /could not look.*--force/s });
  await discard(tree, { force: true, alsoBranch: true });
  assert.deepEqual([fs.existsSync(tree.dir), repo.git('for-each-ref', '--format=%(refname:short)', 'refs/heads')], [false, 'main']);
});

test('what somebody removed by hand is no obstacle to cleaning up the rest', async () => {
  for (const byHand of [
    ({ repo, tree }) => repo.git('worktree', 'remove', '--force', tree.dir),
    ({ tree }) => fs.rmSync(tree.dir, { recursive: true }),
    ({ repo, tree }) => { fs.rmSync(tree.dir, { recursive: true }); repo.git('worktree', 'prune'); repo.git('branch', '-D', tree.branch); },
    ({ tree }) => fs.rmSync(path.dirname(tree.dir), { recursive: true }),
  ]) {
    const { repo, where } = await setup();
    const tree = await prepare(where);
    byHand({ repo, tree });
    assert.throws(() => restoreGitFolder(tree), { code: 'E_TREE', message: /is gone/ }, `${byHand}`);
    await discard(tree, { alsoBranch: true });
    assert.deepEqual([repo.git('for-each-ref', '--format=%(refname:short)', 'refs/heads'), fs.existsSync(tree.dir), fs.existsSync(tree.gitdir)], ['main', false, false], `${byHand}`);
  }
  // Its name in the git folder is free again, and may belong to somebody else by now.
  const { repo, id, where } = await setup();
  const tree = await prepare(where);
  repo.git('worktree', 'remove', '--force', tree.dir);
  const theirs = path.join(world.dir, `theirs-${id}`, id);
  repo.git('worktree', 'add', '--quiet', '-b', 'theirs', theirs);
  assert.ok(fs.existsSync(tree.gitdir), 'the same name, or this test tests nothing');
  assert.throws(() => restoreGitFolder(tree), { code: 'E_TREE' });
  await discard(tree, { alsoBranch: true });
  assert.equal((await inTree(theirs, 'status', '--porcelain')).code, 0);
});

test('a branch whose base is gone is only deleted when somebody insists', async () => {
  const { repo, id, where } = await setup();
  repo.git('branch', 'topic');
  const tree = await prepare({ ...where, base: 'topic' });
  repo.git('branch', '-D', 'topic');
  await assert.rejects(discard(tree, { sandbox: SANDBOX, alsoBranch: true }), { code: 'E_UNSAVED', message: /topic/ });
  assert.ok(fs.existsSync(tree.dir));
  await discard(tree, { alsoBranch: true, force: true });
  assert.equal(repo.git('for-each-ref', 'refs/heads/soma'), '', id);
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
  assert.deepEqual(await facts(repo, tree), { head: repo.head, fork: repo.head, ahead: 0, dirty: [], signed: true, wants_signature: true, trailers: [], on_branch: true, plain: true });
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
  const head = await signCommits(tree, before.head, SANDBOX);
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
  assert.deepEqual(shape(await signCommits(tree, both, SANDBOX)), old);
  assert.equal(repo.git('log', '--format=%G?', `main..soma/${id}`), 'G\nG\nG');
});

test('without a key that works, the branch stays as it is', async () => {
  const { repo, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  fs.rmSync(repo.signingKey);
  await assert.rejects(signCommits(tree, head, SANDBOX), { code: 'E_SIGN' });
  assert.equal((await facts(repo, tree)).head, head);
});

test('signing never follows a branch that has become a link', async () => {
  const { repo, id, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  repo.git('update-ref', 'refs/heads/other', head);
  fs.writeFileSync(path.join(tree.common, `refs/heads/soma/${id}`), 'ref: refs/heads/other\n');
  await assert.rejects(signCommits(tree, head, SANDBOX), { code: 'E_SIGN', message: /link/ });
  assert.equal(repo.git('rev-parse', 'other'), head, 'the other branch has not moved');
});

test('the branch is moved inside the sandbox, which may write nothing else in the repository', async () => {
  const { repo, id, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  for (const log of [sandboxLog, profileLog]) fs.rmSync(log, { force: true });
  await signCommits(tree, head, SANDBOX);
  assert.match(fs.readFileSync(sandboxLog, 'utf8'), new RegExp(`^git .*update-ref .*refs/heads/soma/${id} \\w+ \\w+\\n$`)); // a lead may have made its log a link to anywhere
  const writable = [...fs.readFileSync(profileLog, 'utf8').matchAll(/"([^"]+)"="write"/g)].map(([, file]) => file).filter((file) => file.startsWith(tree.common));
  assert.deepEqual(writable.map((file) => path.relative(tree.common, file)).sort(), [`logs/refs/heads/soma/${id}`, `refs/heads/soma/${id}`, `refs/heads/soma/${id}.lock`]);
});

test('commits that a lead took over from its base branch stay as they are, and nobody holds them against it', async () => {
  const { repo, id, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const theirs = async (name) => {
    fs.writeFileSync(path.join(repo.dir, name), '');
    repo.git('add', '-A');
    repo.git('-c', 'user.name=A Colleague', 'commit', '--quiet', '--no-gpg-sign', '-m', `feat: ${name}\n\nCo-authored-by: Bot <bot@example.invalid>`);
    return repo.git('rev-parse', 'HEAD');
  };
  const merged = await theirs('one');
  assert.equal((await inTree(tree.dir, 'merge', '--quiet', '--no-edit', 'main')).code, 0);
  await unsigned(tree, 'b', 'feat: b');
  // One that came by way of a remote, and is on no local branch.
  repo.git('checkout', '--quiet', '-b', 'aside');
  const fetched = await theirs('two');
  repo.git('checkout', '--quiet', 'main');
  repo.git('update-ref', 'refs/remotes/origin/main', fetched);
  repo.git('branch', '--quiet', '-D', 'aside');
  assert.equal((await inTree(tree.dir, 'merge', '--quiet', '--no-edit', 'origin/main')).code, 0);

  const before = await facts(repo, tree);
  assert.deepEqual([before.trailers, before.signed], [[], false]);
  assert.equal(before.fork, merged, 'from here on the commits of the lead can be made anew, without anything of main in them');
  await signCommits(tree, before.head, SANDBOX);
  const after = await facts(repo, tree);
  assert.deepEqual([after.trailers, after.signed], [[], true]);
  for (const sha of [merged, fetched]) assert.equal((await run('git', ['-C', repo.dir, 'merge-base', '--is-ancestor', sha, `soma/${id}`])).code, 0, 'the same commit, not a copy with our signature');
  assert.equal(repo.git('log', '--first-parent', '--format=%G?', `main..soma/${id}`), 'G\nG\nG\nG');
});

test('a branch that moved while we signed is not overwritten', async () => {
  const { repo, where } = await setup({ sign: true });
  const tree = await prepare(where);
  await unsigned(tree, 'a', 'feat: a');
  const { head } = await facts(repo, tree);
  await unsigned(tree, 'b', 'feat: b');
  await assert.rejects(signCommits(tree, head, SANDBOX), { code: 'E_SIGN' });
  assert.equal((await facts(repo, tree)).ahead, 2);
});
