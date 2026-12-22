// codex-soma.json: the operator's settings, laid over the defaults key by key.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { SomaError, isValidRepoKey, paths } from './paths.mjs';

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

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
  repos: {},
});

const REPO_DEFAULTS = { base_branch: 'main', setup: '' };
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
const branchName = (v) => (typeof v === 'string' && /^[^\s\-~^:?*[\\][^\s~^:?*[\\]*$/.test(v) ? null : 'must be a branch name');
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
  forbid_trailers: (v) => (typeof v === 'boolean' ? null : 'must be true or false'),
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
  wake_debounce_s: atLeast0,
  lease_stale_s: above0,
  lead: { model: text, effort: text },
  orch: { model: text, effort: text, tokens: above0 },
  revive: { max: whole(0, 100), cooldown_s: seconds },
};
const command = (v) => (typeof v === 'string' ? null : 'must be one shell command as a string');
const REPO = { path: absolutePath, base_branch: branchName, setup: command, model: text, effort: text };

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
    out[key] = overlay(REPO_DEFAULTS, repo, REPO, `repos.${key}.`, found);
  }
  return out;
}

/**
 * The settings in effect: `{config, warnings}`. A missing file means the defaults. Broken values throw
 * `E_CONFIG_INVALID` with every problem listed; a key nobody reads is only a warning.
 */
export function loadConfig(home) {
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
  if (found.problems.length > 0) {
    const error = new SomaError('E_CONFIG_INVALID', `${file}: ${found.problems.join('; ')}`);
    error.problems = found.problems;
    throw error;
  }
  return { config, warnings: found.warnings };
}
