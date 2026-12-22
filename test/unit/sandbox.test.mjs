import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, world } from '../helpers.mjs';
import { run } from '../../lib/codex.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import { limitsOf, mustHold, profileOf, runSandboxed, stillReadable, toolFolders } from '../../lib/sandbox.mjs';

const calls = path.join(world.dir, 'calls');
/** A stand-in for `codex sandbox`: it closes the paths that `heeds` accepts, by taking away their rights for a moment. Only in this world. */
function codexThat(heeds) {
  fs.rmSync(calls, { force: true });
  fs.writeFileSync(path.join(world.bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2); const at = args.indexOf('--'); fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args.slice(0, at)) + '\\n');
const denied = [...args.join(' ').matchAll(/"([^"]+)"="deny"/g)].map((m) => m[1].replace('~', process.env.HOME)).filter((p) => p.startsWith(${JSON.stringify(`${world.dir}/`)}) && !p.includes('*') && fs.existsSync(p)).filter(${heeds});
const modes = denied.map((p) => [p, fs.statSync(p).mode]); for (const [p] of modes) fs.chmodSync(p, 0);
const { status, signal } = require('node:child_process').spawnSync(args[at + 1], args.slice(at + 2), { stdio: 'inherit' }); for (const [p, mode] of modes) fs.chmodSync(p, mode);
if (signal) process.kill(process.pid, signal); process.exit(status);
`, { mode: 0o755 });
}
const where = { dir: world.dir, tmp: path.join(world.dir, 'box-tmp'), env: world.env };
const inHome = (...names) => path.join(world.userHome, ...names);
const put = (name, text = 'MADE-UP\n') => { fs.mkdirSync(path.dirname(inHome(name)), { recursive: true }); fs.writeFileSync(inHome(name), text); };
for (const name of ['.ssh/key', '.netrc']) put(name);

// ------------------------------------------------------------------------------------------------------------- the profile

const KEYS = { closed: false, denied: ['~/.ssh', '~/.config'], git: ['~/.config/git', '~/.gitconfig'], readable: [], hosts: null };
const CLOSED = { ...KEYS, closed: true, readable: ['/opt/tools', '/repo/.git'] };
const FILES = { writable: ['/repo/.git/worktrees/a/index'], locked: ['/repo/.git/worktrees/a/commondir'] };

test('usually a lead reads everything but the keys', () => {
  assert.deepEqual(profileOf(KEYS, FILES), {
    extends: ':workspace',
    filesystem: {
      ':slash_tmp': 'read', '~/.ssh': 'deny', '~/.config': 'deny', '~/.config/git': 'read', '~/.gitconfig': 'read',
      '/repo/.git/worktrees/a/index': 'write', '/repo/.git/worktrees/a/commondir': 'read',
    },
  });
});

test('a closed lead reads nothing but its own files and what it is given', () => {
  const profile = profileOf(CLOSED, FILES);
  assert.equal(profile.extends, undefined, 'everything that codex has ready lets it read the whole disk');
  assert.deepEqual(profile.filesystem, {
    ':minimal': 'read', ':slash_tmp': 'deny', '/private/var/tmp': 'deny', // the first brings along the temp folders that everybody shares
    ':project_roots': { '.': 'write' }, ':tmpdir': 'write', '/opt/tools': 'read', '/repo/.git': 'read',
    '~/.ssh': 'deny', '~/.config': 'deny', '~/.config/git': 'read', '~/.gitconfig': 'read',
    '/repo/.git/worktrees/a/index': 'write', '/repo/.git/worktrees/a/commondir': 'read',
  });
});

test('the orchestrator writes nothing', () => {
  assert.equal(profileOf(KEYS, { readOnly: true }).extends, ':read-only');
  assert.ok(!Object.values(profileOf(KEYS, { readOnly: true }).filesystem).includes('write'));
});

test('hosts are named, and may only be asked', () => {
  assert.deepEqual(profileOf({ ...CLOSED, hosts: ['a.org', '*.b.org'] }).network, { enabled: true, mode: 'limited', domains: { 'a.org': 'allow', '*.b.org': 'allow' } });
  assert.equal(profileOf(CLOSED).network, undefined);
  assert.throws(() => profileOf({ ...CLOSED, hosts: [] }), { code: 'E_PROFILE' }, 'an empty list is no permission for all of them');
  assert.throws(() => profileOf({ ...KEYS, hosts: ['a.org'] }), { code: 'E_PROFILE' }, 'internet and an open home together are what must not be');
});

// -------------------------------------------------------------------------------------------------------------- the limits

const config = (more = {}) => ({ deny_read: ['~/.ssh', '~/work/keys', '~/**/*.pem'], ...more });

test('the limits come from the settings, plus one file that is always there to try them on', async () => {
  const { denied, closed, hosts, webSearch, git } = await limitsOf(world.home, config(), { path: '/a' }, where);
  assert.deepEqual([denied.slice(0, 3), closed, hosts, webSearch], [['~/.ssh', '~/work/keys', '~/**/*.pem'], false, null, false]);
  assert.ok(fs.existsSync(denied.at(-1)) && denied.at(-1).startsWith(world.home));
  assert.ok(git.includes('~/.gitconfig') && git.includes('~/.config/git'));
  const off = await limitsOf(world.home, config({ deny_read: [] }), { path: '/a' }, where);
  assert.deepEqual(off.denied, [], 'switched off means off');
  assert.equal((await limitsOf(world.home, config(), undefined, where)).closed, false, 'the orchestrator reads whole backlogs');
});

test('internet closes the home, whatever the settings say about it', async () => {
  const online = { path: '/a', internet: true, hosts: ['a.org'] };
  for (const repo of [online, { ...online, home: 'open' }, { path: '/a', web_search: true }, { path: '/a', home: 'closed' }]) assert.equal((await limitsOf(world.home, config(), repo, where)).closed, true, JSON.stringify(repo));
  assert.deepEqual((await limitsOf(world.home, config(), online, where)).hosts, ['a.org']);
  assert.equal((await limitsOf(world.home, config(), { path: '/a', home: 'closed', hosts: ['a.org'] }, where)).hosts, null, 'hosts without the switch are nothing');
});

test('what a repository may read on top never opens what is denied', async () => {
  const repo = { path: '/a', home: 'closed', read: ['~/data', '~/.ssh', '~/.ssh/config', '~/work/keys/ci', '/srv/models'] };
  const { readable } = await limitsOf(world.home, config(), repo, { ...where, common: '/repo/.git' });
  for (const path_ of ['~/data', '/srv/models', '/repo/.git']) assert.ok(readable.includes(path_), path_);
  assert.ok(!readable.some((path_) => path_.startsWith('~/.ssh') || path_.startsWith('~/work/keys')), readable.join(' '));
});

// A folder behind a link, the way many people keep their settings. Ordinary names: codex-soma treats every entry alike.
const linked = path.join(world.dir, 'linked');
const [LINKS, REAL] = [path.join(linked, 'home'), path.join(linked, 'elsewhere')];
for (const dir of ['home/work', 'home/.box-old', 'elsewhere/letters', 'elsewhere/box', 'elsewhere/tools/bin']) fs.mkdirSync(path.join(linked, dir), { recursive: true });
fs.symlinkSync('../elsewhere/letters', path.join(LINKS, 'letters'));
fs.symlinkSync('../elsewhere/box', path.join(LINKS, '.box-new'));
fs.symlinkSync('/Volumes/not-connected/box', path.join(LINKS, 'on-a-disk'));
fs.writeFileSync(path.join(REAL, 'letters/one'), '');
fs.writeFileSync(path.join(REAL, 'box/two'), '');
const inLinks = { env: { ...world.env, HOME: LINKS } };

test('what is closed is closed by its name and at the place it leads to', async () => {
  const { denied } = await limitsOf(world.home, { deny_read: ['~/letters', '~/work', '~/.box-*', '~/not-there', '~/**/*.pem', '~/on-a-disk'] }, {}, inLinks);
  assert.deepEqual(denied.slice(0, 6), ['~/letters', '~/work', '~/.box-*', '~/not-there', '~/**/*.pem', '~/on-a-disk']);
  assert.deepEqual(denied.slice(6, -1).sort(), ['/Volumes/not-connected/box', `${REAL}/box`, `${REAL}/letters`].sort(), 'links are looked up behind a star in the last part of a name, and when nothing is there yet');
  assert.deepEqual((await limitsOf(world.home, { deny_read: [] }, {}, inLinks)).denied, []);
});

test('an entry that matches thousands of files does not make the command line longer', async () => {
  fs.mkdirSync(path.join(LINKS, 'many'), { recursive: true });
  for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(LINKS, `many/${i}.pdf`), '');
  const { denied, unnamed } = await limitsOf(world.home, { deny_read: ['~/many/*.pdf'] }, {}, inLinks);
  assert.deepEqual([denied.length, unnamed.length], [2, 1], 'the entry and the file that is always there; and one of them all to try');
  assert.ok(unnamed[0].startsWith(`${LINKS}/many/`));
});

test('for every pattern a file that it closes is tried, if there is one nearby', async () => {
  const home = path.join(world.dir, 'patterns');
  const put_ = (name) => { fs.mkdirSync(path.dirname(path.join(home, name)), { recursive: true }); fs.writeFileSync(path.join(home, name), ''); };
  for (const name of ['code/app/src/a.js', 'code/other/deep/.env.local', 'work/x/.env', '.hidden/tool/login', 'Documents/private/only.pem', 'far/1/2/3/4/key.p12']) put_(name);
  const of = async (deny, more = {}) => (await limitsOf(world.home, { deny_read: deny }, {}, { env: { ...world.env, HOME: home }, ...more })).unnamed.map((file) => path.relative(home, file));
  assert.deepEqual(await of(['~/[!.]*/**/.env*']), ['work/x/.env'], 'the nearest one');
  assert.deepEqual(await of(['~/[!.]*/**/.env*'], { common: path.join(home, 'code/app/.git') }), ['code/other/deep/.env.local'], 'and best of all from the projects next to this one');
  assert.deepEqual(await of(['~/.hidden*/**', '~/**/*.p12', '~/nothing/*/here']), ['.hidden/tool', 'far/1/2/3/4/key.p12']);
  assert.deepEqual(await of(['~/**/*.pem']), [], 'macOS would ask the operator before anybody may look in there');
  for (let i = 0; i < 700; i += 1) fs.mkdirSync(path.join(home, `heap/${i}`), { recursive: true });
  put_('heap/699/zz/end.xyz');
  const start = Date.now();
  assert.deepEqual(await of(['~/**/*.xyz']), [], 'nobody searches for long');
  assert.ok(Date.now() - start < 2000);
});

test('the check before a start tries both places, so a new link is noticed', async () => {
  const limits = await limitsOf(world.home, { deny_read: ['~/letters', '~/.box-*'] }, {}, inLinks);
  codexThat('() => false'); // so everything that is tried is named
  const names = await stillReadable(limits, { ...where, ...inLinks });
  assert.deepEqual(names.filter((name) => !name.startsWith(world.home)).sort(), [`${REAL}/box`, `${REAL}/letters`, `${LINKS}/.box-new`, '~/letters'].sort(), 'and one name for each star');
  codexThat('() => true');
  assert.deepEqual(await stillReadable(limits, { ...where, ...inLinks }), []);
});

test('nothing on the PATH and nothing in `read` opens again what is denied, by whatever name', async () => {
  const repo = { path: '/a', home: 'closed', read: ['~/letters/one', `${REAL}/box/two`, '~/work'] };
  fs.symlinkSync('../../elsewhere/box', path.join(LINKS, 'work/way-in'));
  const env = { ...inLinks.env, PATH: [`${LINKS}/.box-new`, `${LINKS}/work/way-in`, `${REAL}/letters`, '/usr/bin'].join(':') };
  const { readable } = await limitsOf(world.home, { deny_read: ['~/letters', '~/.box-*'] }, repo, { env });
  assert.ok(readable.includes('~/work') && readable.includes('/usr'));
  assert.deepEqual(readable.filter((each) => /letters|box|way-in/.test(each)), []);
});

test('a repository or a state folder in a closed place is an error, and no lead that can\'t do anything', async () => {
  await assert.rejects(limitsOf(world.home, { deny_read: ['~/letters'] }, {}, { ...inLinks, common: `${REAL}/letters/app/.git` }), { code: 'E_PROFILE', message: /~\/letters.*letters\/app\/\.git/s });
  await assert.rejects(limitsOf(`${REAL}/letters/fleet`, { deny_read: ['~/letters'] }, {}, inLinks), { code: 'E_PROFILE', message: /letters\/fleet/ });
});

test('the PATH of a lead has no folder that it can\'t open: programs of node stop looking there', async () => {
  const pathOf = async (dirs, repo) => (await limitsOf(world.home, { deny_read: ['~/letters', '~/.box-*'] }, { path: '/a', ...repo }, { env: { ...inLinks.env, PATH: dirs.join(':') } })).shell.PATH;
  const good = [`${REAL}/tools/bin`, '/usr/bin', '/bin'];
  assert.equal(await pathOf(good, {}), undefined, 'as it is');
  assert.equal(await pathOf([`${LINKS}/.box-new`, good[0], `${REAL}/letters`, ...good.slice(1)], {}), good.join(':'));
  assert.equal(await pathOf(['/System/Cryptexes/App/usr/bin', '/not/there', ...good], {}), undefined, 'which an open home can look into');
  assert.equal(await pathOf(['/System/Cryptexes/App/usr/bin', '/not/there', ...good, 'node_modules/.bin'], { home: 'closed' }), [...good, 'node_modules/.bin'].join(':'));
});

test('commands of ours get what the lead\'s shell gets, and codex is found all the same', async () => {
  codexThat('() => true');
  const said = (limits) => runSandboxed(['/bin/sh', '-c', 'echo "$PATH|$GIT_CONFIG_GLOBAL"'], { ...where, limits: { ...KEYS, ...limits }, timeoutMs: 10_000 });
  assert.equal((await said({ shell: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/some/file' } })).stdout, '/usr/bin:/bin|/some/file\n');
  assert.equal((await said({ shell: {} })).stdout, `${world.env.PATH}|\n`);
});

test('every file that git takes its settings from stays readable, or git ends at once', async () => {
  put('.gitconfig', '[user]\n\tname = X\n[include]\n\tpath = ~/work.gitconfig\n');
  put('work.gitconfig', '[alias]\n\tst = status\n');
  const repo = createRepo(world, { name: 'with-include' });
  const { git, shell } = await limitsOf(world.home, config(), { path: repo.dir }, { ...where, common: path.join(repo.dir, '.git') });
  assert.ok(git.includes(inHome('work.gitconfig')), git.join(' '));
  assert.equal(shell.GIT_CONFIG_GLOBAL, undefined, 'git finds them by itself');
  put('.gitconfig', '[core]\n\texcludesFile = ~/ignored\n\thooksPath = ~/hooks\n[commit]\n\ttemplate = /srv/template\n');
  const named = (await limitsOf(world.home, config(), {}, where)).git;
  for (const file of [inHome('ignored'), inHome('hooks'), '/srv/template']) assert.ok(named.includes(file), `${file} in ${named}`);
  put('.gitconfig', '[core]\n\texcludesFile = ~/work/keys/list\n\tattributesFile = ~/.config/git/own\n');
  const denied = (await limitsOf(world.home, { deny_read: ['~/work/keys', '~/.config'] }, {}, where)).git;
  assert.deepEqual([denied.includes(inHome('work/keys/list')), denied.includes(inHome('.config/git/own'))], [false, true], 'what is denied stays closed, except for the folder of git itself');
});

test('when git\'s settings are behind a link, a lead gets a copy of them', async () => {
  const home = path.join(world.dir, 'dotfiles-home');
  const at = (name) => path.join(home, name);
  for (const dir of ['.config', 'dotfiles/git']) fs.mkdirSync(at(dir), { recursive: true });
  fs.symlinkSync('../dotfiles/git', at('.config/git'));
  fs.writeFileSync(at('dotfiles/git/ignore'), '*.log\n');
  fs.writeFileSync(at('dotfiles/more'), '[alias]\n\tst = "status \\"-sb\\" ; # \\\\ x"\n[user]\n\tname = Zoë\n');
  fs.symlinkSync('dotfiles/more', at('.more'));
  fs.writeFileSync(at('dotfiles/git/config'), '[user]\n\tname = X\n\temail = x@example.invalid\n[include]\n\tpath = ~/.more\n[url "git@example.invalid:"]\n\tinsteadOf = "ex \\"1\\":"\n[core]\n\tpager\n[x "a.b \\"c\\""]\n\ty = 1\n\ty = 2\n');
  const env = { ...world.env, HOME: home };
  const { git, shell } = await limitsOf(world.home, config(), { path: '/a', home: 'closed' }, { env });
  assert.ok(git.includes(shell.GIT_CONFIG_GLOBAL) && git.includes(at('dotfiles/git/ignore')), git.join(' '));
  assert.ok(!shell.GIT_CONFIG_GLOBAL.startsWith(home) && (fs.statSync(shell.GIT_CONFIG_GLOBAL).mode & 0o077) === 0, 'and nobody else');
  const list = async (more) => (await run('git', ['config', '--global', '--includes', '--list', '-z'], { cwd: '/', env: { ...env, ...more } })).stdout.split('\0').filter((line) => line && !line.startsWith('include.'));
  const copied = await list(shell);
  assert.deepEqual(copied.filter((line) => !/^core\.(excludes|attributes)file/.test(line)), await list({}));
  assert.ok(copied.includes(`core.excludesfile\n${at('dotfiles/git/ignore')}`), 'by the place where it is');
  assert.ok(copied.includes('core.attributesfile\n/dev/null'), 'or git would look for it behind the link, and complain each time');
});

test('tools are found on the PATH, and their folders are opened only when they are toolchains', () => {
  const home = fs.realpathSync(world.userHome);
  for (const dir of ['.nvm/v24/bin', '.nvm/v24/lib', '.some-ai/bin', '.some-ai/sessions', '.local/bin', '.local/lib', 'bin', 'sdk/platform-tools', 'elsewhere/v1/bin', 'elsewhere/v1/include']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.rmSync(path.join(home, 'current'), { force: true });
  fs.symlinkSync('elsewhere/v1', path.join(home, 'current'));
  const at = (name) => path.join(home, name);
  const found = toolFolders([at('.nvm/v24/bin'), at('.some-ai/bin'), at('.local/bin'), at('bin'), at('sdk/platform-tools'), at('current/bin'), '/bin', '/usr/bin', at('not-there/bin'), 'relative/bin', ''].join(':'), home);
  assert.deepEqual(found.filter((dir) => dir.startsWith(home)).map((dir) => path.relative(home, dir)).sort(), ['.local/bin', '.nvm/v24', '.some-ai/bin', 'bin', 'current', 'elsewhere/v1', 'sdk/platform-tools']);
  assert.ok(found.includes('/bin') && !found.includes('/'), 'the folder above /bin is the whole disk');
  assert.ok(!found.some((dir) => home.startsWith(`${dir}/`)), 'nothing above the home');
});

// ------------------------------------------------------------------------------------------------------------- trying them

const tried = (denied, more = {}) => stillReadable({ ...KEYS, git: [], denied, ...more }, where);

test('the check opens what is denied, and names what a lead could read all the same', async () => {
  const denied = ['~/.ssh', '~/.netrc', '~/.not-there', '~/.claude*', path.join(world.home, 'codex-soma.json')];
  fs.writeFileSync(denied.at(-1), '{}');
  codexThat('() => true');
  assert.deepEqual(await tried(denied), []);
  codexThat('(p) => !p.endsWith(".ssh")');
  assert.deepEqual(await tried(denied), ['~/.ssh']);
  codexThat('() => false'); // a codex that ignores the rules without a word, as 0.174 does with a misspelled one
  assert.deepEqual(await tried(denied), ['~/.ssh', '~/.netrc', denied.at(-1)]);
  fs.rmSync(calls);
  assert.deepEqual(await tried([]), []);
  assert.ok(!fs.existsSync(calls), 'nothing to check');
});

test('nothing starts when one of them opens', async () => {
  codexThat('(p) => !p.endsWith(".ssh")');
  await assert.rejects(mustHold({ ...KEYS, git: [], denied: ['~/.ssh', '~/.netrc'] }, { ...where, readOnly: true }), { code: 'E_SANDBOX', message: /~\/\.ssh, although deny_read/ });
  assert.match(fs.readFileSync(calls, 'utf8'), /extends=\\":read-only\\"/, 'tried as the one that starts would have it');
  codexThat('() => true');
  await mustHold({ ...KEYS, git: [], denied: ['~/.ssh', '~/.netrc'] }, where);
});

test('for a closed lead the check also opens a file that nothing mentions', async () => {
  codexThat('() => true');
  const neighbour = path.join(world.home, 'neighbour');
  fs.writeFileSync(neighbour, '');
  assert.deepEqual(await tried(['~/.ssh'], { closed: true, unnamed: [neighbour, '/not/there'] }), [neighbour], 'this stand-in closes only what is denied by name');
  const { unnamed } = await limitsOf(world.home, config(), { path: '/a', home: 'closed' }, where);
  assert.deepEqual(unnamed, [path.join(world.home, 'state/fleet.json'), '/private/tmp', '/private/var/tmp']);
});

test('a lead whose git can\'t open its settings does not start', async () => {
  codexThat('() => true');
  const broken = { ...where, env: { ...world.env, HOME: path.join(world.dir, 'broken-home') } };
  fs.mkdirSync(path.join(broken.env.HOME, '.gitconfig'), { recursive: true }); // a folder in its place, which git can't read either
  await assert.rejects(stillReadable({ ...KEYS, git: [], denied: ['~/.ssh'] }, broken), { code: 'E_SANDBOX', message: /git .*settings.*fatal:/s });
});

test('the check runs with the very limits of the lead, files in the repository included', async () => {
  codexThat('() => true');
  await stillReadable({ ...KEYS, git: [], denied: ['~/.ssh'] }, { ...where, ...FILES });
  assert.match(fs.readFileSync(calls, 'utf8'), /worktrees\/a\/index\\"=\\"write\\".*worktrees\/a\/commondir\\"=\\"read\\"/, 'or a lead whose sandbox codex refuses would start, and could not run a single command');
});

test('a check that can\'t be made is an error, not a pass', async () => {
  codexThat('() => true');
  await assert.rejects(stillReadable({ ...KEYS, git: [], denied: ['~/.ssh'] }, { ...where, dir: '/nowhere' }), { code: 'E_SANDBOX' });
  fs.writeFileSync(path.join(world.bin, 'codex'), '#!/bin/sh\nprintf "warning: x\\nError: a writable root is a link\\nYou could allow that in the settings.\\n" >&2\nexit 1\n', { mode: 0o755 });
  await assert.rejects(tried(['~/.ssh']), { code: 'E_SANDBOX', message: /could not be tried: Error: a writable root is a link$/ }, 'the error, and not the advice after it');
});

test('commands of ours have the same limits as the lead\'s, but never a network', async () => {
  codexThat('() => true');
  await runSandboxed(['/bin/sh', '-c', 'exit 3'], { ...where, limits: { ...CLOSED, hosts: ['a.org'] }, timeoutMs: 10_000 }).then(({ code }) => assert.equal(code, 3));
  const flags = JSON.parse(fs.readFileSync(calls, 'utf8').trim()).join(' ');
  assert.match(flags, /^sandbox -P soma -c permissions\.soma=\{filesystem=\{":minimal"="read".*"~\/\.ssh"="deny"/);
  assert.doesNotMatch(flags, /network/);
  await assert.rejects(runSandboxed(['true'], { ...where, timeoutMs: 1000 }), { code: 'E_BAD_ARGUMENT' }, 'nobody gets wider limits by leaving them out');
});

test('the built-in list closes the usual places', () => {
  for (const name of ['~/.ssh', '~/.aws', '~/.config', '~/.codex', '~/.zsh_history', '~/Library/Keychains']) assert.ok(DEFAULTS.deny_read.includes(name), name);
  // Tools that keep a login outside ~/.config. Some keep it in a folder of its own, some in one file among many that leads need.
  for (const name of [
    '~/.oci', '~/.gemini', '~/.android', '~/.terraform.d', '~/.local/share/opencode', '~/.cache/huggingface/token', '~/.cache/huggingface/stored_tokens', '~/.gradle/gradle.properties',
    '~/.cargo/credentials', '~/.cargo/credentials.toml', '~/.m2/settings.xml', '~/.gem/credentials', '~/.composer/auth.json',
  ]) assert.ok(DEFAULTS.deny_read.includes(name), name);
});
