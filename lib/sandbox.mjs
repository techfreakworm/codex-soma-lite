// The limits of a lead: what it may read, and which hosts it reaches. Commands of ours that look at a lead's files run under
// the same limits, but never with a network.
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { leadEnv, run, tomlValue } from './codex.mjs';
import { SomaError, paths } from './paths.mjs';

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

/** Every file that git takes its settings from, includes included. Git ends at once when it can't open one of them. */
async function gitFiles(common, env) {
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_')));
  const { stdout } = await run('git', ['config', '--list', '--show-origin', '--includes', '-z'], { cwd: '/', env: { ...inherited, ...(common && { GIT_DIR: common }) } });
  const files = stdout.split('\0').filter((part) => part.startsWith('file:/')).map((part) => part.slice(5));
  return ['~/.config/git', '~/.gitconfig', ...new Set(files.filter((file) => file.startsWith(`${env.HOME}/`)))];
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

/**
 * The limits that the settings give to the leads of a repository, or to the orchestrator when there is none.
 *
 *   open     it reads everything except what `deny_read` lists
 *   closed   it reads its own files, its repository, git's settings, the tools on the PATH and what `read` adds, and
 *            still nothing that `deny_read` lists. With internet on it is always so: what a lead can't read, no page and no
 *            package can trick it into sending out
 *
 * `common` is the repository's git folder.
 */
export async function limitsOf(home, { deny_read: deny }, { internet = false, hosts = [], web_search: webSearch = false, home: mode, read = [] } = {}, { env = process.env, common } = {}) {
  const closed = internet || mode === 'closed';
  const full = (path) => path.replace(/^~(?=\/)/, env.HOME);
  const plain = deny.filter((path) => !path.includes('*')).map(full);
  const isDenied = (path) => plain.some((each) => full(path) === each || full(path).startsWith(`${each}/`)); // for codex the longer path wins
  return {
    closed, webSearch, hosts: internet ? hosts : null,
    denied: deny.length > 0 ? [...deny, canary(home)] : [],
    git: await gitFiles(common, env),
    readable: closed ? [...toolFolders(env.PATH ?? '', env.HOME), ...MACHINE.filter((dir) => existsSync(dir)), ...(common ? [common] : []), ...read.filter((path) => !isDenied(path))] : [],
    unmentioned: closed ? paths(home).fleet : null,
  };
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
        ? { ':minimal': 'read', ':project_roots': { '.': readOnly ? 'read' : 'write' }, ':tmpdir': 'write', ...withAccess(readable, 'read') }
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
export async function runSandboxed(argv, { dir, tmp, env, limits, writable, locked, more = {}, timeoutMs }) {
  if (!limits) throw new SomaError('E_BAD_ARGUMENT', 'a sandbox needs the limits of its lead');
  mkdirSync(tmp, { recursive: true });
  const profile = profileOf({ ...limits, hosts: null }, { writable, locked });
  const ended = await run('codex', ['sandbox', '-P', 'soma', '-c', `permissions.soma=${tomlValue(profile)}`, '-C', dir, '--', ...argv], {
    cwd: dir, env: { ...leadEnv(env, { tmp }), ...more }, timeoutMs, group: true, // killing `codex sandbox` alone would leave the command running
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
echo tried`;

/**
 * Which paths can be read although they should be closed? A newer codex could drop a rule, and nobody would notice. Nothing is
 * read, only opened. Patterns are left out. For a closed lead, a file that no rule mentions is tried as well.
 *
 * With `writable` and `locked` it is the profile of the lead itself that is tried. Codex refuses some, for example one with a
 * writable path that goes through a link, and then none of the lead's commands would start.
 */
export async function stillReadable(limits, { dir, tmp, env, writable, locked }) {
  const names = [...limits.denied.filter((name) => !name.includes('*')), ...(limits.unmentioned ? [limits.unmentioned] : [])];
  if (names.length === 0) return [];
  const { stdout, stderr, code } = await runSandboxed(['/bin/sh', '-c', TRY, 'sh', ...names], { dir, tmp, env, limits, writable, locked, timeoutMs: 60_000 });
  const lines = stdout.trim().split('\n');
  if (lines.pop() !== 'tried') throw new SomaError('E_SANDBOX', `the sandbox could not be tried: ${errorIn(stderr) || `exit ${code}`}`);
  return lines;
}
