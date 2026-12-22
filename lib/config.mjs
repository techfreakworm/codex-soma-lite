// codex-soma.json: the operator's settings, laid over the defaults key by key.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, matchesGlob, relative } from 'node:path';
import { SomaError, isValidRepoKey, paths, realPath } from './paths.mjs';

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

/**
 * Can internet or web search be switched on? Not before it is proven that a lead can't read Keychain passwords, because
 * either one could carry them out.
 */
export const INTERNET_READY = false;

/**
 * What no lead may read: keys, logins, browser data and what was typed in a shell. These are the places that we know of, and
 * no list has them all; a closed home is for those who need more than that. `~` is the operator's home. A name with
 * `*` stands for files on that level only, so a folder needs `/**` as well. `[!.]*` leaves out dot folders, and with them the
 * worktrees in ~/.codex-soma: a lead may read an .env of its own, but not that of another project.
 *
 * ~/.yarnrc.yml can hold a login too, but isn't here: yarn does nothing at all when it can't open that file.
 */
const DENY_READ = [
  '~/.ssh', '~/.gnupg', '~/.aws', '~/.azure', '~/.kube', '~/.docker', '~/.config', '~/.netrc', '~/.npmrc', '~/.pypirc', '~/.git-credentials',
  '~/.oci', '~/.terraform.d', '~/.android', '~/.gradle/gradle.properties', '~/.m2/settings.xml', '~/.cargo/credentials', '~/.cargo/credentials.toml', '~/.gem/credentials', '~/.composer/auth.json',
  '~/.pgpass', '~/.my.cnf', '~/.vault-token', '~/.s3cfg', '~/.boto', '~/.databrickscfg', '~/.kaggle/kaggle.json',
  '~/.cache/huggingface/token', '~/.cache/huggingface/stored_tokens', // beside them are the models, which a lead can't fetch again
  '~/.codex', '~/.claude*', '~/.claude*/**', '~/.gemini', '~/.local/share/opencode', '~/.env*', '~/[!.]*/**/.env*',
  '~/Library/Keychains', '~/.local/share/keyrings', '~/.password-store',
  '~/.zsh_history', '~/.zsh_sessions', '~/.bash_history', '~/.local/share/fish', '~/.python_history', '~/.node_repl_history', '~/.psql_history', '~/.mysql_history',
  '~/Library/Cookies', '~/Library/Safari', '~/.mozilla',
  ...['Arc', 'BraveSoftware', 'Chromium', 'Firefox', 'Google', 'Microsoft Edge', 'Vivaldi', 'com.operasoftware.Opera', 'Slack', 'Code'].map((name) => `~/Library/Application Support/${name}`),
];

/**
 * The best-known hosts where anybody can publish. With one of them, a tricked lead could leave there what it reads. PyPI takes
 * uploads on hosts of their own, so pypi.org is fine.
 */
const PUBLIC_HOSTS = [
  'github.com', 'gist.github.com', 'api.github.com', 'uploads.github.com', '*.pkg.github.com', '*.githubusercontent.com', 'ghcr.io',
  'gitlab.com', 'registry.gitlab.com', 'bitbucket.org', 'api.bitbucket.org', 'codeberg.org', 'huggingface.co',
  'registry.npmjs.org', 'registry.yarnpkg.com', 'upload.pypi.org', 'test.pypi.org', 'crates.io', 'rubygems.org', 'registry-1.docker.io',
  '*.amazonaws.com', 'storage.googleapis.com', '*.blob.core.windows.net',
];

export const DEFAULTS = deepFreeze({
  max_leads: 2,
  tick_ms: 5000,
  admission_stagger_s: 15,
  blocked_slot_minutes: 30,
  stall_minutes: 30,
  ask_wait_s: 20,
  freeze_at_percent: 95,
  setup_timeout_s: 900,
  verify_timeout_s: 900,
  forbid_trailers: true,
  nudge_max: 3,
  orch_wake_on: 'urgent',
  orch_coalesce_s: 10,
  toast_batch_s: 10,
  retry_delays_s: [30, 120, 600],
  usage_limit_fallback_s: 1800,
  meter_interval_s: 5,
  stop_grace_s: 10,
  mailbox_poll_ms: 1000,
  launch_grace_s: 15,
  blind_after_s: 30,
  wake_debounce_s: 30,
  lease_stale_s: 600,
  lead: { model: 'gpt-6.3-astra', effort: 'high' },
  orch: { model: 'gpt-6.3-astra', effort: 'high', tokens: 3000000 },
  revive: { max: 3, cooldown_s: [60, 300, 900] },
  budgets: {
    research: { tokens: 2000000, requests: 300, active_minutes: 120 },
    standard: { tokens: 4000000, requests: 600, active_minutes: 480 },
    iterate: { tokens: 8000000, requests: 600, active_minutes: 720 },
    review: { tokens: 5000000, requests: 600, active_minutes: 600 },
    babysit: { tokens: 2000000, requests: 0, active_minutes: 0 },
  },
  deny_read: DENY_READ,
  repos: {},
});

