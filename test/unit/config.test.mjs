import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, paths } from '../../lib/paths.mjs';
import { DEFAULTS, loadConfig } from '../../lib/config.mjs';

const homeWith = (content) => {
  const home = mkdtempSync(join(world.tmp, 'config-'));
  if (content !== undefined) writeFileSync(paths(home).config, typeof content === 'string' ? content : JSON.stringify(content));
  return home;
};
const load = (content) => loadConfig(homeWith(content)).config;
const refuses = (content, key) => assert.throws(
  () => loadConfig(homeWith(content)),
  (e) => e instanceof SomaError && e.code === 'E_CONFIG_INVALID' && e.message.includes(key),
  `${JSON.stringify(content)} should name ${key}`,
);

test('without a file the defaults apply, and nothing is warned about', () => {
  const { config, warnings } = loadConfig(homeWith());
  assert.deepEqual(config, structuredClone(DEFAULTS));
  assert.deepEqual(warnings, []);
  assert.deepEqual(config.repos, {});
  assert.equal(config.max_leads, 2);
  assert.equal(config.ask_wait_s, 20);
  assert.deepEqual(config.budgets.iterate, { tokens: 8000000, requests: 600, active_minutes: 720 });
});

test('the defaults cannot be changed through a loaded config', () => {
  load().budgets.standard.tokens = 1;
  assert.equal(DEFAULTS.budgets.standard.tokens, 4000000);
  assert.throws(() => { DEFAULTS.max_leads = 9; }, TypeError);
});

test('the file overrides single keys, nested ones included', () => {
  const config = load({ max_leads: 5, lead: { effort: 'low' }, budgets: { standard: { tokens: 9 } }, revive: { cooldown_s: [1] } });
  assert.equal(config.max_leads, 5);
  assert.deepEqual(config.lead, { model: DEFAULTS.lead.model, effort: 'low' });
  assert.deepEqual(config.budgets.standard, { tokens: 9, requests: 600, active_minutes: 480 });
  assert.deepEqual(config.revive, { max: 3, cooldown_s: [1] }, 'lists are replaced, not merged');
});

test('a repo needs an absolute path; base branch and setup have defaults', () => {
  assert.deepEqual(load({ repos: { app: { path: '/abs/app' } } }).repos.app, { path: '/abs/app', base_branch: 'main', setup: '' });
  const full = { path: '/abs/app', base_branch: 'develop', setup: 'npm ci', model: 'gpt-6-luna', effort: 'low' };
  assert.deepEqual(load({ repos: { app: full } }).repos.app, full);
  refuses({ repos: { app: { path: '/a', model: '' } } }, 'repos.app.model');
  refuses({ repos: { app: {} } }, 'repos.app.path');
  refuses({ repos: { app: { path: 'rel/app' } } }, 'repos.app.path');
  refuses({ repos: { app: { path: '~/app' } } }, 'repos.app.path');
  refuses({ repos: { app: { path: '/a', setup: ['npm', 'ci'] } } }, 'repos.app.setup');
  refuses({ repos: { app: { path: '/a', base_branch: '--upload-pack=x' } } }, 'repos.app.base_branch');
  refuses({ repos: { '../up': { path: '/a' } } }, '../up');
  refuses({ repos: { app: '/abs/app' } }, 'repos.app');
});

test('broken JSON and broken values are different errors, and both name the file', () => {
  const home = homeWith('{ "max_leads": 2, }');
  assert.throws(() => loadConfig(home), (e) => e.code === 'E_CONFIG_JSON' && e.message.includes(paths(home).config));
  refuses([], 'codex-soma.json');
  refuses('null', 'codex-soma.json');
});

