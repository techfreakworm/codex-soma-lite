import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, paths } from '../../lib/paths.mjs';
import { DEFAULTS, INTERNET_BLOCKED, describeNetwork, loadConfig } from '../../lib/config.mjs';

const homeWith = (content) => {
  const home = mkdtempSync(join(world.tmp, 'config-'));
  if (content !== undefined) writeFileSync(paths(home).config, typeof content === 'string' ? content : JSON.stringify(content));
  return home;
};
const load = (content) => loadConfig(homeWith(content)).config;
/** As it will be once internet for leads is available. */
const later = (content) => loadConfig(homeWith(content), { internetBlocked: null });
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
  assert.deepEqual(load({ repos: { app: { path: '/abs/app' } } }).repos.app, { path: '/abs/app', base_branch: 'main', setup: '', internet: false, hosts: [], web_search: false });
  const full = { path: '/abs/app', base_branch: 'develop', setup: 'npm ci', internet: true, hosts: ['registry.npmjs.org'], web_search: true, model: 'gpt-6-luna', effort: 'low' };
  assert.deepEqual(later({ repos: { app: full } }).config.repos.app, full);
  refuses({ repos: { app: { path: '/a', model: '' } } }, 'repos.app.model');
  refuses({ repos: { app: {} } }, 'repos.app.path');
  refuses({ repos: { app: { path: 'rel/app' } } }, 'repos.app.path');
  refuses({ repos: { app: { path: '~/app' } } }, 'repos.app.path');
  refuses({ repos: { app: { path: '/a', setup: ['npm', 'ci'] } } }, 'repos.app.setup');
  refuses({ repos: { app: { path: '/a', base_branch: '--upload-pack=x' } } }, 'repos.app.base_branch');
  refuses({ repos: { '../up': { path: '/a' } } }, '../up');
  refuses({ repos: { app: '/abs/app' } }, 'repos.app');
});

const app = (more) => ({ repos: { app: { path: '/abs/app', ...more } } });

test('internet cannot be switched on yet, and the settings say why', () => {
  refuses(app({ internet: true, hosts: ['example.com'] }), `repos.app.internet can't be on. ${INTERNET_BLOCKED}`);
  refuses({ repos: { a: { path: '/a', internet: true, hosts: ['example.com'] }, b: { path: '/b', internet: true, hosts: ['example.com'] } } }, `repos.a.internet and repos.b.internet can't be on. ${INTERNET_BLOCKED}`);
  assert.match(INTERNET_BLOCKED, /isn't proven that a lead with internet can't read Keychain passwords\. See RUNBOOK\.$/);
  assert.equal(load(app({ internet: false })).repos.app.internet, false);
  assert.equal(load(app({ web_search: true })).repos.app.web_search, true);
});

test('internet needs hosts, and hosts are names', () => {
  const { config } = later({ repos: { app: { path: '/a', internet: true, hosts: ['docs.python.org', '*.nodejs.org'] }, other: { path: '/b' }, third: { path: '/c' } } });
  assert.deepEqual(config.repos.app.hosts, ['docs.python.org', '*.nodejs.org']);
  assert.deepEqual([config.repos.other.internet, config.repos.other.hosts], [false, []]);
  config.repos.other.hosts.push('example.com');
  assert.deepEqual(config.repos.third.hosts, [], 'every repository has a list of its own');
  assert.deepEqual(load(app()).repos.app.hosts, [], 'also in the next config that is loaded');
  for (const none of [{}, { hosts: [] }]) {
    assert.throws(() => later(app({ internet: true, ...none })), (e) => e.code === 'E_CONFIG_INVALID' && /repos\.app\.hosts must name at least one host/.test(e.message), 'an empty list does not mean everything');
  }

  for (const bad of ['yes', 1, null, ['registry.npmjs.org']]) refuses(app({ internet: bad }), 'repos.app.internet');
  for (const bad of ['on', 0]) refuses(app({ web_search: bad }), 'repos.app.web_search');
  for (const bad of ['https://registry.npmjs.org', 'registry.npmjs.org/left-pad', 'registry.npmjs.org:443', 'Registry.npmjs.org', '*.com', '*', 'a..b', '-a.com', '', ' ', 7, null]) {
    refuses(app({ hosts: ['example.com', bad] }), 'repos.app.hosts');
  }
  refuses(app({ hosts: 'registry.npmjs.org' }), 'repos.app.hosts');
});

