import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world } from '../helpers.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { writeJsonAtomic } from '../../lib/fsutil.mjs';
import { paths } from '../../lib/paths.mjs';
import { limitsOf, runSandboxed, stillReadable } from '../../lib/sandbox.mjs';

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
const inHome = (name) => path.join(world.userHome, name);
fs.mkdirSync(inHome('.ssh'), { recursive: true });
fs.writeFileSync(inHome('.ssh/key'), 'MADE-UP');
fs.writeFileSync(inHome('.netrc'), 'MADE-UP');

test('the limits of a sandbox come from the settings, plus one file that is always there to test them on', () => {
  writeJsonAtomic(paths(world.home).config, { deny_read: ['~/work/keys'], repos: { app: { path: '/a' }, web: { path: '/w', internet: true, hosts: ['a.org'], web_search: true }, open: { path: '/o', internet: true } } });
  const { config } = loadConfig(world.home);
  const { denied, hosts, webSearch } = limitsOf(world.home, config, config.repos.app);
  for (const file of ['~/.ssh', '~/work/keys']) assert.ok(denied.includes(file), file);
  assert.deepEqual([hosts, webSearch], [null, false]);
  assert.ok(fs.existsSync(denied.at(-1)) && denied.at(-1).startsWith(world.home));
  assert.deepEqual([limitsOf(world.home, config, config.repos.web).hosts, limitsOf(world.home, config, config.repos.web).webSearch], [['a.org'], true]);
  assert.deepEqual(limitsOf(world.home, config, config.repos.open).hosts, []);
  assert.deepEqual(limitsOf(world.home, { ...config, deny_read: [] }, config.repos.app).denied, [], 'switched off means off');
});

test('the check opens what is denied, and names what a lead could read all the same', async () => {
  const denied = ['~/.ssh', '~/.netrc', '~/.not-there', '~/.claude*', path.join(world.home, 'codex-soma.json')];
  codexThat('() => true');
  assert.deepEqual(await stillReadable({ denied }, where), []);
  codexThat('(p) => !p.endsWith(".ssh")');
  assert.deepEqual(await stillReadable({ denied }, where), ['~/.ssh']);
  codexThat('() => false'); // a codex that ignores the rules without a word, as 0.174 does with a misspelled one
  assert.deepEqual(await stillReadable({ denied }, where), ['~/.ssh', '~/.netrc', denied.at(-1)]);
  fs.rmSync(calls);
  assert.deepEqual(await stillReadable({ denied: [] }, where), []);
  assert.ok(!fs.existsSync(calls), 'nothing to check');
});

test('a check that can\'t be made is an error, not a pass', async () => {
  codexThat('() => true');
  await assert.rejects(stillReadable({ denied: ['~/.ssh'] }, { ...where, dir: '/nowhere' }), { code: 'E_SANDBOX' });
});

test('commands of ours have the same limits as the lead\'s, but never a network', async () => {
  codexThat('() => true');
  await runSandboxed(['/bin/sh', '-c', 'exit 3'], { ...where, limits: { denied: ['~/.ssh'], hosts: ['a.org'] }, timeoutMs: 10_000 }).then(({ code }) => assert.equal(code, 3));
  const flags = JSON.parse(fs.readFileSync(calls, 'utf8').trim()).join(' ');
  assert.match(flags, /^sandbox -P soma -c permissions\.soma=\{extends=":workspace",filesystem=\{":slash_tmp"="read","~\/\.ssh"="deny"\}\} -C /);
});