test('every setting is checked, and the message names its key', () => {
  for (const [key, bad] of Object.entries({
    max_leads: [0, 1.5, '2', -1, null], tick_ms: [0, -5, '5000'], admission_stagger_s: [-1], blocked_slot_minutes: [-1, 'x'],
    stall_minutes: [0], ask_wait_s: [26, -1], freeze_at_percent: [0, 101], setup_timeout_s: [0], verify_timeout_s: [0],
    forbid_trailers: ['yes', 1], orch_wake_on: ['sometimes'], orch_coalesce_s: [-1], nudge_max: [-1, 0.5],
    toast_batch_s: [-1], retry_delays_s: [[], [30, 'x'], 30], usage_limit_fallback_s: [-1], meter_interval_s: [0], stop_grace_s: [-1],
    mailbox_poll_ms: [0], launch_grace_s: [-1], wake_debounce_s: [-1], lease_stale_s: [0],
  })) for (const value of bad) refuses({ [key]: value }, key);
  refuses({ lead: { model: '' } }, 'lead.model');
  refuses({ orch: { effort: 3 } }, 'orch.effort');
  refuses({ orch: { tokens: 0 } }, 'orch.tokens');
  refuses({ lead: 'gpt' }, 'lead');
  refuses({ revive: { max: -1 } }, 'revive.max');
  refuses({ revive: { cooldown_s: [] } }, 'revive.cooldown_s');
  refuses({ revive: { cooldown_s: [60, 'x'] } }, 'revive.cooldown_s');
});

test('every wait takes a fraction, so tests can shrink it', () => {
  const waits = {
    tick_ms: 0.5, admission_stagger_s: 0.01, blocked_slot_minutes: 0.01, stall_minutes: 0.01, ask_wait_s: 0.01, setup_timeout_s: 0.5,
    verify_timeout_s: 0.5, orch_coalesce_s: 0.01, toast_batch_s: 0.01, usage_limit_fallback_s: 0.5, meter_interval_s: 0.05,
    stop_grace_s: 0.1, mailbox_poll_ms: 0.5, launch_grace_s: 0.1, wake_debounce_s: 0.1, lease_stale_s: 0.5, retry_delays_s: [0.01, 0.02],
  };
  const config = load(waits);
  for (const [key, value] of Object.entries(waits)) assert.deepEqual(config[key], value, key);
  const timed = Object.keys(DEFAULTS).filter((key) => /_(s|ms|minutes)$/.test(key));
  assert.deepEqual(timed.sort(), Object.keys(waits).sort(), 'a new wait belongs in this test');
});

test('ask_wait_s may not pass 25 s, because Codex takes a running call away from the model after about 30', () => {
  assert.equal(load({ ask_wait_s: 25 }).ask_wait_s, 25);
  assert.equal(load({ ask_wait_s: 0 }).ask_wait_s, 0);
  refuses({ ask_wait_s: 25.1 }, 'ask_wait_s');
});

test('a budget class with every cap off is refused, because nothing would stop its lead', () => {
  refuses({ budgets: { standard: { tokens: 0, requests: 0, active_minutes: 0 } } }, 'budgets.standard');
  refuses({ budgets: { standard: { tokens: -1 } } }, 'budgets.standard.tokens');
  refuses({ budgets: { standard: { tokens: '4M' } } }, 'budgets.standard.tokens');
  refuses({ budgets: { mine: { tokens: 5 } } }, 'budgets.mine.requests');
  assert.deepEqual(load({ budgets: { mine: { tokens: 5, requests: 0, active_minutes: 0 } } }).budgets.mine, { tokens: 5, requests: 0, active_minutes: 0 });
});

test('all problems are reported at once', () => {
  assert.throws(() => loadConfig(homeWith({ max_leads: 0, lead: { model: '' }, repos: { app: {} } })), (e) => {
    assert.deepEqual(e.problems.map((p) => p.split(' ')[0]), ['max_leads', 'lead.model', 'repos.app.path']);
    return true;
  });
});

test('a key nobody reads is a warning, so a typo does not go unnoticed', () => {
  const { config, warnings } = loadConfig(homeWith({ max_lead: 9, lead: { modle: 'x' }, budgets: { standard: { token: 1 } }, repos: { app: { path: '/a', base: 'x' } } }));
  assert.equal(config.max_leads, 2);
  assert.deepEqual(warnings.map((w) => w.match(/"([^"]+)"/)[1]), ['max_lead', 'lead.modle', 'budgets.standard.token', 'repos.app.base']);
  assert.ok(!('max_lead' in config));
});

test('"__proto__" in the file is just an unknown key', () => {
  const { warnings } = loadConfig(homeWith('{"__proto__": {"max_leads": 9}, "budgets": {"__proto__": {"tokens": 1, "requests": 1, "active_minutes": 1}}}'));
  assert.equal({}.max_leads, undefined);
  assert.equal(warnings.length, 2);
});