test('a host where anybody can publish is a way out, and that is said', () => {
  const warned = (host) => later(app({ internet: true, hosts: ['docs.python.org', host] })).warnings;
  for (const host of ['github.com', 'gist.github.com', '*.github.com', 'raw.githubusercontent.com', '*.githubusercontent.com', 'gitlab.com', 'registry.npmjs.org', '*.npmjs.org', 'bucket.s3.amazonaws.com', '*.s3.amazonaws.com', '*.amazonaws.com', '*.pypi.org']) {
    const [warning, ...more] = warned(host);
    assert.deepEqual(more, [], host);
    assert.ok(warning?.includes(`"repos.app.hosts" in codex-soma.json names ${host}, where anybody can publish`), `${host}: ${warning}`);
  }
  for (const host of ['nodejs.org', 'docs.github.com', 'docs.npmjs.com', 'static.crates.io', 'pypi.org', 'files.pythonhosted.org', 'notgithub.com', 'github.com.example.org', '*.python.org']) assert.deepEqual(warned(host), [], host);
  assert.match(later(app({ internet: true, hosts: ['github.com', 'gitlab.com'] })).warnings[0], /names github\.com and gitlab\.com, /);
});

test('hosts without internet do nothing, and that is said', () => {
  const { config, warnings } = loadConfig(homeWith(app({ hosts: ['registry.npmjs.org'] })));
  assert.equal(config.repos.app.internet, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /repos\.app\.hosts.*no effect.*repos\.app\.internet/);
});

test('deny_read adds to what no lead may read', () => {
  const always = load().deny_read;
  for (const path of ['~/.ssh', '~/.aws', '~/.config', '~/.codex', '~/.netrc', '~/.npmrc', '~/.gnupg', '~/Library/Keychains', '~/.zsh_history', '~/.local/share/fish']) assert.ok(always.includes(path), path);
  assert.deepEqual(load({ deny_read: ['~/work/secrets', '/srv/keys', '~/**/*.pem', '~/.ssh'] }).deny_read, [...always, '~/work/secrets', '/srv/keys', '~/**/*.pem']);
  assert.deepEqual(load({ deny_read: [] }).deny_read, always, 'an empty list adds nothing, and takes nothing away');
  for (const bad of ['.ssh', 'secrets', '', ' ', '~', '~/', '/', '/**', '~/**', '~/a/../..', '~someone/x', 7, null]) refuses({ deny_read: ['~/fine', bad] }, 'deny_read');
  for (const bad of ['~/.ssh', true, null, {}]) refuses({ deny_read: bad }, 'deny_read');
});

test('nobody can switch the deny list off while a lead can reach the web', () => {
  assert.deepEqual(load({ deny_read: false, ...app() }).deny_read, []);
  for (const key of ['internet', 'web_search']) {
    assert.throws(() => loadConfig(homeWith({ deny_read: false, ...app({ [key]: true }) })), (e) => {
      assert.equal(e.code, 'E_CONFIG_INVALID');
      assert.match(e.message, new RegExp(`deny_read can't be off while repos\\.app\\.${key} is on`));
      return true;
    });
  }
});

test('a folder that leads have to read cannot be denied', () => {
  const at = (path, more) => ({ repos: { app: { path } }, ...more });
  refuses(at('/abs/app', { deny_read: ['/abs'] }), 'repos.app.path is inside "/abs"');
  refuses(at('/abs/app', { deny_read: ['/abs/app/'] }), 'repos.app.path is inside "/abs/app/"');
  refuses(at('/abs/..odd/app', { deny_read: ['/abs'] }), 'repos.app.path is inside "/abs"');
  refuses(at(`${process.env.HOME}/work/app`, { deny_read: ['~/work'] }), 'repos.app.path is inside "~/work"');
  refuses(at(`${process.env.HOME}/.config/editor`), 'repos.app.path is inside "~/.config"');
  load(at(`${process.env.HOME}/.config/editor`, { deny_read: false }));
  load(at('/abs/app', { deny_read: ['/abs/app/secrets', '/abs/ap', '/abs/app-old', '/abs/**/*.pem'] }));
  const home = homeWith();
  writeFileSync(paths(home).config, JSON.stringify({ deny_read: [join(home, '..')] }));
  assert.throws(() => loadConfig(home), { code: 'E_CONFIG_INVALID' }, 'the state root holds the worktrees');
  writeFileSync(paths(home).config, JSON.stringify({ deny_read: [world.tmp] }));
  assert.throws(() => loadConfig(home), (e) => e.message.includes(`the state root is inside "${world.tmp}"`));
});

test('the network is described for the prompt of a lead', () => {
  assert.equal(describeNetwork({ internet: false, hosts: ['example.com'] }), 'off');
  assert.equal(describeNetwork({ internet: true, hosts: ['nodejs.org'] }), 'on, but only for nodejs.org');
  assert.equal(describeNetwork({ internet: true, hosts: ['registry.npmjs.org', '*.python.org'] }), 'on, but only for registry.npmjs.org and *.python.org');
  assert.equal(describeNetwork({ internet: true, hosts: ['a.org', 'b.org', 'c.org'] }), 'on, but only for a.org, b.org and c.org');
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
