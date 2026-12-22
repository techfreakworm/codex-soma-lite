import test from 'node:test';
import assert from 'node:assert/strict';
import { SomaError } from '../../lib/paths.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import { budgetFor, loadRegistry, mostTokens, raiseBudget, resolveHarness, validateHarness } from '../../lib/harness.mjs';

const code = (expected) => (e) => e instanceof SomaError && e.code === expected;
const config = structuredClone(DEFAULTS);
const report = (extra = {}) => ({ harness_id: 'H2', budget_class: 'iterate', max_iterations: 10, autonomy: 'decide-within-ticket', verify_command: 'npm test', plan_summary: 'x', ...extra });
const errorOf = (payload, options) => {
  const answer = validateHarness(payload, options);
  assert.equal(answer.ok, false, JSON.stringify(payload));
  return answer.error;
};

test('the registry holds the six harnesses of prompts/harnesses.json and cannot be changed', () => {
  const registry = loadRegistry();
  assert.deepEqual(Object.keys(registry), ['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  assert.throws(() => { registry.H1.budget_class = 'x'; }, TypeError);
  for (const [id, harness] of Object.entries(registry)) assert.ok(Object.hasOwn(config.budgets, harness.budget_class), `${id} names a budget class that exists`);
});

test('a harness is found by id or by name, however a model spells it', () => {
  for (const spelling of ['H2', 'h2', ' H2 ', 'H2 ITERATE-TO-GREEN', 'ITERATE-TO-GREEN', 'iterate to green', 'H2: iterate-to-green']) {
    assert.equal(resolveHarness(spelling)?.id, 'H2', spelling);
  }
  for (const spelling of ['H7', 'H22', 'H', '', 'green', 'H1 or H2', 'H1 or H9', 'constructor', null, undefined, 2]) assert.equal(resolveHarness(spelling), null, String(spelling));
  assert.equal(resolveHarness('H3').budget_class, 'iterate');
});

test('a proper report is accepted', () => {
  const { ok, harness } = validateHarness(report(), { previous: null });
  assert.equal(ok, true);
  assert.equal(harness.id, 'H2');
  assert.equal(validateHarness({ harness_id: 'H1', budget_class: 'standard' }).ok, true, 'the rest is optional');
  assert.equal(validateHarness(report({ max_iterations: 3 })).ok, true);
});

test('a refusal names the field and says what would be right', () => {
  assert.match(errorOf({ budget_class: 'iterate' }), /^harness_id.*H1 ONE-SHOT-PIPELINE.*H6 RESEARCH-SPIKE/);
  assert.match(errorOf(report({ harness_id: 'H9' })), /^harness_id.*"H9"/);
  assert.match(errorOf(report({ budget_class: undefined })), /^budget_class.*H2.*"iterate"/);
  assert.match(errorOf(report({ budget_class: 'standard' })), /^budget_class.*"iterate".*"standard"/);
  assert.match(errorOf(report({ max_iterations: 11 })), /^max_iterations.*10/);
  assert.match(errorOf({ harness_id: 'H4', budget_class: 'review', max_iterations: 4 }), /^max_iterations.*3/);
  for (const bad of ['many', 0, -1, 2.5]) assert.match(errorOf(report({ max_iterations: bad })), /^max_iterations/, String(bad));
});

test('a harness that is switched off is refused with its reason, and is not offered', () => {
  const error = errorOf({ harness_id: 'H5', budget_class: 'babysit' });
  assert.match(error, /^harness_id.*H5.*draft PRs/);
  assert.doesNotMatch(errorOf({ harness_id: 'nope' }), /H5/);
});

test('after the first report, another one must say that it replaces it', () => {
  const previous = { harness_id: 'H1' };
  assert.match(errorOf(report(), { previous }), /^supersedes.*H1/);
  assert.match(errorOf(report({ supersedes: 'yes' }), { previous }), /^supersedes/);
  assert.equal(validateHarness(report({ supersedes: true }), { previous }).ok, true);
  assert.equal(validateHarness(report({ supersedes: true }), { previous: null }).ok, true, 'harmless on the first one');
});

test('the budget class comes from the harness, else from the task, else it is standard', () => {
  const row = { harness: null, budget_class: null, caps: null };
  assert.deepEqual(budgetFor(row, config), { class: 'standard', tokens: 4000000, requests: 600, active_minutes: 480, source: 'default' });
  assert.deepEqual(budgetFor({ ...row, budget_class: 'research' }, config), { class: 'research', tokens: 2000000, requests: 300, active_minutes: 120, source: 'task' });
  assert.deepEqual(budgetFor({ ...row, budget_class: 'research', harness: 'H2' }, config), { class: 'iterate', tokens: 8000000, requests: 600, active_minutes: 720, source: 'harness' });
  assert.equal(budgetFor({ ...row, budget_class: 'gone-from-the-config' }, config).class, 'standard');
  assert.equal(budgetFor({ ...row, harness: 'H9' }, config).class, 'standard');
});

test('raised caps apply on top of the class, and never lower or switch on a cap', () => {
  const row = { harness: 'H6', budget_class: null, caps: { tokens: 3000000, requests: 1, active_minutes: null } };
  assert.deepEqual(budgetFor(row, config), { class: 'research', tokens: 3000000, requests: 300, active_minutes: 120, source: 'harness' });
  const babysit = { harness: null, budget_class: 'babysit', caps: { tokens: null, requests: 50, active_minutes: null } };
  assert.equal(budgetFor(babysit, config).requests, 0, 'off means no limit, so a number would be a cut');
});

test('raising a budget is "at least this much": repeats and lower values change nothing', () => {
  const row = { harness: 'H6', budget_class: null, caps: null };
  assert.equal(raiseBudget(row, { tokens: 5000000 }, config).tokens, 5000000);
  assert.deepEqual(row.caps, { tokens: 5000000, requests: null, active_minutes: null });
  raiseBudget(row, { tokens: 5000000 }, config);
  assert.equal(raiseBudget(row, { tokens: 10, requests: 400 }, config).tokens, 5000000);
  assert.deepEqual(row.caps, { tokens: 5000000, requests: 400, active_minutes: null });
  row.harness = 'H2';
  assert.equal(budgetFor(row, config).tokens, 8000000, 'a harness with a larger class wins over an older raise');
});

test('a raise needs at least one sensible number', () => {
  const row = { harness: null, budget_class: null, caps: null };
  for (const bad of [{}, { tokens: 0 }, { tokens: -5 }, { tokens: '9' }, { requests: 1.5 }, { tokens: NaN }, { minutes: 5 }]) {
    assert.throws(() => raiseBudget(row, bad, config), code('E_BAD_ARGUMENT'), JSON.stringify(bad));
  }
  assert.equal(row.caps, null);
  assert.equal(raiseBudget(row, { tokens: null, active_minutes: 500.5 }, config).active_minutes, 500.5);
});

test('the most a task can use counts what a lead may still choose, its own class and raised caps', () => {
  const config = structuredClone(DEFAULTS); // the largest class that a lead can choose has 8M
  config.budgets.huge = { tokens: 50_000_000, requests: 0, active_minutes: 0 };
  config.budgets.open = { tokens: 0, requests: 5, active_minutes: 0 };
  assert.equal(mostTokens({}, config), 8_000_000);
  assert.equal(mostTokens({ harness: 'H1' }, config), 8_000_000, 'it can change its mind');
  assert.equal(mostTokens({ budget_class: 'huge' }, config), 50_000_000);
  assert.equal(mostTokens({ caps: { tokens: 30_000_000 } }, config), 30_000_000);
  assert.equal(mostTokens({ budget_class: 'open' }, config), Infinity);
  config.budgets.review.tokens = 0;
  assert.equal(mostTokens({}, config), Infinity, 'a class without a cap can be chosen by any lead');
});
