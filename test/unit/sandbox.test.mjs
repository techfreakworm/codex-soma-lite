import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, world } from '../helpers.mjs';
import { DEFAULTS } from '../../lib/config.mjs';
import { limitsOf, profileOf, runSandboxed, stillReadable, toolFolders } from '../../lib/sandbox.mjs';

const calls = path.join(world.dir, 'calls');
/** A stand-in for `codex sandbox`: it closes the paths that `heeds` accepts, by taking away their rights for a moment. */
function codexThat(heeds) {
  fs.rmSync(calls, { force: true });
  fs.writeFileSync(path.join(world.bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2); const at = args.indexOf('--'); fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args.slice(0, at)) + '\\n');
const denied = [...args.join(' ').matchAll(/"([^"]+)"="deny"/g)].map((m) => m[1].replace('~', process.env.HOME)).filter((p) => !p.includes('*') && fs.existsSync(p)).filter(${heeds});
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
    ':minimal': 'read', ':project_roots': { '.': 'write' }, ':tmpdir': 'write', '/opt/tools': 'read', '/repo/.git': 'read',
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
  for (const repo of [online, { ...online, home: 'keys' }, { path: '/a', home: 'closed' }]) assert.equal((await limitsOf(world.home, config(), repo, where)).closed, true, JSON.stringify(repo));
  assert.deepEqual((await limitsOf(world.home, config(), online, where)).hosts, ['a.org']);
  assert.equal((await limitsOf(world.home, config(), { path: '/a', home: 'closed', hosts: ['a.org'] }, where)).hosts, null, 'hosts without the switch are nothing');
});

test('what a repository may read on top never opens what is denied', async () => {
  const repo = { path: '/a', home: 'closed', read: ['~/data', '~/.ssh', '~/.ssh/config', '~/work/keys/ci', '/srv/models'] };
  const { readable } = await limitsOf(world.home, config(), repo, { ...where, common: '/repo/.git' });
  for (const path_ of ['~/data', '/srv/models', '/repo/.git']) assert.ok(readable.includes(path_), path_);
  assert.ok(!readable.some((path_) => path_.startsWith('~/.ssh') || path_.startsWith('~/work/keys')), readable.join(' '));
});

test('every file that git takes its settings from stays readable, or git ends at once', async () => {
  put('.gitconfig', '[user]\n\tname = X\n[include]\n\tpath = ~/work.gitconfig\n');
  put('work.gitconfig', '[alias]\n\tst = status\n');
  const repo = createRepo(world, { name: 'with-include' });
  const { git } = await limitsOf(world.home, config(), { path: repo.dir }, { ...where, common: path.join(repo.dir, '.git') });
  assert.ok(git.includes(inHome('work.gitconfig')), git.join(' '));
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

test('for a closed lead the check also opens a file that nothing mentions', async () => {
  codexThat('() => true');
  const neighbour = path.join(world.home, 'neighbour');
  fs.writeFileSync(neighbour, '');
  assert.deepEqual(await tried(['~/.ssh'], { closed: true, unmentioned: neighbour }), [neighbour], 'this stand-in closes only what is denied by name');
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
});
