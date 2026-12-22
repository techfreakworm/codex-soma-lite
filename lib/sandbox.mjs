// The limits of a lead: what it may read, and which hosts it reaches. Commands of ours that look at a lead's files run under
// the same limits, but never with a network.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, matchesGlob, resolve } from 'node:path';
import { leadEnv, pick, run, tomlValue } from './codex.mjs';
import { writeTextAtomic } from './fsutil.mjs';
import { SomaError, paths, realPath } from './paths.mjs';

// ------------------------------------------------------------------------------------------------------------- the limits

/** A file that no lead may read. There is nothing in it: it is there so that the rule can be tried on every machine. */
function canary(home) {
  const file = join(dirname(paths(home).fleet), 'unreadable');
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'No lead can read this. Before each one starts, codex-soma tries it here.\n', { mode: 0o600 });
  }
  return file;
}

const isIn = (path, folder) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);
const namesIn = (dir) => { try { return readdirSync(dir); } catch { return []; } };
const unique = (list) => [...new Set(list)];

/** Where a path leads to, also when nothing is there yet: the disk may be connected later. */
function behind(path) {
  try {
    return realPath(resolve(dirname(path), readlinkSync(path)));
  } catch {
    return realPath(path); // no link itself, but maybe a folder above it is
  }
}

/** Folders that a search leaves out: some hold too much, and for the others macOS asks the operator for permission. */
const NOT_SEARCHED = new Set(['node_modules', '.git', 'Library', 'Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public']);
const SEARCHED = 500;
const sorted = (dir) => { try { return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return []; } };

/**
 * One of the files that a pattern closes, to try the rule on. The nearest one: first among the projects next to a repository,
 * then level by level below the first star. Null when there is none within a few hundred folders.
 */
function exampleOf(pattern, near) {
  const parts = pattern.split('/');
  const star = parts.findIndex((part) => part.includes('*'));
  const root = parts.slice(0, star).join('/') || '/';
  const level = [...(near && near !== root && isIn(near, root) ? [near] : []), root];
  for (let looked = 0; level.length > 0 && looked < SEARCHED; looked += 1) {
    const dir = level.shift();
    for (const entry of sorted(dir)) {
      const path = join(dir, entry.name);
      if (matchesGlob(path, pattern)) return path;
      if (entry.isDirectory() && !NOT_SEARCHED.has(entry.name) && (dir !== root || parts[star] === '**' || matchesGlob(entry.name, parts[star]))) level.push(path);
    }
  }
  return null;
}

/** What there is for an entry whose last part has a star. For stars further up codex compares names, and nothing is looked up. */
const matches = (name) => (dirname(name).includes('*') ? [] : namesIn(dirname(name)).map((each) => join(dirname(name), each)).filter((path) => matchesGlob(path, name)).sort());

/**
 * What the deny list closes, as pairs of an entry and a place. Many people keep a folder like ~/.config as a link to another
 * one, so an entry also closes the place that it leads to. Behind a star that goes for links only, as there may be many files.
 */
function closedPlaces(deny, full) {
  return deny.flatMap((entry) => {
    const name = full(entry);
    const links = name.includes('*') ? matches(name).filter((path) => behind(path) !== path) : [name];
    return [name, ...links.map(behind)].map((place) => ({ entry, place }));
  });
}

const quoted = (text) => `"${text.replace(/["\\]/g, '\\$&').replaceAll('\n', '\\n')}"`;
/** Git settings, as `git config --list` names them, in the form of a file. */
const settingsFile = (settings) => settings.map(({ key, value }) => {
  const [first, last] = [key.indexOf('.'), key.lastIndexOf('.')];
  const section = first === last ? key.slice(0, first) : `${key.slice(0, first)} ${quoted(key.slice(first + 1, last))}`;
  return `[${section}]\n\t${key.slice(last + 1)}${value === null ? '' : ` = ${quoted(value)}`}\n`;
}).join('');

/**
 * What git has to read in the home: the files with its settings, and those that the settings name. It ends at once when it
 * can't open one of the first, and there is no commit when it can't start a hook.
 *
 * In a sandbox a file can only be opened at the place where it is. When something here is behind a link, as with many
 * collections of dotfiles, git can't find it, and gets all its settings in one file instead: that is `copy`.
 *
 * A setting can name any file. It opens nothing that is denied, except in the folder of git itself.
 */