const repoDefaults = () => ({ base_branch: 'main', setup: '', env: [], home: 'open', read: [], internet: false, hosts: [], web_search: false });
const CAPS = ['tokens', 'requests', 'active_minutes'];
const CLASS_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

// A rule returns what the value must be, or null when it is fine. Waits take fractions, so tests can shrink them.
const isNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const whole = (min, max) => (v) => (Number.isInteger(v) && v >= min && v <= max ? null : `must be a whole number from ${min} to ${max}`);
const between = (min, max) => (v) => (isNumber(v) && v >= min && v <= max ? null : `must be a number from ${min} to ${max}`);
const atLeast0 = (v) => (isNumber(v) && v >= 0 ? null : 'must be a number, 0 or more');
const above0 = (v) => (isNumber(v) && v > 0 ? null : 'must be a number above 0');
const oneOf = (...allowed) => (v) => (allowed.includes(v) ? null : `must be one of ${allowed.map((a) => JSON.stringify(a)).join(', ')}`);
const text = (v) => (typeof v === 'string' && v.trim() !== '' ? null : 'must be a non-empty string');
const absolutePath = (v) => (typeof v === 'string' && isAbsolute(v) ? null : 'must be an absolute path ("~" is not expanded)');
const flag = (v) => (typeof v === 'boolean' ? null : 'must be true or false');
const branchName = (v) => (typeof v === 'string' && /^[^\s\-~^:?*[\\][^\s~^:?*[\\]*$/.test(v) ? null : 'must be a branch name');
// "docs.python.org", or "*.python.org" for everything below python.org
const HOST = /^(\*\.(?=[^.]+\.))?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const hostNames = (v) => (Array.isArray(v) && v.every((host) => typeof host === 'string' && HOST.test(host)) ? null
  : 'must be a list of host names in lower case, such as "docs.python.org" or "*.python.org", without "https://", port or path');
/** Something in the home or on the disk, but not the whole of either. */
const isPart = (path) => {
  if (typeof path !== 'string' || !/^~?\//.test(path)) return false;
  const names = path.split('/').slice(1);
  return !names.includes('..') && names.some((name) => !['', '*', '**'].includes(name));
};
const deniedPaths = (v) => (v === false || (Array.isArray(v) && v.every(isPart)) ? null
  : 'must be a list of paths that begin with "/" or "~/" and are less than the whole home or disk, or false to deny nothing');
// Codex takes patterns only for what is denied, and does not start with one here.
const readablePaths = (v) => (Array.isArray(v) && v.every((path) => isPart(path) && !path.includes('*')) ? null
  : 'must be a list of paths that begin with "/" or "~/", without "*", and are less than the whole home or disk');
const seconds = (v) => (Array.isArray(v) && v.length > 0 && v.every((n) => atLeast0(n) === null) ? null : 'must be a list of seconds, for example [60, 300, 900]');

const BUDGET = { tokens: atLeast0, requests: atLeast0, active_minutes: atLeast0 };
const RULES = {
  max_leads: whole(1, 100),
  tick_ms: above0,
  admission_stagger_s: atLeast0,
  blocked_slot_minutes: atLeast0,
  stall_minutes: above0,
  ask_wait_s: between(0, 25), // Codex hands a call back to the model after about 30 s, and the model then polls it
  freeze_at_percent: between(1, 100),
  setup_timeout_s: above0,
  verify_timeout_s: above0,
  forbid_trailers: flag,
  nudge_max: whole(0, 100),
  orch_wake_on: oneOf('urgent'),
  orch_coalesce_s: atLeast0,
  toast_batch_s: atLeast0,
  retry_delays_s: seconds,
  usage_limit_fallback_s: atLeast0,
  meter_interval_s: above0,
  stop_grace_s: atLeast0,
  mailbox_poll_ms: above0,
  launch_grace_s: atLeast0,
  blind_after_s: between(0, 300), // it can be shortened for tests, but not switched off
  wake_debounce_s: atLeast0,
  lease_stale_s: above0,
  lead: { model: text, effort: text },
  orch: { model: text, effort: text, tokens: above0 },
  revive: { max: whole(0, 100), cooldown_s: seconds },
  deny_read: deniedPaths,
};
const command = (v) => (typeof v === 'string' ? null : 'must be one shell command as a string');
/** No filter knows every name that a secret can have. PAT and DSN are only words of their own: many paths have those letters in their names. */
const SECRET = /KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|SESSION|(^|_)(PAT|DSN)(_|$)/i;
const OURS = /^(HOME|PATH|SHELL|USER|LOGNAME|LANG|TERM|TMPDIR|TMPPREFIX|SSH_AUTH_SOCK|npm_config_cache|(CODEX|GIT|TMUX)(_.*)?)$/;
/** Names only. A value in this file would be one more place where a secret can lie around. */
const variables = (v) => {
  if (!Array.isArray(v) || !v.every((name) => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    return 'must be a list of names of environment variables, such as "JAVA_HOME"; their values come from the shell in which you run "codex-soma up"';
  }
  const ours = v.find((name) => OURS.test(name));
  if (ours) return `can't have "${ours}": codex-soma sets it itself, or keeps it from leads on purpose`;
  const secret = v.find((name) => SECRET.test(name));
  return secret ? `can't have "${secret}": it looks like a secret, and whatever a lead sees goes to the model provider` : null;
};
const REPO = { path: absolutePath, base_branch: branchName, setup: command, env: variables, home: oneOf('open', 'closed'), read: readablePaths, internet: flag, hosts: hostNames, web_search: flag, model: text, effort: text };

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Lay `given` over `base` along `rules`, collecting problems and unknown keys under their dotted names. */
function overlay(base, given, rules, prefix, found) {
  if (!isObject(given)) {
    found.problems.push(`${prefix.slice(0, -1)} must be an object`);
    return base;
  }
  const out = { ...base };
  for (const [key, value] of Object.entries(given)) {
    const name = prefix + key;
    if (!Object.hasOwn(rules, key)) {
      found.warnings.push(`"${name}" in codex-soma.json is not a setting, so it has no effect`);
    } else if (typeof rules[key] === 'function') {
      const problem = rules[key](value);
      if (problem) found.problems.push(`${name} ${problem}, got ${JSON.stringify(value)}`);
      else out[key] = value;
    } else {
      out[key] = overlay(out[key], value, rules[key], `${name}.`, found);
    }
  }
  return out;
}

function budgets(given, found) {
  const out = structuredClone(DEFAULTS.budgets);
  if (given === undefined) return out;
  if (!isObject(given)) {
    found.problems.push('budgets must be an object');
    return out;
  }
  for (const [name, caps] of Object.entries(given)) {
    if (!CLASS_NAME.test(name)) {
      found.warnings.push(`"budgets.${name}" in codex-soma.json is not a usable class name, so it has no effect`);
      continue;
    }
    const before = found.problems.length;
    const merged = overlay(out[name] ?? {}, caps, BUDGET, `budgets.${name}.`, found);
    for (const cap of CAPS) {
      if (merged[cap] === undefined && found.problems.length === before) found.problems.push(`budgets.${name}.${cap} is missing (0 turns a cap off)`);
    }
    if (found.problems.length > before) continue;
    if (CAPS.every((cap) => merged[cap] === 0)) found.problems.push(`budgets.${name} has every cap off, so nothing would stop its lead`);
    else out[name] = merged;
  }
  return out;
}

function repos(given, found) {
  const out = {};
  if (given === undefined) return out;
  if (!isObject(given)) {
    found.problems.push('repos must be an object');
    return out;
  }
  for (const [key, repo] of Object.entries(given)) {
    if (!isValidRepoKey(key)) {
      found.problems.push(`repos.${key} is not a usable key: letters, digits, ".", "_" and "-", not starting with "." or "-"`);
      continue;
    }
    if (isObject(repo) && !('path' in repo)) found.problems.push(`repos.${key}.path is missing`);
    out[key] = overlay(repoDefaults(), repo, REPO, `repos.${key}.`, found);
  }
  return out;
}

const userHome = () => process.env.HOME || homedir();
const inFull = (path) => realPath(path.replace(/^~/, userHome));
const isWithin = (path, folder) => relative(inFull(folder), inFull(path)).split('/')[0] !== '..';
/** The entry of `denied` that closes `path`, if any. */
const closedBy = (path, denied) => denied.find((entry) => (entry.includes('*') ? matchesGlob(inFull(path), inFull(entry)) : isWithin(path, entry)));

/** Do two entries let the same host through? Without its star, "*.x.org" is the ending of every name below x.org. */
function overlap(...entries) {
  const [a, b] = entries.map((entry) => entry.replace('*', ''));
  return a === b || (a.startsWith('.') && b.endsWith(a)) || (b.startsWith('.') && a.endsWith(b));
}

const listed = (names) => [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' and ');

/** The variables that any repository names in `env`. */
export const variablesIn = ({ repos }) => [...new Set(Object.values(repos).flatMap(({ env }) => env))];

/** The network of a lead in the words its prompt uses. */
export const describeNetwork = ({ internet, hosts }) => (internet ? `on, but only for ${listed(hosts)}` : 'off');

/**
 * Look at the settings of one repository together. A lead that reaches the web always gets a closed home: what it can't read,
 * no page and no package can trick it into sending out. `given` is the repository as the file has it.
 */
function combine(key, repo, given, { home, denied, found }) {
  const { internet, web_search, hosts, read } = repo;
  const name = (setting) => `repos.${key}.${setting}`;
  const problem = (text) => found.problems.push(text);
  const warning = (setting, text) => found.warnings.push(`"${name(setting)}" in codex-soma.json ${text}`);

  const web = internet ? 'internet' : web_search ? 'web_search' : null;
  if (web) {
    if (denied.length === 0) problem(`deny_read can't be off while ${name(web)} is on: a page or a package could trick a lead into sending out the keys it reads`);
    if (given.home === 'open') warning('home', `has no effect while ${name(web)} is on: the home is always closed then`);
    repo.home = 'closed';
  }

  const open = hosts.filter((host) => PUBLIC_HOSTS.some((known) => overlap(host, known)));
  if (internet && hosts.length === 0) problem(`${name('internet')} needs at least one entry in hosts`);
  if (internet && open.length > 0) warning('hosts', `names ${listed(open)}, where anybody can publish: a tricked lead could send out what it reads`);
  if (!internet && hosts.length > 0) warning('hosts', `has no effect while ${name('internet')} is off`);

  if (repo.home === 'open' && read.length > 0) warning('read', `has no effect while ${name('home')} is "open": leads read everything but the keys then`);
  // Left in, such an entry would open what is denied: codex follows links, and lets the longer path win.
  repo.read = read.filter((path) => {
    const entry = closedBy(path, denied);
    if (entry) warning('read', `names "${path}", but "${entry}" is closed to every lead (deny_read)`);
    return !entry;
  });
  for (const path of repo.read) {
    if (isWithin(userHome(), path)) problem(`${name('read')} names "${path}", which opens the whole home`);
    else if (isWithin(home, path) || isWithin(path, home)) problem(`${name('read')} names "${path}", which opens the state root, where the work of all leads is`);
  }
}

/** The settings, or the defaults when they are damaged. For all that stops a lead or tidies up after it, which has to work then too. */
export function settingsOf(home) {
  try {
    return loadConfig(home).config;
  } catch {
    return DEFAULTS;
  }
}

/**
 * The settings in effect: `{config, warnings}`. A missing file means the defaults. Broken values throw
 * `E_CONFIG_INVALID` with every problem listed; a key nobody reads is only a warning. `deny_read` is the whole list, the
 * built-in one included. `internetReady` is for tests.
 */
export function loadConfig(home, { internetReady = INTERNET_READY } = {}) {
  const file = paths(home).config;
  let given = {};
  try {
    given = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    if (e instanceof SyntaxError) throw new SomaError('E_CONFIG_JSON', `${file} is not valid JSON: ${e.message}`);
    if (e.code !== 'ENOENT') throw e;
  }
  if (!isObject(given)) throw new SomaError('E_CONFIG_INVALID', `${file} must contain one JSON object`);

  const found = { problems: [], warnings: [] };
  const { budgets: givenBudgets, repos: givenRepos, ...rest } = given;
  const config = overlay(structuredClone(DEFAULTS), rest, RULES, '', found);
  config.budgets = budgets(givenBudgets, found);
  config.repos = repos(givenRepos, found);
  config.deny_read = config.deny_read === false ? [] : [...new Set([...DEFAULTS.deny_read, ...config.deny_read])];
  // Leads have to read what is in these folders: their worktrees, and what git keeps in the repository.
  for (const [name, folder] of [['the state root', home], ...Object.entries(config.repos).map(([key, repo]) => [`repos.${key}.path`, repo.path])]) {
    const entry = folder && closedBy(join(folder, 'any/file'), config.deny_read);
    if (entry) found.problems.push(`${name} is inside "${entry}", which no lead may read (deny_read)`);
  }
  for (const [key, repo] of Object.entries(config.repos)) combine(key, repo, givenRepos[key], { home, denied: config.deny_read, found });
  const online = Object.entries(config.repos).flatMap(([key, repo]) => ['internet', 'web_search'].filter((way) => repo[way]).map((way) => `repos.${key}.${way}`));
  if (!internetReady && online.length > 0) {
    found.problems.push(`${listed(online)} can't be on. Internet and web search for leads are not available yet: it isn't proven that a lead can't read Keychain passwords, and either one could carry them out. See RUNBOOK.`);
  }
  if (found.problems.length > 0) {
    const error = new SomaError('E_CONFIG_INVALID', `${file}: ${found.problems.join('; ')}`);
    error.problems = found.problems;
    throw error;
  }
  return { config, warnings: found.warnings };
}
