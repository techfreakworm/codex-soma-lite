import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, paths } from '../../lib/paths.mjs';
import { DEFAULTS, INTERNET_READY, describeNetwork, loadConfig } from '../../lib/config.mjs';

const homeWith = (content) => {
  const home = mkdtempSync(join(world.tmp, 'config-'));
  if (content !== undefined) writeFileSync(paths(home).config, typeof content === 'string' ? content : JSON.stringify(content));
  return home;
};
const load = (content) => loadConfig(homeWith(content)).config;
/** With internet for leads, whether it is available yet or not. */
const later = (content) => loadConfig(homeWith(content), { internetReady: true });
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
  assert.deepEqual(load({ repos: { app: { path: '/abs/app' } } }).repos.app, { path: '/abs/app', base_branch: 'main', setup: '', env: [], home: 'open', read: [], internet: false, hosts: [], web_search: false });
  const full = { path: '/abs/app', base_branch: 'develop', setup: 'npm ci', env: ['JAVA_HOME', 'ANDROID_HOME'], home: 'closed', read: ['/srv/models'], internet: true, hosts: ['docs.python.org'], web_search: true, model: 'gpt-6-luna', effort: 'low' };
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

test('one constant decides whether a lead can reach the web, and until then the settings say why', () => {
  const online = { path: '/abs/app', internet: true, hosts: ['docs.python.org'] };
  const search = { path: '/abs/app', web_search: true };
  const at = (internetReady, repos) => loadConfig(homeWith({ repos }), { internetReady }).config.repos;
  const refused = (repos, names) => assert.throws(() => at(false, repos), (e) => {
    assert.deepEqual([e.code, e.problems], ['E_CONFIG_INVALID', [
      `${names} can't be on. Internet and web search for leads are not available yet: it isn't proven that a lead can't read Keychain passwords, and either one could carry them out. See RUNBOOK.`,
    ]]);
    return true;
  });
  refused({ app: online }, 'repos.app.internet');
  refused({ app: search }, 'repos.app.web_search');
  refused({ app: { ...online, web_search: true }, web: search }, 'repos.app.internet, repos.app.web_search and repos.web.web_search');
  assert.equal(at(false, { app: { path: '/abs/app' } }).app.home, 'open', 'everybody else goes on');
  assert.deepEqual([at(true, { app: online }).app.internet, at(true, { app: search }).app.web_search], [true, true]);
  for (const repo of [online, search]) {
    let byItself = true;
    try { at(undefined, { app: repo }); } catch { byItself = false; }
    assert.equal(byItself, INTERNET_READY);
  }
});

