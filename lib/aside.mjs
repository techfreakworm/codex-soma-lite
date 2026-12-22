// What a check gets to see. Whoever takes the branch gets its commits, and whatever the repository's setup command makes. A
// worktree in which a lead has worked has more in it: builds, notes, and files that git ignores and nobody will miss until
// they are not there. So for as long as a check runs, all that is moved aside.
//
// The files are moved inside the sandbox. A program that the lead left running could put a link in the way of a folder, and
// out here we would follow it.
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { settingsOf } from './config.mjs';
import { readJson, realDeps, withLock, writeJsonAtomic, writeTextAtomic } from './fsutil.mjs';
import { SomaError, paths } from './paths.mjs';
import { errorIn, limitsOf, runSandboxed } from './sandbox.mjs';
import { inCommit, readTree } from './worktree.mjs';

/** macOS takes two names for the same file when they differ only in these. */
const keyOf = (name) => name.normalize('NFC').toLowerCase();
const keysOf = (names) => new Set([...names].map(keyOf));

/** Look at everything in a worktree. `onFolder` says whether to go in. */
function walk(root, { onFile, onFolder }, folder = '') {
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const name = folder ? `${folder}/${entry.name}` : entry.name;
    if (name === '.git') continue;
    if (!entry.isDirectory()) onFile(name);
    else if (onFolder(name)) walk(root, { onFile, onFolder }, name);
  }
}

/** Changes when the file does. */
const markOf = (file) => { const seen = lstatSync(file, { throwIfNoEntry: false }); return seen ? `${seen.size} ${seen.mtimeMs}` : null; };

/** Write down what the setup command has made, right after it: all files and folders that are not in the base commit. */
export async function recordSetup(tree, file) {
  const base = await inCommit(tree, tree.base_sha);
  const [files, dirs] = [keysOf(base.files), keysOf(base.dirs)];
  const made = { files: {}, dirs: [] };
  walk(tree.dir, {
    onFile(name) { if (!files.has(keyOf(name))) made.files[name] = markOf(join(tree.dir, name)); },
    onFolder(name) {
      if (!dirs.has(keyOf(name))) made.dirs.push(name);
      return true;
    },
  });
  writeJsonAtomic(file, made);
}

const madeBySetup = (record) => readJson(record, { missing: { files: {}, dirs: [] } });

/** How many of the files that setup has made are not as it left them. A check takes them as they are, so whoever trusts it should know. */
export const changedSince = (tree, record) => Object.entries(madeBySetup(record).files).filter(([name, mark]) => markOf(join(tree.dir, name)) !== mark).length;

/**
 * What is neither in `commit` nor made by setup. A folder of which nothing is known counts as one. What setup has made stays,
 * whatever is in it by now: a database for the tests changes each time they run.
 */
async function others(tree, { record, commit }) {
  const made = madeBySetup(record);
  const committed = await inCommit(tree, commit);
  const files = keysOf([...committed.files, ...Object.keys(made.files)]);
  const dirs = keysOf([...committed.dirs, ...made.dirs]);
  const found = [];
  walk(tree.dir, {
    onFile(name) { if (!files.has(keyOf(name))) found.push(name); },
    onFolder(name) {
      if (dirs.has(keyOf(name))) return true;
      found.push(name);
      return false;
    },
  });
  return found;
}

/**
 * What git does not show: files that it ignores, and that setup has not made. A folder is one name when git shows nothing in it,
 * and none when there is no file in it. `dirty` is what git does show.
 */
export async function ignoredFiles(tree, { record, commit, dirty }) {
  const shown = new Set(dirty.map((name) => keyOf(name.replace(/\/$/, '')))); // a repository in the worktree is one name, with a slash
  const around = new Set();
  for (const name of shown) for (let dir = dirname(name); dir !== '.' && !around.has(dir); dir = dirname(dir)) around.add(dir);
  const look = (name, isFolder) => {
    if (shown.has(keyOf(name))) return [];
    if (!isFolder) return [name];
    const inside = readdirSync(join(tree.dir, name), { withFileTypes: true }).flatMap((entry) => look(`${name}/${entry.name}`, entry.isDirectory()));
    return inside.length === 0 || around.has(keyOf(name)) ? inside : [`${name}/`];
  };
  return (await others(tree, { record, commit })).flatMap((name) => look(name, lstatSync(join(tree.dir, name)).isDirectory()));
}