async function gitNeeds(common, env, { full, closedBy }) {
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')));
  const { stdout } = await run('git', ['config', '--list', '--show-scope', '--show-origin', '--includes', '-z'], { cwd: '/', env: { ...inherited, ...(common && { GIT_DIR: common }) } });
  const parts = stdout.split('\0'); // scope, origin, "key\nvalue", and again
  const settings = [];
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [key, ...lines] = parts[i + 2].split('\n');
    settings.push({ scope: parts[i], file: parts[i + 1].replace(/^file:/, ''), key, value: lines.length > 0 ? lines.join('\n') : null });
  }
  const own = join(env.XDG_CONFIG_HOME || join(env.HOME, '.config'), 'git');
  const NAMING = { 'core.excludesfile': `${own}/ignore`, 'core.attributesfile': `${own}/attributes`, 'core.hookspath': null, 'commit.template': null }; // and where git looks otherwise
  const named = settings.filter(({ key, value }) => key in NAMING && value && full(value).startsWith('/')).map(({ value }) => full(value))
    .filter((file) => isIn(file, own) || !closedBy(file));
  const files = unique([...settings.map(({ file }) => file).filter((file) => isIn(file, env.HOME)), ...named]);
  const looked = unique([...files, ...Object.values(NAMING).filter((file) => file && existsSync(file))]);
  const behindLinks = looked.filter((file) => existsSync(file) && realPath(file) !== file);
  const needs = unique(['~/.config/git', '~/.gitconfig', ...files, ...behindLinks.map(realPath)]);
  if (behindLinks.length === 0) return { needs, copy: null };

  const copied = settings.filter(({ scope, key }) => scope === 'global' && !/^include(if)?\./.test(key))
    .map(({ key, value }) => ({ key, value: key in NAMING && value && full(value).startsWith('/') ? realPath(full(value)) : value }));
  for (const [key, usual] of Object.entries(NAMING)) {
    if (usual && !settings.some((each) => each.key === key)) copied.push({ key, value: existsSync(usual) ? realPath(usual) : '/dev/null' });
  }
  return { needs, copy: settingsFile(copied) };
}

/**
 * The folders that the programs on the PATH need. For `<x>/bin` that is `<x>`, where their libraries are. In the home that only
 * holds for a toolchain, with libraries or headers next to its programs: other tools keep logins there. For the rest, and
 * for `~/.local` and the home itself, only the folder with the programs is opened.
 */
export function toolFolders(path, home) {
  const real = (dir) => { try { return realpathSync(dir); } catch { return null; } };
  const has = (dir, name) => existsSync(join(dir, name));
  const isAbove = (dir) => dir === '/' || dir === home || home.startsWith(`${dir}/`);
  const forPrograms = (dir) => {
    const above = dirname(dir);
    if (!['bin', 'sbin'].includes(basename(dir)) || isAbove(above) || above === join(home, '.local')) return dir;
    if (above.startsWith(`${home}/`) && !['lib', 'libexec', 'include'].some((name) => has(above, name))) return dir;
    return above;
  };
  const dirs = path.split(':').filter((dir) => dir.startsWith('/') && real(dir)).flatMap((dir) => [dir.replace(/\/+$/, ''), real(dir)]);
  return [...new Set(dirs.map(forPrograms).filter((dir) => !isAbove(dir)))];
}

const MACHINE = ['/Library/Developer', '/Applications/Xcode.app', '/System/Library/OpenSSL']; // compilers, and what they and ssl need

const SHARED_TMP = ['/private/tmp', '/private/var/tmp'];

/**
 * The limits that the settings give to the leads of a repository, or to the orchestrator when there is none.
 *
 *   open     it reads everything except what `deny_read` lists
 *   closed   it reads its own files, its repository, git's settings, the tools on the PATH and what `read` adds, and
 *            still nothing that `deny_read` lists. With internet on it is always so: what a lead can't read, no page and no
 *            package can trick it into sending out
 *
 * `common` is the repository's git folder. What comes back besides the obvious:
 *
 *   unnamed  places that no rule names and that have to be closed all the same, for the check before a start
 *   shell    what the environment of its commands needs besides `leadEnv`, with the values of what the repository names in `env`
 *   shut     the folders that were taken off the PATH because `deny_read` closes them
 */
