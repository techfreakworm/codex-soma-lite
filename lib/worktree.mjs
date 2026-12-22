// A lead's worktree and branch: making them, running the repository's setup in them, judging what is on them, and removing
// them again.
//
// Git does what a repository's settings say, and it finds the settings through files in the worktree's git folder. A lead
// runs programs of its own in a sandbox; we don't. So where the folders are is written down before a lead starts, and
// after that nothing here asks the worktree for it.
import { execFile } from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { plain, run } from './codex.mjs';
import { readJson, withLock, writeJsonAtomic } from './fsutil.mjs';
import { SomaError, paths } from './paths.mjs';
import { errorIn, runSandboxed } from './sandbox.mjs';

const QUIET = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
const ALWAYS = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

function git(args, { cwd, env = {}, timeoutMs = 60_000, signal } = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return run('git', [...QUIET, ...args], { cwd, env: { ...inherited, ...ALWAYS, ...env }, timeoutMs, signal, group: Boolean(signal) });
}

/** What git printed, or an error that quotes it. `answer` is what `run` resolved with. */
function printed(answer, args) {
  if (answer.code !== 0) throw new SomaError('E_GIT', `git ${args[0]} failed: ${answer.stderr.trim() || (answer.timedOut ? 'it took too long' : `exit ${answer.code}`)}`);
  return answer.stdout.trimEnd();
}

/** Git in the operator's repository, whose settings no lead can change. `where` is a folder in it. */
const askIn = async (where, ...args) => printed(await git(args, { cwd: where }), args);
const holdsIn = async (where, ...args) => (await git(args, { cwd: where })).code === 0;

/** The same, for a worktree we know: its shared folder is the operator's repository. */
const askHome = async ({ common }, ...args) => printed(await git(args, { env: { GIT_DIR: common } }), args);
const holdsHome = async ({ common }, ...args) => (await git(args, { env: { GIT_DIR: common } })).code === 0;

/** The same as bytes, in and out, and whole however much it is: a commit message need not be valid text. */
function askBytes({ common }, args, { input = '', env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const child = execFile('git', [...QUIET, ...args], { encoding: 'buffer', timeout: 60_000, maxBuffer: 1024 ** 3, env: { ...inherited, ...ALWAYS, GIT_DIR: common, ...env } }, (e, out, err) => {
      if (e) reject(new SomaError('E_GIT', err.toString().trim().split('\n').at(-1) || (e.killed ? 'it took too long' : e.message)));
      else resolve(out);
    });
    child.stdin.on('error', () => {}); // git has ended without reading; its exit code says why
    child.stdin.end(input);
  });
}

/** Everything in a commit, as {files, dirs}. A submodule is a folder. */
export async function inCommit(tree, commit) {
  const found = { files: new Set(), dirs: new Set() };
  for (const entry of (await askBytes(tree, ['ls-tree', '-r', '-z', '--full-tree', commit])).toString('utf8').split('\0').filter(Boolean)) {
    const [, type, name] = entry.match(/^\d+ (\w+) \w+\t([^]*)$/);
    found[type === 'commit' ? 'dirs' : 'files'].add(name);
    for (let dir = dirname(name); dir !== '.' && !found.dirs.has(dir); dir = dirname(dir)) found.dirs.add(dir);
  }
  return found;
}

const pinned = ({ dir, gitdir, common }) => ({ GIT_DIR: gitdir, GIT_COMMON_DIR: common, GIT_WORK_TREE: dir });

function isOccupied(dir) {
  try {
    return readdirSync(dir).length > 0;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    if (e.code === 'ENOTDIR') return true;
    throw e;
  }
}

// ----------------------------------------------------------------------------------------------------------- making one

const TELLING = ['commondir', 'gitdir', 'config.worktree']; // the files of a worktree's git folder that say where git looks

