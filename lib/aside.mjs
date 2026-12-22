// What a check gets to see. Whoever takes the branch gets its commits, and whatever the repository's setup command makes. A
// worktree in which a lead has worked has more in it: builds, notes, and files that git ignores and nobody will miss until
// they are not there. So for as long as a check runs, all that is moved aside.
//
// The files are moved inside the sandbox. A program that the lead left running could put a link in the way of a folder, and
// out here we would follow it.
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { readJson, writeJsonAtomic, writeTextAtomic } from './fsutil.mjs';
import { SomaError } from './paths.mjs';
import { errorIn, runSandboxed } from './sandbox.mjs';
import { inCommit } from './worktree.mjs';

/** macOS takes two names for the same file when they differ only in these. */
const keyOf = (name) => name.normalize('NFC').toLowerCase();
const keysOf = (names) => new Set([...names].map(keyOf));

/** Changes when the file does. Nobody could read a hundred thousand files each time. */
function stampOf(file) {
  const seen = lstatSync(file, { throwIfNoEntry: false });
  if (!seen) return null;
  return seen.isSymbolicLink() ? `-> ${readlinkSync(file)}` : `${seen.size} ${seen.mtimeMs}`;
}

/** Look at everything in a worktree. `onFolder` says whether to go in. */
function walk(root, { onFile, onFolder }, folder = '') {
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const name = folder ? `${folder}/${entry.name}` : entry.name;
    if (name === '.git') continue;
    if (!entry.isDirectory()) onFile(name);
    else if (onFolder(name)) walk(root, { onFile, onFolder }, name);
  }
}

/** Write down what the setup command has made, right after it: every file and folder that is not in the base commit. */
export async function recordSetup(tree, file) {
  const base = await inCommit(tree, tree.base_sha);
  const [files, dirs] = [keysOf(base.files), keysOf(base.dirs)];
  const made = { files: new Map(), dirs: [] };
  walk(tree.dir, {
    onFile(name) { if (!files.has(keyOf(name))) made.files.set(keyOf(name), stampOf(join(tree.dir, name))); },
    onFolder(name) {
      if (!dirs.has(keyOf(name))) made.dirs.push(keyOf(name));
      return true;
    },
  });
  writeJsonAtomic(file, { files: Object.fromEntries(made.files), dirs: made.dirs });
}

/** What is neither in `commit` nor as setup has left it. A folder of which nothing is known counts as one. */
async function others(tree, { record, commit }) {
  const made = readJson(record, { missing: { files: {}, dirs: [] } });
  const committed = await inCommit(tree, commit);
  const files = keysOf(committed.files);
  const dirs = new Set([...keysOf(committed.dirs), ...made.dirs]);
  const asMade = (name) => Object.hasOwn(made.files, keyOf(name)) && made.files[keyOf(name)] === stampOf(join(tree.dir, name));
  const found = [];
  walk(tree.dir, {
    onFile(name) { if (!files.has(keyOf(name)) && !asMade(name)) found.push(name); },
    onFolder(name) {
      if (dirs.has(keyOf(name))) return true;
      found.push(name);
      return false;
    },
  });
  return found;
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

/** Put everything back where it was. What the check has made in the same place goes. */
export async function putBack(tree, { aside, sandbox }) {
  if (!existsSync(join(aside, 'list'))) return;
  await move(PUT_BACK, tree, aside, sandbox);
  rmSync(aside, { recursive: true, force: true });
}