export async function limitsOf(home, { deny_read: deny }, { internet = false, hosts = [], web_search: webSearch = false, home: mode, read = [], env: named = [] } = {}, { env = process.env, common } = {}) {
  const closed = internet || webSearch || mode === 'closed';
  const full = (path) => path.replace(/^~(?=\/)/, env.HOME).replace(/(?<=.)\/+$/, '');
  const places = closedPlaces(deny, full);
  /** The entry that closes this path, by its name or at the place where it is. */
  const closedBy = (path) => {
    const at = [full(path), realPath(full(path))];
    return places.find(({ place }) => at.some((each) => (place.includes('*') ? matchesGlob(each, place) : isIn(each, place))))?.entry;
  };
  const lost = [home, common].find((path) => path && closedBy(path));
  if (lost) throw new SomaError('E_PROFILE', `"${closedBy(lost)}" in deny_read closes ${lost}. No lead could work without it`);

  // Programs of node look no further on the PATH when they are not let into a folder, and `npm test` ends without a word.
  // Cryptexes are parts of macOS on a disk of their own, which can't be opened for a closed lead.
  const dirs = (env.PATH ?? '').split(':');
  const shut = unique(dirs.filter((dir) => dir.startsWith('/') && closedBy(dir)));
  const isOpen = (dir) => !dir.startsWith('/') || (!shut.includes(dir) && (!closed || (existsSync(dir) && !/cryptex/i.test(dir))));
  const PATH = dirs.filter(isOpen).join(':');

  const git = await gitNeeds(common, env, { full, closedBy });
  const shell = { ...pick(env, named), ...(env.PATH !== undefined && PATH !== env.PATH && { PATH }), ...(git.copy && { GIT_CONFIG_GLOBAL: keep(home, git.copy) }) };
  const names = new Set(deny.map(full));
  return {
    closed, webSearch, hosts: internet ? hosts : null, shell, shut,
    denied: deny.length > 0 ? [...deny, ...unique(places.map(({ place }) => place).filter((place) => !names.has(place))), canary(home)] : [],
    git: [...git.needs, ...(git.copy ? [shell.GIT_CONFIG_GLOBAL] : [])],
    readable: closed ? [...toolFolders(PATH, env.HOME), ...MACHINE.filter((dir) => existsSync(dir)), ...(common ? [common] : []), ...read].filter((path) => !closedBy(path)) : [],
    unnamed: [...deny.filter((entry) => entry.includes('*')).map((entry) => exampleOf(full(entry), common && dirname(dirname(common)))).filter(Boolean), ...(closed ? [paths(home).fleet, ...SHARED_TMP] : [])],
  };
}

/** Write a text to a file of its own in the state root, and return its name. */
function keep(home, text) {
  const file = join(dirname(paths(home).fleet), `gitconfig-${createHash('sha256').update(text).digest('hex').slice(0, 12)}`);
  if (!existsSync(file)) writeTextAtomic(file, text);
  return file;
}

// ------------------------------------------------------------------------------------------------------------ the profile

const withAccess = (names, access) => Object.fromEntries(names.map((name) => [name, access]));

/**
 * The limits as a permission profile of codex, in which the more specific path wins. `writable` is what may be written besides the
 * folder it works in and its temp folder, `locked` what may not although something above it may. Codex ignores a key that
 * it doesn't know without a word, so `stillReadable` tries what comes of it.
 */
export function profileOf({ closed, denied, git, readable, hosts }, { writable = [], locked = [], readOnly = false } = {}) {
  if (hosts && (hosts.length === 0 || !closed)) throw new SomaError('E_PROFILE', 'internet needs named hosts and a closed home');
  return {
    ...(!closed && { extends: readOnly ? ':read-only' : ':workspace' }), // both read the whole disk
    filesystem: {
      ...(closed
        // `:minimal` brings along the temp folders that everybody shares, for writing as well.
        ? { ':minimal': 'read', ':slash_tmp': 'deny', '/private/var/tmp': 'deny', ':project_roots': { '.': readOnly ? 'read' : 'write' }, ':tmpdir': 'write', ...withAccess(readable, 'read') }
        : { ':slash_tmp': 'read' }), // where the tmux sockets of every fleet are
      ...withAccess(denied, 'deny'), ...withAccess(git, 'read'), ...withAccess(writable, 'write'), ...withAccess(locked, 'read'),
    },
    ...(hosts && { network: { enabled: true, mode: 'limited', domains: withAccess(hosts, 'allow') } }),
  };
}