const textOf = (file) => {
  try {
    return readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

/** Everything there is to know about a new worktree. Only for one that no lead has touched. */
async function describe(dir, { branch, base, base_sha }) {
  const gitdir = await askIn(dir, 'rev-parse', '--absolute-git-dir'); // git renames the folder when the name is taken
  const common = realpathSync(await askIn(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  return { dir, branch, base, base_sha, gitdir, common, dotgit: textOf(join(dir, '.git')), files: Object.fromEntries(TELLING.map((name) => [name, textOf(join(gitdir, name))])) };
}

/**
 * Make branch `soma/<id>` from the local branch `base`, checked out in the state root. Never reuses either.
 *
 * In a large repository this takes a while, and the process may die in the middle. So `onBegin({branch, base_sha})` is
 * called as soon as it is certain that both will be ours. Whoever recorded that can pass the `base_sha` as `begun` the
 * next time, and what is half made is cleared first. No lead has worked in it yet.
 */
export async function prepare({ repo, repoKey, id, base, home, begun = null, onBegin = () => {}, signal }) {
  const dir = paths(home).worktree(repoKey, id);
  const branch = `soma/${id}`;
  if (!await holdsIn(repo, 'rev-parse', '--git-dir')) throw new SomaError('E_NOT_A_REPO', `${repo} is not a git repository`);
  // A git too old to know the option echoes it back; it is also too old to have another format.
  const format = await askIn(repo, 'rev-parse', '--show-ref-format');
  if (format !== 'files' && !format.startsWith('--')) {
    throw new SomaError('E_REF_FORMAT', `${repo} keeps its refs as "${format}". Leads need plain ref files: git refs migrate --ref-format=files`);
  }
  const start = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`], { cwd: repo });
  if (start.code !== 0) throw new SomaError('E_BASE_MISSING', `there is no local branch "${base}" in ${repo}. Nothing is fetched, so create or update it first.`);
  const base_sha = start.stdout.trim();

  mkdirSync(dirname(dir), { recursive: true });
  await withLock(lockOf(dir), async () => {
    const ref = `refs/heads/${branch}`;
    const tip = begun && (await git(['rev-parse', '--verify', '--quiet', ref], { cwd: repo })).stdout.trim();
    if (begun && (tip === '' || tip === begun)) { // else somebody has committed to it
      await git(['worktree', 'remove', '--force', '--force', dir], { cwd: repo }); // twice: git locks a worktree until it is complete
      rmSync(dir, { recursive: true, force: true });
      await git(['update-ref', '--no-deref', '-d', ref, begun], { cwd: repo });
    }
    if (await holdsIn(repo, 'show-ref', '--verify', '--quiet', ref)) {
      throw new SomaError('E_BRANCH_EXISTS', `branch ${branch} already exists in ${repo}. Use another task id, or delete the branch if nobody needs it.`);
    }
    if (isOccupied(dir)) throw new SomaError('E_DIR_EXISTS', `${dir} already exists and is not empty`);
    onBegin({ branch, base_sha });
    const added = await git(['worktree', 'add', '--quiet', '--no-track', '-b', branch, dir, base_sha], { cwd: repo, timeoutMs: 600_000, signal });
    if (added.code !== 0) {
      // Only remove the branch this very command made: it still points at the base.
      await git(['update-ref', '--no-deref', '-d', ref, base_sha], { cwd: repo });
      throw new SomaError('E_GIT', `git worktree add failed: ${added.stderr.trim() || `exit ${added.code}`}`);
    }
  }, { timeoutMs: 600_000 });
  const tree = await describe(dir, { branch, base, base_sha });
  keepFolder(tree);
  return tree;
}

const recordOf = (home, id) => join(paths(home).lead(id).dir, 'tree.json');

/** Everything that adds, removes or moves a branch or a worktree of a repository does so one after the other. */
const lockOf = (dir) => join(dirname(dir), '.lock');

/** Write down what `prepare` returned, in the state root, where the lead can't write. */
export function recordTree(home, id, tree) {
  mkdirSync(paths(home).lead(id).dir, { recursive: true });
  writeJsonAtomic(recordOf(home, id), tree);
}

export function readTree(home, id) {
  const tree = readJson(recordOf(home, id), { missing: null });
  if (!tree) throw new SomaError('E_TREE', `nothing is recorded about the worktree of ${id}, so it can't be trusted`);
  return tree;
}

const refOf = ({ common, branch }) => join(common, 'refs/heads', branch);
const refFiles = (tree) => [refOf(tree), `${refOf(tree)}.lock`, join(tree.common, 'logs/refs/heads', tree.branch)];

/** What git writes in a worktree's git folder for a commit, a merge, a revert or a cherry-pick. */
const WRITTEN = [
  'index', 'index.lock', 'HEAD.lock', 'logs/HEAD', 'COMMIT_EDITMSG', 'ORIG_HEAD', 'ORIG_HEAD.lock', 'AUTO_MERGE', 'AUTO_MERGE.lock',
  'MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG', 'MERGE_MSG.lock', 'SQUASH_MSG', 'CHERRY_PICK_HEAD', 'CHERRY_PICK_HEAD.lock', 'REVERT_HEAD', 'REVERT_HEAD.lock',
];
const ownFiles = (tree) => [...WRITTEN.map((name) => join(tree.gitdir, name)), ...refFiles(tree)];

/**
 * The lock on the packed refs. Git takes it for a moment to end a cherry-pick, although nothing is packed. Without it the
 * next commits count as part of the cherry-pick, and get its author. The operator's git uses the same one, so what a lead
 * leaves behind is up to the watchdog, which has time to see whether anybody holds it.
 */
export const sharedLock = ({ common }) => join(common, 'packed-refs.lock');
const singleFiles = (tree) => [...ownFiles(tree), sharedLock(tree)];

/**
 * What a lead's sandbox may write besides its worktree: the files that git writes for a commit on the lead's own branch, one
 * by one. Some do not exist yet; git creates its locks for each update. Everything else stays out of reach, above all the
 * files that say where git looks for its settings: codex itself runs `git status` in the worktree, outside the sandbox.
 *
 * Without HEAD a lead can't leave its branch. `git commit <file>` and rebases need names or folders that are not here.
 */
export const writableRoots = (tree) => [...singleFiles(tree), join(tree.common, 'objects'), ...lfsStore(tree)];

/** Where Git LFS keeps the large files of a repository, if it has any. The operator's `git push` takes them from there. */
const lfsStore = ({ common }) => [join(common, 'lfs')].filter((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());

/**
 * What stays closed whatever is said above: the files that say where git looks, and the objects that git has packed. Commits
 * are never written there, and a lead that deleted them would delete the history of the repository.
 */
export const lockedFiles = ({ gitdir, common }) => [...TELLING.map((name) => join(gitdir, name)), join(common, 'objects/pack'), join(common, 'objects/info')];

/** The id in a ref file, also when it is behind a link. Null when anything else is there. */
function idIn(file) {
  try {
    const seen = statSync(file);
    if (!seen.isFile() || seen.size > 65) return null; // a device or a pipe might never end
    return readFileSync(file, 'utf8').match(/^([0-9a-f]{40}|[0-9a-f]{64})\n?$/)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Write a file that a lead may have replaced: written outside the folder it is in, and moved there, so no link is followed. */
function putFile(file, text) {
  const fresh = join(dirname(dirname(file)), `.soma-${process.pid}`);
  rmSync(fresh, { force: true });
  writeFileSync(fresh, text, { flag: 'wx' });
  renameSync(fresh, file);
}

/** Somebody may have removed the worktree by hand. Then its name in the git folder is free, and can belong to another one. */
const isThere = ({ dir, gitdir }) => [dir, gitdir].every((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory());

/** For git a name like this is a lock, and never a branch. */
const KEEPER = '_.lock';

/**
 * Git removes the folder of the leads' branches when it packs the last ref in it, which it does by itself, for example after
 * a fetch. A lead can't make a folder there, and so could not commit any more. With a file in it the folder stays.
 */
function keepFolder(tree) {
  const folder = dirname(refOf(tree));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, KEEPER), '');
}

/**
 * Put a lead's git folder in order between its turns. Returns the names of the files that had to be put back.
 *
 *   The files that say where git looks are exactly as they were. A lead can't write them, so this is for the day when that
 *   turns out to be wrong.
 *   Where a lead may write a file, there is a file or nothing. It could make a link instead. Codex would then not start its
 *   sandbox any more, and git, which codex and we run outside of it, would write to where the link leads.
 *   Locks that only its own git takes are gone: that git was killed.
 */
export function restoreGitFolder(tree) {
  const { dir, gitdir, common, dotgit, files } = tree;
  if (!isThere(tree)) throw new SomaError('E_TREE', `the worktree ${dir} is gone. What was committed is still on ${tree.branch}`);
  const restored = [];
  for (const [file, text] of [[join(dir, '.git'), dotgit], ...TELLING.map((name) => [join(gitdir, name), files[name]])]) {
    const now = lstatSync(file, { throwIfNoEntry: false });
    if (text === null ? !now : now?.isFile() && readFileSync(file, 'utf8') === text) continue;
    rmSync(file, { recursive: true, force: true }); // a link is removed, not followed
    if (text !== null) putFile(file, text);
    restored.push(relative(dirname(file), file));
  }
  for (const file of singleFiles(tree)) {
    const now = lstatSync(file, { throwIfNoEntry: false });
    if (now?.isFile() && file.endsWith('.lock') && file !== sharedLock(tree)) rmSync(file);
    if (!now || now.isFile()) continue;
    const id = file === refOf(tree) ? idIn(file) : null;
    rmSync(file, { recursive: true, force: true });
    if (id) putFile(file, `${id}\n`);
    restored.push(relative(file.startsWith(`${gitdir}/`) ? gitdir : common, file));
  }
  keepFolder(tree);
  return restored;
}

// ------------------------------------------------------------------------------------------------------------- using one

/**
 * Every changed or untracked path that git does not ignore. For this git runs the filters that the repository names, so after
 * a lead has worked it has to happen in the sandbox: pass {tmp, env, limits}. Only a caller that knows better says
 * `untouched`.
 */
export async function dirtyFiles(tree, { untouched = false, tmp, env, limits, signal } = {}) {
  const args = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'];
  if (!untouched && !tmp) throw new SomaError('E_BAD_ARGUMENT', 'dirtyFiles needs a sandbox for a worktree that a lead has used');
  const answer = untouched
    ? await git(args, { cwd: tree.dir, env: pinned(tree) })
    : await runSandboxed(['git', ...QUIET, ...args], { dir: tree.dir, tmp, env, limits, writable: lfsStore(tree), more: { ...ALWAYS, ...pinned(tree) }, timeoutMs: 300_000, signal });
  return printed(answer, args).split('\0').filter(Boolean).map((entry) => entry.slice(3)).sort();
}

/**
 * Run the operator's setup command for this repository, outside any sandbox. Only before the lead's first turn: later the
 * scripts it calls may be the lead's. What an earlier setup left when it failed is removed first.
 */
export async function runSetup({ tree, command, log, timeoutMs, env, signal }) {
  mkdirSync(dirname(log), { recursive: true });
  for (const args of [['reset', '--quiet', '--hard'], ['clean', '--quiet', '-dff']]) printed(await git(args, { cwd: tree.dir, env: pinned(tree) }), args);
  const logFd = openSync(log, 'a', 0o600);
  let ended;
  try {
    ended = await run('/bin/sh', ['-c', command], { cwd: tree.dir, env, timeoutMs, group: true, logFd, signal });
  } finally {
    closeSync(logFd);
  }
  if (ended.aborted) return { ok: false, reason: 'interrupted', exit_code: null, files: [] };
  if (ended.timedOut) return { ok: false, reason: 'timeout', exit_code: null, files: [] };
  if (ended.code !== 0) return { ok: false, reason: 'exit', exit_code: ended.code, files: [] };
  // The completion gate wants a clean tree, so a setup that changes files would fail every lead at the very end.
  const files = await dirtyFiles(tree, { untouched: true });
  return files.length > 0 ? { ok: false, reason: 'dirty-tree', exit_code: 0, files } : { ok: true };
}

const TRAILER = /^(?:\s*co-authored-by:|[^\p{L}\n]*generated with\b)/iu;

/**
 * The commits of a lead, for `git log`. It may have taken over newer ones from its base branch or from a remote. Those are
 * somebody else's: nobody holds them against the lead, and they are not signed again, which would make copies of them.
 */
async function ownCommits(tree, head) {
  const base = `refs/heads/${tree.base}`;
  return [head, '--not', tree.base_sha, ...(await holdsHome(tree, 'show-ref', '--verify', '--quiet', base) ? [base] : []), '--remotes'];
}

/** Where the commits of a lead begin: at its base, or at the newest commit of the base branch that it has merged since. */
async function forkOf({ common, base, base_sha }, head) {
  const env = { GIT_DIR: common };
  const at = (await git(['merge-base', head, `refs/heads/${base}`], { env })).stdout.trim();
  return at && (await git(['merge-base', '--is-ancestor', base_sha, at], { env })).code === 0 ? at : base_sha;
}

/** Is the lead's branch a branch of its own? It can write the ref file, and so turn it into a link to another branch. */
async function isPlain(tree) {
  const ref = `refs/heads/${tree.branch}`;
  if (lstatSync(join(tree.common, ref), { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  return !await holdsHome(tree, 'symbolic-ref', '--quiet', ref);
}

/** What is on the branch since its base, read from the operator's repository, and what lies uncommitted in the worktree. */
export async function branchFacts(tree, sandbox) {
  const { branch, base_sha, gitdir } = tree;
  const head = await askHome(tree, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  const own = await ownCommits(tree, head);
  const signatures = (await askHome(tree, 'log', '--format=%G?', ...own)).split('\n').filter(Boolean);
  const messages = (await askHome(tree, 'log', '--reverse', '--format=%h%x00%B%x00', ...own)).split('\0');
  const trailers = [];
  for (let i = 0; i + 1 < messages.length; i += 2) {
    for (const line of messages[i + 1].split('\n')) if (TRAILER.test(line)) trailers.push(`${messages[i].trim()}: ${line.trim()}`);
  }
  return {
    head,
    fork: await forkOf(tree, head),
    ahead: Number(await askHome(tree, 'rev-list', '--count', `${base_sha}..${head}`)),
    dirty: await dirtyFiles(tree, sandbox),
    signed: signatures.every((status) => status !== 'N' && status !== 'B'),
    wants_signature: (await git(['config', '--type=bool', '--get', 'commit.gpgsign'], { env: { GIT_DIR: tree.common } })).stdout.trim() === 'true',
    trailers,
    on_branch: textOf(join(gitdir, 'HEAD'))?.trim() === `ref: refs/heads/${branch}`,
    plain: await isPlain(tree),
  };
}

// ------------------------------------------------------------------------------------------------------------- signing

/** For signing. A key may ask for its password in a window, and nobody has to be there, so this doesn't wait for ever. */
const askRaw = (tree, args, options) => askBytes(tree, args, options).catch((e) => { throw new SomaError('E_SIGN', `git could not sign: ${e.message}`); });

const PERSON = /^(.*) <(.*)> (\d+) ([+-]\d{4})$/;

/** The parts of a raw commit: {tree, parents, author, committer, encoding, message}. */
function readCommit(bytes, sha) {
  const cut = bytes.indexOf('\n\n');
  const head = bytes.subarray(0, cut);
  const found = { parents: [], message: bytes.subarray(cut + 2) };
  const odd = (what) => { throw new SomaError('E_SIGN', `commit ${sha.slice(0, 7)} ${what}, and so can't be signed unchanged`); };
  if (!Buffer.from(head.toString('utf8')).equals(head)) odd('has names that are not valid text');
  for (const line of head.toString('utf8').split('\n')) {
    const [, name, value] = line.match(/^(\S*) (.*)$/);
    if (name === 'parent') found.parents.push(value);
    else if (['tree', 'encoding'].includes(name)) found[name] = value;
    else if (['author', 'committer'].includes(name)) found[name] = value.match(PERSON) ?? odd(`has an ${name} that can't be read`);
    else if (!['', 'gpgsig', 'gpgsig-sha256'].includes(name)) odd(`has a "${name}" field`); // '' continues a signature
  }
  return found;
}

const identity = (who, [, name, email, time, zone]) => ({ [`GIT_${who}_NAME`]: name, [`GIT_${who}_EMAIL`]: email, [`GIT_${who}_DATE`]: `@${time} ${zone}` });

/**
 * Sign the commits of a branch, whose last one is `head`, with the operator's key. Leads can't read that key. Each commit is
 * made anew from the same files, message, names and dates, in the operator's repository; the worktree is not involved.
 * Returns the new head. When anything goes wrong, or the branch has moved meanwhile, it rejects and the branch stays as it is.
 */
export async function signCommits(tree, head, { tmp, env, limits }) {
  const list = (await askHome(tree, 'rev-list', '--reverse', '--topo-order', ...await ownCommits(tree, head))).split('\n').filter(Boolean);
  const signed = new Map();
  for (const sha of list) {
    const { tree: files, parents, author, committer, encoding, message } = readCommit(await askRaw(tree, ['cat-file', 'commit', sha]), sha);
    const made = await askRaw(tree, [
      ...(encoding ? ['-c', `i18n.commitEncoding=${encoding}`] : []),
      'commit-tree', '-S', files, ...parents.flatMap((parent) => ['-p', signed.get(parent) ?? parent]), '-F', '-',
    ], { input: message, env: { ...identity('AUTHOR', author), ...identity('COMMITTER', committer) } });
    signed.set(sha, made.toString().trim());
  }
  const now = signed.get(head) ?? head;
  await withLock(lockOf(tree.dir), async () => {
    // If the lead has made its branch a link to another one, updating it would move that one.
    if (!await isPlain(tree)) throw new SomaError('E_SIGN', `${tree.branch} is only a link to something else`);
    // Git also adds a line to the log of the branch, another file that the lead can replace. In here a link leads nowhere.
    const moved = await runSandboxed(['git', ...QUIET, 'update-ref', '--no-deref', '-m', 'codex-soma: signed', `refs/heads/${tree.branch}`, now, head], {
      dir: tree.dir, tmp, env, limits, writable: refFiles(tree), more: { ...ALWAYS, GIT_DIR: tree.common }, timeoutMs: 60_000,
    });
    if (moved.code !== 0) throw new SomaError('E_SIGN', `the branch could not be moved to its signed commits: ${errorIn(moved.stderr)}`);
  }, { timeoutMs: 600_000 }); // as long as a large repository takes to be checked out for somebody else
  return now;
}

// ------------------------------------------------------------------------------------------------------------ removing it

/** A name or subject that a lead has chosen, for the operator's terminal. */
const shown = (text) => plain(text).replace(/\s+/g, ' ');

/**
 * What nobody would have any more without this worktree, and with `branchToo` without its branch: one line for each file and
 * commit in `lost`, and in `unseen` the names of what git ignores.
 */
async function wouldBeLost(tree, { branchToo, sandbox, ours, ignored, exists }) {
  const lost = [];
  const unseen = [];
  if (isThere(tree)) {
    try {
      const dirty = await dirtyFiles(tree, sandbox);
      lost.push(...dirty.filter((file) => !ours.includes(file)).map((file) => `not committed: ${shown(file)}`));
      unseen.push(...(await ignored(dirty)).map(shown));
    } catch (e) {
      lost.push(`somebody could not look what is not committed: ${e.message}`);
    }
  }
  if (branchToo) {
    if (!await exists(tree.base)) lost.push(`${tree.base} does not exist any more, so nobody can tell whether ${tree.branch} was merged`);
    else lost.push(...(await askHome(tree, 'log', '--format=%h %s', `refs/heads/${tree.base}..refs/heads/${tree.branch}`)).split('\n').filter(Boolean).map((line) => `not in ${tree.base}: ${shown(line)}`));
  }
  return { lost, unseen };
}

const LISTED = 20;

/**
 * Remove the worktree of a finished lead, and with `alsoBranch` its branch. Work that is nowhere else is only deleted with
 * `force`; otherwise it is listed, and nothing is removed. `sandbox` is for the look at the files, and `ours` are files that a
 * check of ours has made. `ignored` tells what git doesn't show, when it gets what git does show: with `precious` that counts
 * as work, and otherwise its names are returned. Plain `git worktree remove` would run a status in there, outside any sandbox.
 */
export const discard = (tree, options) => withLock(lockOf(tree.dir), () => discardNow(tree, options), { timeoutMs: 60_000 });

async function discardNow(tree, { alsoBranch = false, force = false, sandbox, ours = [], ignored = async () => [], precious = false } = {}) {
  const { branch, dir } = tree;
  const exists = (name) => holdsHome(tree, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`);
  const branchToo = alsoBranch && await exists(branch);
  if (branchToo && !await isPlain(tree)) throw new SomaError('E_BRANCH_FORGED', `${branch} is only a link to something else. Look at it before you delete it by hand`);
  if (isThere(tree)) restoreGitFolder(tree);
  const { lost, unseen } = force ? { lost: [], unseen: [] } : await wouldBeLost(tree, { branchToo, sandbox, ours, ignored, exists });
  if (precious) lost.push(...unseen.map((name) => `ignored by git: ${name}`));
  if (lost.length > 0) {
    const lines = [...lost.slice(0, LISTED), ...(lost.length > LISTED ? [`and ${lost.length - LISTED} more`] : [])];
    throw new SomaError('E_UNSAVED', `this would delete work that is nowhere else, so nothing was removed:\n${lines.map((line) => `  ${line}`).join('\n')}\nSave what you need, or add --force to delete it`);
  }
  if (textOf(join(tree.gitdir, 'gitdir')) === tree.files.gitdir) await askHome(tree, 'worktree', 'remove', '--force', '--force', dir);
  rmSync(dir, { recursive: true, force: true }); // when git doesn't know it any more
  if (branchToo) await askHome(tree, 'branch', '--quiet', '-D', branch);
  if (!leadsIn(tree.common)) {
    const folder = dirname(refOf(tree));
    rmSync(join(folder, KEEPER), { force: true });
    try { rmdirSync(folder); } catch { /* there are branches in it */ }
  }
  return unseen;
}

/** Has any lead a worktree in this repository, of this fleet or another one? */
function leadsIn(common) {
  try {
    return readdirSync(join(common, 'worktrees')).some((name) => textOf(join(common, 'worktrees', name, 'HEAD'))?.startsWith('ref: refs/heads/soma/'));
  } catch (e) {
    if (e.code === 'ENOENT') return false; // git removes the folder with the last worktree
    throw e;
  }
}