// $1 is the folder where things are put aside, and `list` in it says what: a folder, how many names, and the names. One `mv`
// takes all that is in the same folder, because there can be thousands. On one disk each move is a rename.
const EACH_FOLDER = `while IFS= read -r -d '' folder && IFS= read -r -d '' count; do
  names=(); for ((i = 0; i < count; i++)); do IFS= read -r -d '' name; names+=("$name"); done`;
const PUT_ASIDE = `${EACH_FOLDER}
  from=(); for name in "\${names[@]}"; do from+=("./$folder/$name"); done
  mkdir -p "$1/files/$folder" && mv "\${from[@]}" "$1/files/$folder/" || exit 4
done < "$1/list"`;
const PUT_BACK = `${EACH_FOLDER}
  back=(); inway=()
  for name in "\${names[@]}"; do
    from="$1/files/$folder/$name"; to="./$folder/$name"
    [ -e "$from" ] || [ -L "$from" ] || continue
    back+=("$from")
    if [ -e "$to" ] || [ -L "$to" ]; then inway+=("$to"); fi
  done
  [ \${#back[@]} -gt 0 ] || continue
  if [ \${#inway[@]} -gt 0 ]; then rm -rf "\${inway[@]}" || exit 4; fi
  mkdir -p "./$folder" && mv "\${back[@]}" "./$folder/" || exit 4
done < "$1/list"
left=$(find "$1/files" ! -type d -print -quit)
[ -z "$left" ] || { echo "error: $left has no place any more" >&2; exit 5; }`;
const AT_ONCE = 500; // names in one command line

/** The names in the order and form that the scripts read. */
function listOf(names) {
  const folders = Map.groupBy(names, (name) => dirname(name));
  const parts = [];
  for (const [folder, all] of folders) {
    for (let i = 0; i < all.length; i += AT_ONCE) parts.push(folder, String(Math.min(AT_ONCE, all.length - i)), ...all.slice(i, i + AT_ONCE).map((name) => basename(name)));
  }
  return parts.map((part) => `${part}\0`).join('');
}

async function move(script, tree, aside, sandbox) {
  const done = await runSandboxed(['/bin/bash', '-c', script, 'bash', aside], { ...sandbox, signal: undefined, dir: tree.dir, writable: [aside], timeoutMs: 600_000 });
  if (done.code !== 0) throw new SomaError('E_ASIDE', `files of the lead could not be moved for the check: ${errorIn(done.stderr) || `exit ${done.code}`}. Whatever is missing is in ${join(aside, 'files')}`);
}

/**
 * Leave only what is in `commit` and what setup has made, and return the names of the rest. The list is written down first, so
 * whoever comes after a crash can put it back.
 */
export async function putAside(tree, { record, aside, commit, sandbox }) {
  const names = await others(tree, { record, commit });
  if (names.length === 0) return names;
  mkdirSync(join(aside, 'files'), { recursive: true });
  writeTextAtomic(join(aside, 'list'), listOf(names));
  try {
    await move(PUT_ASIDE, tree, aside, sandbox);
  } catch (e) {
    await putBack(tree, { aside, sandbox });
    throw e;
  }
  return names;
}

/** Put everything back where it was. What the check has made in the same place goes. Whoever calls this holds `gate.lock`. */
export async function putBack(tree, { aside, sandbox }) {
  if (!isAside({ aside })) return;
  await move(PUT_BACK, tree, aside, sandbox);
  rmSync(aside, { recursive: true, force: true });
}

/** Has a check moved files of this lead aside that are not back yet? */
export const isAside = ({ aside }) => existsSync(join(aside, 'list'));

/**
 * Put back what a check could not, because it was killed. Whoever comes by next does this. Never two at once, and nobody while a
 * check is at work: what the one has just put back, the other would take for something that the check has made.
 *
 * It moves files inside the worktree and nothing else, so it needs no settings of the repository.
 */
export async function giveBack({ home, id, env = process.env }, deps = realDeps) {
  const files = paths(home).lead(id);
  if (!isAside(files)) return;
  try {
    await withLock(files.gateLock, async () => {
      const tree = readTree(home, id);
      const limits = await limitsOf(home, settingsOf(home), {}, { env, common: tree.common });
      await putBack(tree, { aside: files.aside, sandbox: { tmp: files.tmp, env, limits } });
    }, { deps });
  } catch (e) {
    throw new SomaError('E_ASIDE', `files of ${id} that were moved aside for a check could not be put back. They are in ${join(files.aside, 'files')}: ${e.message}`);
  }
}