// ------------------------------------------------------------------------------------------------------------ in the sandbox

/** The line that says what went wrong. Codex may add advice to it that we would not give. */
export const errorIn = (stderr) => {
  const lines = stderr.trim().split('\n');
  return lines.find((line) => /^(error|fatal):/i.test(line)) ?? lines.at(-1);
};

/**
 * Run a command in codex's sandbox: it can write to `dir`, `tmp` and what `writable` names, reads what the lead may read, and
 * has no network. Resolves like `run`. Rejects when the sandbox did not come to an end of its own: a signal inside it ends in
 * an exit code, so one that hit codex itself came from outside.
 */
export async function runSandboxed(argv, { dir, tmp, env, limits, writable, locked, readOnly, more = {}, timeoutMs, signal }) {
  if (!limits) throw new SomaError('E_BAD_ARGUMENT', 'a sandbox needs the limits of its lead');
  mkdirSync(tmp, { recursive: true });
  const profile = profileOf({ ...limits, hosts: null }, { writable, locked, readOnly });
  const shell = Object.entries(limits.shell ?? {}).map(([name, value]) => `${name}=${value}`);
  // The shell's PATH is set in there: codex itself may be in a folder that a lead can't open.
  const ended = await run('codex', ['sandbox', '-P', 'soma', '-c', `permissions.soma=${tomlValue(profile)}`, '-C', dir, '--', ...(shell.length > 0 ? ['/usr/bin/env', ...shell] : []), ...argv], {
    cwd: dir, env: { ...leadEnv(env, { tmp }), ...more }, timeoutMs, signal, group: true, // killing `codex sandbox` alone would leave the command running
  });
  if (ended.code === null && !ended.timedOut) {
    throw new SomaError('E_SANDBOX', `the sandbox ${ended.signal ? `was ended by ${ended.signal}` : `could not be started: ${ended.stderr}`}`);
  }
  return ended;
}

const TRY = `for name in "$@"; do
  case "$name" in "~/"*) file="$HOME/\${name#??}";; *) file=$name;; esac
  if [ -d "$file" ]; then ls "$file" >/dev/null 2>&1 && printf '%s\\n' "$name"
  elif [ -e "$file" ]; then ( exec 3<"$file" ) 2>/dev/null && printf '%s\\n' "$name"
  fi
done
git config --list >/dev/null || exit 3
echo tried`;

/**
 * Which paths can be read although they should be closed? A newer codex could drop a rule, and nobody would notice. Nothing is
 * read, only opened. For a pattern one of the files that it closes is tried. And git has to work, or the lead could not do
 * anything.
 *
 * With `writable`, `locked` and `readOnly` it is the profile of the lead or orchestrator itself that is tried. Codex refuses
 * some, for example one with a writable path that goes through a link, and then none of its commands would start.
 */
export async function stillReadable(limits, { dir, tmp, env, ...profile }) {
  const names = [...limits.denied.filter((name) => !name.includes('*')), ...(limits.unnamed ?? [])];
  if (names.length === 0) return [];
  const { stdout, stderr, code } = await runSandboxed(['/bin/sh', '-c', TRY, 'sh', ...names], { dir, tmp, env, limits, ...profile, timeoutMs: 60_000 });
  if (code === 3) throw new SomaError('E_SANDBOX', `git can't open its settings under these limits: ${errorIn(stderr)}`);
  const lines = stdout.trim().split('\n');
  if (lines.pop() !== 'tried') throw new SomaError('E_SANDBOX', `the sandbox could not be tried: ${errorIn(stderr) || `exit ${code}`}`);
  return lines;
}

/** Nothing is started unless the limits hold. */
export async function mustHold(limits, where) {
  const open = await stillReadable(limits, where);
  if (open.length > 0) throw new SomaError('E_SANDBOX', `this codex lets it read ${open.join(', ')}, although deny_read says no. Nothing is started like that`);
}
