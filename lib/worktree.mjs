// A lead's worktree and branch: making them, running the repository's setup in them, and judging what is on them.
import { closeSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { run } from './codex.mjs';
import { withLock } from './fsutil.mjs';
import { SomaError, paths } from './paths.mjs';

// The worktree's git folder is writable for its lead, so nothing configured there may start a program for us.
const QUIET = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

function git(dir, args, { timeoutMs = 60_000 } = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  return run('git', ['-C', dir, ...QUIET, ...args], {
    env: { ...inherited, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, timeoutMs,
  });
}

/** What git prints for `args`, or an error that quotes it. */
async function ask(dir, ...args) {
  const answer = await git(dir, args);
  if (answer.code !== 0) throw new SomaError('E_GIT', `git ${args[0]} in ${dir} failed: ${answer.stderr.trim() || `exit ${answer.code}`}`);
  return answer.stdout.trimEnd();
}

const holds = async (dir, ...args) => (await git(dir, args)).code === 0;

/** Where git keeps this worktree. Always asked: git renames a worktree's folder when the name is taken. */
export async function inspect(dir) {
  return {
    gitdir: await ask(dir, 'rev-parse', '--absolute-git-dir'),
    common: realpathSync(await ask(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')),
  };
}

function isOccupied(dir) {
  try {
    return readdirSync(dir).length > 0;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    if (e.code === 'ENOTDIR') return true;
    throw e;
  }
}

/**
 * Make branch `soma/<id>` from the local branch `base`, checked out in the state root. Never reuses either.
 *
 * In a large repository this takes a while, and the process may die in the middle. So `onBegin({branch, base_sha})` is
 * called as soon as it is certain that both will be ours. Whoever recorded that can pass the `base_sha` as `begun` the
 * next time, and what is half made is cleared first. No lead has worked in it yet.
 */
export async function prepare({ repo, repoKey, id, base, home, begun = null, onBegin = () => {} }) {
  const dir = paths(home).worktree(repoKey, id);
  const branch = `soma/${id}`;
  if (!await holds(repo, 'rev-parse', '--git-dir')) throw new SomaError('E_NOT_A_REPO', `${repo} is not a git repository`);
  // A git too old to know the option echoes it back; it is also too old to have another format.
  const format = (await git(repo, ['rev-parse', '--show-ref-format'])).stdout.trim();
  if (format !== 'files' && !format.startsWith('--')) {
    throw new SomaError('E_REF_FORMAT', `${repo} keeps its refs as "${format}". Leads need plain ref files: git refs migrate --ref-format=files`);
  }
  const start = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`]);
  if (start.code !== 0) throw new SomaError('E_BASE_MISSING', `there is no local branch "${base}" in ${repo}. Nothing is fetched, so create or update it first.`);
  const base_sha = start.stdout.trim();

  mkdirSync(dirname(dir), { recursive: true });
  await withLock(join(dirname(dir), '.lock'), async () => {
    const ref = `refs/heads/${branch}`;
    const tip = begun && (await git(repo, ['rev-parse', '--verify', '--quiet', ref])).stdout.trim();
    if (begun && (tip === '' || tip === begun)) { // else somebody has committed to it
      await git(repo, ['worktree', 'remove', '--force', '--force', dir]); // twice: git locks a worktree until it is complete
      rmSync(dir, { recursive: true, force: true });
      await git(repo, ['update-ref', '-d', ref, begun]);
    }
    if (await holds(repo, 'show-ref', '--verify', '--quiet', ref)) {
      throw new SomaError('E_BRANCH_EXISTS', `branch ${branch} already exists in ${repo}. Use another task id, or delete the branch if nobody needs it.`);
    }
    if (isOccupied(dir)) throw new SomaError('E_DIR_EXISTS', `${dir} already exists and is not empty`);
    onBegin({ branch, base_sha });
    const added = await git(repo, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, dir, base_sha], { timeoutMs: 600_000 });
    if (added.code !== 0) {
      // Only remove the branch this very command made: it still points at the base.
      await git(repo, ['update-ref', '-d', ref, base_sha]);
      throw new SomaError('E_GIT', `git worktree add failed: ${added.stderr.trim() || `exit ${added.code}`}`);
    }
  }, { timeoutMs: 600_000 });
  return { dir, branch, base_sha, ...await inspect(dir) };
}

/**
 * What a lead's sandbox may write besides its worktree: just enough for commits on its own branch. The `.lock` does not
 * exist yet; git creates it for each update. Other branches, the config and the hooks stay out of reach.
 */
export const writableRoots = ({ gitdir, common, branch }) => [
  gitdir, join(common, 'objects'), join(common, 'refs/heads', branch), join(common, 'refs/heads', `${branch}.lock`),
  join(common, 'logs/refs/heads', branch),
];

/** Every changed or untracked path that git does not ignore. */
export async function dirtyFiles(dir) {
  const listing = await ask(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames');
  return listing.split('\0').filter(Boolean).map((entry) => entry.slice(3)).sort();
}

/**
 * Run the operator's setup command for this repository, outside any sandbox. `untouched` says that no lead has worked in
 * the worktree yet. What lies around then was left by an earlier setup that failed, and is removed first.
 */
export async function runSetup({ dir, command, log, timeoutMs, env, untouched = false }) {
  mkdirSync(dirname(log), { recursive: true });
  if (untouched) {
    await ask(dir, 'reset', '--quiet', '--hard');
    await ask(dir, 'clean', '--quiet', '-dff');
  }
  const before = new Set(await dirtyFiles(dir));
  const logFd = openSync(log, 'a', 0o600);
  let ended;
  try {
    ended = await run('/bin/sh', ['-c', command], { cwd: dir, env, timeoutMs, group: true, logFd });
  } finally {
    closeSync(logFd);
  }
  if (ended.timedOut) return { ok: false, reason: 'timeout', exit_code: null, files: [] };
  if (ended.code !== 0) return { ok: false, reason: 'exit', exit_code: ended.code, files: [] };
  // The completion gate wants a clean tree, so a setup that changes files would fail every lead at the very end.
  const files = (await dirtyFiles(dir)).filter((file) => !before.has(file));
  return files.length > 0 ? { ok: false, reason: 'dirty-tree', exit_code: 0, files } : { ok: true };
}

const TRAILER = /^(?:\s*co-authored-by:|[^\p{L}\n]*generated with\b)/iu;

/**
 * What is on the branch since `base_sha`. The history is read from the operator's repository, whose configuration a lead
 * can't change; only the state of the files is asked of the worktree.
 */
export async function branchFacts({ repo, dir, branch, base_sha }) {
  const head = await ask(repo, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  const since = `${base_sha}..${head}`;
  const signatures = (await ask(repo, 'log', '--format=%G?', since)).split('\n').filter(Boolean);
  const messages = (await ask(repo, 'log', '--reverse', '--format=%h%x00%B%x00', since)).split('\0');
  const trailers = [];
  for (let i = 0; i + 1 < messages.length; i += 2) {
    for (const line of messages[i + 1].split('\n')) if (TRAILER.test(line)) trailers.push(`${messages[i].trim()}: ${line.trim()}`);
  }
  return {
    head,
    ahead: Number(await ask(repo, 'rev-list', '--count', since)),
    dirty: await dirtyFiles(dir),
    signed: signatures.every((status) => status !== 'N' && status !== 'B'),
    trailers,
    on_branch: (await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim() === branch,
  };
}