test('internet needs hosts, and hosts are names', () => {
  const { config } = later({ repos: { app: { path: '/a', internet: true, hosts: ['docs.python.org', '*.nodejs.org'] }, other: { path: '/b' }, third: { path: '/c' } } });
  assert.deepEqual(config.repos.app.hosts, ['docs.python.org', '*.nodejs.org']);
  assert.deepEqual([config.repos.other.internet, config.repos.other.hosts], [false, []]);
  config.repos.other.hosts.push('example.com');
  assert.deepEqual(config.repos.third.hosts, [], 'every repository has a list of its own');
  assert.deepEqual(load(app()).repos.app.hosts, [], 'also in the next config that is loaded');
  for (const none of [{}, { hosts: [] }]) {
    assert.throws(() => later(app({ internet: true, ...none })), (e) => e.code === 'E_CONFIG_INVALID' && /repos\.app\.internet needs at least one entry in hosts/.test(e.message), 'an empty list does not mean everything');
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

test('variables are passed on by name, but none that looks like a secret or is ours', () => {
  const refused = (env) => { try { load(app({ env })); return 'nothing was refused'; } catch (e) { return e.message; } };
  for (const name of [
    'OPENAI_API_KEY', 'GITHUB_TOKEN', 'CLIENT_SECRET', 'DB_PASSWORD', 'MYSQL_PASSWD', 'AWS_CREDENTIALS', 'some_api_key', 'HF_TOKEN_PATH',
    'DB_PASS', 'SMTP_PASS_FILE', 'PGPASSFILE', 'GITHUB_PAT', 'AZURE_DEVOPS_EXT_PAT', 'NPM_AUTH', 'SESSION_COOKIE', 'SENTRY_DSN', 'APP_SESSION',
  ]) {
    assert.match(refused(['JAVA_HOME', name]), new RegExp(`repos\\.app\\.env can't have "${name}": it looks like a secret`), name);
  }
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'SSH_AUTH_SOCK', 'CODEX_HOME', 'CODEX_SOMA_HOME', 'GIT_DIR', 'GIT_AUTHOR_NAME']) {
    assert.match(refused([name]), new RegExp(`repos\\.app\\.env can't have "${name}": codex-soma sets it itself, or keeps it from leads`), name);
  }
  for (const bad of ['JAVA_HOME', ['JAVA_HOME=/opt/jdk'], ['A B'], [''], [7], [null], { JAVA_HOME: '/opt/jdk' }]) assert.match(refused(bad), /repos\.app\.env must be a list of names of environment variables/, JSON.stringify(bad));
  // These only have the letters of one in them.
  const fine = ['JAVA_HOME', 'GOPATH', 'CLASSPATH', 'PYTHONPATH', 'GITLAB_HOME', 'HF_HOME', 'npm_config_registry', 'DISPATCH_URL', 'COMPAT_MODE'];
  assert.deepEqual(load(app({ env: fine })).repos.app.env, fine);
});

test('every place that is closed to leads has its reason, and none gets lost by accident', () => {
  const home = [
    '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
    '.oci', '.terraform.d', '.android', '.gradle/gradle.properties', '.m2/settings.xml', '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials', '.composer/auth.json',
    '.pgpass', '.my.cnf', '.vault-token', '.s3cfg', '.boto', '.databrickscfg', '.kaggle/kaggle.json', '.cache/huggingface/token', '.cache/huggingface/stored_tokens',
    '.codex', '.claude*', '.claude*/**', '.gemini', '.local/share/opencode', '.env*', '[!.]*/**/.env*',
    'Library/Keychains', '.local/share/keyrings', '.password-store',
    '.zsh_history', '.zsh_sessions', '.bash_history', '.local/share/fish', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history',
    'Library/Cookies', 'Library/Safari', '.mozilla',
  ];
  const apps = ['Arc', 'BraveSoftware', 'Chromium', 'Firefox', 'Google', 'Microsoft Edge', 'Vivaldi', 'com.operasoftware.Opera', 'Slack', 'Code'];
  assert.deepEqual([...DEFAULTS.deny_read].sort(), [...home.map((name) => `~/${name}`), ...apps.map((name) => `~/Library/Application Support/${name}`)].sort());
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
  refuses(at(`${process.env.HOME}/.claude/plugin`), 'repos.app.path is inside "~/.claude*/**"');
  load(at(`${process.env.HOME}/.config/editor`, { deny_read: false }));
  load(at('/abs/app', { deny_read: ['/abs/app/secrets', '/abs/ap', '/abs/app-old', '/abs/**/*.pem', '/abs/*'] }));
  const home = homeWith();
  writeFileSync(paths(home).config, JSON.stringify({ deny_read: [join(home, '..')] }));
  assert.throws(() => loadConfig(home), { code: 'E_CONFIG_INVALID' }, 'the state root holds the worktrees');
  writeFileSync(paths(home).config, JSON.stringify({ deny_read: [world.tmp] }));
  assert.throws(() => loadConfig(home), (e) => e.message.includes(`the state root is inside "${world.tmp}"`));
  writeFileSync(paths(home).config, JSON.stringify({ deny_read: [`${world.tmp}/**`] }));
  assert.throws(() => loadConfig(home), (e) => e.message.includes(`the state root is inside "${world.tmp}/**"`));
});

test('a home is open or closed, and always closed where there is a way to the web', () => {
  assert.deepEqual([load(app()).repos.app.home, load(app({ home: 'closed' })).repos.app.home], ['open', 'closed']);
  for (const [key, more] of [['internet', { internet: true, hosts: ['docs.python.org'] }], ['web_search', { web_search: true }]]) {
    const forced = later(app(more));
    assert.deepEqual([forced.config.repos.app.home, forced.warnings], ['closed', []], key);
    const against = later(app({ ...more, home: 'open' }));
    assert.equal(against.config.repos.app.home, 'closed', key);
    assert.equal(against.warnings.length, 1);
    assert.match(against.warnings[0], new RegExp(`repos\\.app\\.home.*no effect while repos\\.app\\.${key} is on.*closed`));
  }
  for (const bad of ['keys', true, null, '']) refuses(app({ home: bad }), 'repos.app.home');
});

test('a closed home can open single places, but not take back what makes it closed', () => {
  const closed = (...read) => app({ home: 'closed', read });
  const read = ['~/data', '/srv/models', `${process.env.HOME}/notes/app`];
  const { config, warnings } = loadConfig(homeWith(closed(...read)));
  assert.deepEqual([config.repos.app.read, warnings], [read, []]);
  assert.deepEqual(later(app({ web_search: true, read })).warnings, [], 'this home is closed as well');
  for (const bad of ['data', '', '~', '~/', '/', '~/a/../..', '~/data/*', '~/**', 7, null]) refuses(closed('~/fine', bad), 'repos.app.read');
  refuses(app({ home: 'closed', read: '~/data' }), 'repos.app.read');
  for (const whole of [process.env.HOME, `${process.env.HOME}/`, dirname(process.env.HOME)]) refuses(closed(whole), `repos.app.read names "${whole}", which opens the whole home`);

  const home = homeWith();
  for (const place of [home, dirname(home), paths(home).fleet]) {
    writeFileSync(paths(home).config, JSON.stringify(closed(place)));
    assert.throws(() => loadConfig(home), (e) => e.message.includes(`repos.app.read names "${place}", which opens the state root`), place);
  }
});

test('a link does not get around these rules', () => {
  const home = homeWith();
  const link = (name, target) => { symlinkSync(target, join(home, name)); return join(home, name); };
  const refusal = (settings) => {
    writeFileSync(paths(home).config, JSON.stringify(settings));
    try { return loadConfig(home).warnings.join(); } catch (e) { return e.message; }
  };
  for (const dir of [join(home, 'elsewhere/app'), join(process.env.HOME, '.ssh')]) mkdirSync(dir, { recursive: true });
  assert.match(refusal({ repos: { app: { path: link('app', join(home, 'elsewhere/app')) } }, deny_read: [join(home, 'elsewhere')] }), /repos\.app\.path is inside/);
  assert.match(refusal(app({ home: 'closed', read: [link('me', process.env.HOME)] })), /which opens the whole home/);
  assert.match(refusal(app({ home: 'closed', read: [link('state', home)] })), /which opens the state root/);
  assert.match(refusal(app({ home: 'closed', read: [link('keys', join(process.env.HOME, '.ssh'))] })), /"~\/\.ssh" is closed to every lead/);
});

test('what deny_read closes, read cannot open, not even through a link', () => {
  const key = join(process.env.HOME, '.ssh/ci');
  mkdirSync(key, { recursive: true });
  const link = join(mkdtempSync(join(world.tmp, 'links-')), 'ci');
  symlinkSync(key, link);
  const { config, warnings } = loadConfig(homeWith(app({ home: 'closed', read: ['~/.ssh/ci', '~/data', link, '~/code/app/.env'] })));
  assert.deepEqual(config.repos.app.read, ['~/data'], 'for codex the longer path would win');
  assert.equal(warnings.length, 3);
});

test('an entry in read that does nothing is pointed out', () => {
  const warned = (more) => loadConfig(homeWith({ ...app({ home: 'closed', ...more }), deny_read: ['/srv/keys'] })).warnings;
  assert.match(warned({ read: ['~/data', '~/.ssh/config'] }).join(), /^"repos\.app\.read" in codex-soma\.json names "~\/\.ssh\/config", but "~\/\.ssh" is closed to every lead \(deny_read\)$/);
  assert.match(warned({ read: [`${process.env.HOME}/.aws`] }).join(), /but "~\/\.aws" is closed/);
  assert.match(warned({ read: ['/srv/keys/ci'] }).join(), /but "\/srv\/keys" is closed/);
  assert.match(warned({ read: ['~/code/app/.env'] }).join(), /but "~\/\[!\.\]\*\/\*\*\/\.env\*" is closed/, 'a pattern beats every exception');
  assert.match(warned({ home: 'open', read: ['~/data'] }).join(), /^"repos\.app\.read" in codex-soma\.json has no effect while repos\.app\.home is "open"/);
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
    mailbox_poll_ms: [0], blind_after_s: [-1, 301, '30'], launch_grace_s: [-1], wake_debounce_s: [-1], lease_stale_s: [0],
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
    stop_grace_s: 0.1, mailbox_poll_ms: 0.5, blind_after_s: 0.1, launch_grace_s: 0.1, wake_debounce_s: 0.1, lease_stale_s: 0.5, retry_delays_s: [0.01, 0.02],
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
