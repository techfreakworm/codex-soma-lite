// The limits of a lead: what it may not read and which hosts it reaches. Commands of ours that look at a lead's files run
// under the same limits.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { leadEnv, permissions, run, tomlValue } from './codex.mjs';
import { SomaError, paths } from './paths.mjs';

/** A file that no lead may read. There is nothing in it: it is there so that the rule can be tried on every machine. */
function canary(home) {
  const file = paths(home).fleet.replace(/fleet\.json$/, 'unreadable');
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'No lead can read this. Before each one starts, codex-soma tries it here.\n', { mode: 0o600 });
  }
  return file;
}

/** The limits that the settings give to leads of a repository, or to the orchestrator when there is none. */
export function limitsOf(home, { deny_read: denied }, { internet = false, hosts = [], web_search: webSearch = false } = {}) {
  return { denied: denied.length > 0 ? [...denied, canary(home)] : [], hosts: internet ? hosts : null, webSearch };
}

/**
 * Run a command in codex's sandbox: it can write to `dir` and `tmp`, reads what a lead may read, and has no network.
 * Resolves like `run`. Rejects when the sandbox did not come to an end of its own: a signal inside it ends in an exit code,
 * so one that hit codex itself came from outside.
 */
export async function runSandboxed(argv, { dir, tmp, env, limits: { denied = [] } = {}, more = {}, timeoutMs }) {
  mkdirSync(tmp, { recursive: true });
  const ended = await run('codex', ['sandbox', '-P', 'soma', '-c', `permissions.soma=${tomlValue(permissions(':workspace', { denied }))}`, '-C', dir, '--', ...argv], {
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
 * Which of the denied paths can be read all the same? Codex ignores a setting that it doesn't know without a word, so a newer
 * version could drop these rules and nobody would notice. Nothing is read, only opened. Patterns are left out.
 */
export async function stillReadable({ denied }, { dir, tmp, env }) {
  const names = denied.filter((name) => !name.includes('*'));
  if (names.length === 0) return [];
  const { stdout, stderr, code } = await runSandboxed(['/bin/sh', '-c', TRY, 'sh', ...names], { dir, tmp, env, limits: { denied }, timeoutMs: 60_000 });
  const lines = stdout.trim().split('\n');
  if (lines.pop() !== 'tried') throw new SomaError('E_SANDBOX', `the sandbox could not be tried: ${stderr.trim().split('\n').at(-1) || `exit ${code}`}`);
  return lines;
}
