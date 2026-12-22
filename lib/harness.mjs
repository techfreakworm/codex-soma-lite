// The loop harnesses a lead chooses from, and the budget that comes with each.
import { readFileSync } from 'node:fs';
import { SomaError } from './paths.mjs';

const FILE = new URL('../prompts/harnesses.json', import.meta.url);
const CAPS = ['tokens', 'requests', 'active_minutes'];
let registry;

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

/** prompts/harnesses.json, read once: `{H1: {name, budget_class, iteration, …}, …}`. */
export function loadRegistry() {
  registry ??= deepFreeze(JSON.parse(readFileSync(FILE, 'utf8')));
  return registry;
}

const lettersOf = (text) => text.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The harness that a report names by id, by name or by both, as `{id, ...entry}`. Null when it names none, or several. */
export function resolveHarness(idOrName) {
  if (typeof idOrName !== 'string') return null;
  const entries = Object.entries(loadRegistry());
  const ids = new Set(idOrName.toUpperCase().match(/\bH\d+\b/g));
  const found = ids.size > 0
    ? entries.filter(([id]) => ids.size === 1 && ids.has(id))
    : entries.filter(([, entry]) => lettersOf(entry.name) === lettersOf(idOrName));
  return found.length === 1 ? { id: found[0][0], ...found[0][1] } : null;
}

const quote = (value) => JSON.stringify(value) ?? String(value);

/**
 * Check a HARNESS report. `previous` is the lead's last accepted one, or null. Answers `{ok: true, harness}` or
 * `{ok: false, error}`; the error starts with the field to fix, because the lead has to act on it.
 */
export function validateHarness(payload, { previous = null } = {}) {
  const no = (error) => ({ ok: false, error });
  const harness = resolveHarness(payload.harness_id);
  if (!harness) {
    const choices = Object.entries(loadRegistry()).filter(([, h]) => h.enabled !== false).map(([id, h]) => `${id} ${h.name}`);
    return no(`harness_id must name one of ${choices.join(', ')}; got ${quote(payload.harness_id)}`);
  }
  if (harness.enabled === false) return no(`harness_id: ${harness.id} is switched off (${harness.disabled_reason}). Choose another harness`);
  if (payload.budget_class !== harness.budget_class) return no(`budget_class: ${harness.id} uses "${harness.budget_class}", got ${quote(payload.budget_class)}`);
  const wanted = payload.max_iterations;
  if (wanted !== undefined && wanted !== null) {
    if (!Number.isInteger(wanted) || wanted < 1) return no(`max_iterations must be a whole number, got ${quote(wanted)}`);
    const cap = harness.iteration.max_iterations;
    if (cap !== undefined && wanted > cap) return no(`max_iterations: ${harness.id} allows at most ${cap}, got ${wanted}`);
  }
  if (previous && payload.supersedes !== true) return no(`supersedes must be true, because this replaces your ${previous.harness_id} report`);
  return { ok: true, harness };
}

/**
 * The budget of a row: `{class, tokens, requests, active_minutes, source}`. The class comes from the harness the lead chose,
 * else from the task, else it is "standard". Caps raised by hand apply on top. 0 means that a cap is off.
 */
export function budgetFor(row, config) {
  const chosen = row.harness ? loadRegistry()[row.harness]?.budget_class : undefined;
  const known = (name) => typeof name === 'string' && Object.hasOwn(config.budgets, name);
  const [name, source] = known(chosen) ? [chosen, 'harness'] : known(row.budget_class) ? [row.budget_class, 'task'] : ['standard', 'default'];
  const caps = Object.fromEntries(CAPS.map((cap) => {
    const base = config.budgets[name][cap];
    return [cap, base === 0 ? 0 : Math.max(base, row.caps?.[cap] ?? 0)];
  }));
  return { class: name, ...caps, source };
}

/** The most tokens this task can use, whatever its lead decides: any class that a harness has, its own, and raised caps. */
export function mostTokens(row, config) {
  const choices = Object.values(loadRegistry()).filter(({ enabled }) => enabled !== false).map((harness) => config.budgets[harness.budget_class].tokens);
  const all = [...choices, budgetFor(row, config).tokens, budgetFor({ ...row, harness: null }, config).tokens];
  return all.includes(0) ? Infinity : Math.max(...all, row.caps?.tokens ?? 0);
}

/**
 * Raise caps of a row to at least the given values, in place, and return its budget. The numbers are new caps, not
 * additions, so giving them twice changes nothing.
 */
export function raiseBudget(row, given, config) {
  const wanted = Object.entries(given).filter(([, value]) => value !== undefined && value !== null);
  if (wanted.length === 0) throw new SomaError('E_BAD_ARGUMENT', `give at least one new cap: ${CAPS.join(', ')}`);
  for (const [cap, value] of wanted) {
    if (!CAPS.includes(cap)) throw new SomaError('E_BAD_ARGUMENT', `"${cap}" is not a cap: ${CAPS.join(', ')}`);
    const fine = cap === 'active_minutes' ? Number.isFinite(value) && value > 0 : Number.isInteger(value) && value > 0;
    if (!fine) throw new SomaError('E_BAD_ARGUMENT', `${cap} must be a number above 0, got ${quote(value)}`);
  }
  const now = budgetFor(row, config);
  for (const [cap, value] of wanted) {
    if (value > now[cap]) row.caps = { tokens: null, requests: null, active_minutes: null, ...row.caps, [cap]: value };
  }
  return budgetFor(row, config);
}
