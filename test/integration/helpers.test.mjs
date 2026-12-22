// The helpers guard the operator's real fleet, so they get tests of their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REAL_HOME, assertSafeEnv, assertSafePath, assertSafeSocket, createRepo, createWorld, isAlive, killTmux, needsTmux,
  processesOf, sleep, tmux, uniqueSocket, waitFor, world,
} from '../helpers.mjs';

test('importing the helpers points this process at a throwaway world', () => {
  for (const [name, dir] of [['CODEX_SOMA_HOME', world.home], ['CODEX_HOME', world.codexHome], ['HOME', world.userHome]]) {
    assert.equal(process.env[name], dir);
    assert.ok(fs.statSync(dir).isDirectory());
    assert.equal(fs.realpathSync(dir), dir, `${name} must not go through a symlink: git reports real paths`);
  }
  assert.equal(process.env.CODEX_SOMA_TMUX_SOCKET, world.socket);
  assert.equal(os.homedir(), world.userHome);
  assert.notEqual(REAL_HOME, world.userHome);
  assertSafeEnv(process.env);
});

test('the guard refuses the operator\'s real folders, however they are spelled', (t) => {
  const link = path.join(world.dir, 'link-to-home');
  fs.symlinkSync(REAL_HOME, link);
  t.after(() => fs.unlinkSync(link));
  for (const name of ['.codex-soma', '.codex', '.soma']) {
    const real = path.join(REAL_HOME, name);
    for (const spelled of [
      real, `${real}/`, path.join(real, 'state/fleet.json'), `${REAL_HOME}/x/../${name}`, path.join(link, name),
      path.join(link, name, 'not/there/yet'), real.toUpperCase(),
    ]) {
      assert.throws(() => assertSafePath(spelled), /test guard/, spelled);
    }
  }
  assert.throws(() => assertSafePath('relative/state'), /absolute/);
  assert.throws(() => assertSafePath(undefined), /absolute/);
  assert.equal(assertSafePath(path.join(REAL_HOME, '.codex-soma-elsewhere')), path.join(REAL_HOME, '.codex-soma-elsewhere'));
  assert.equal(assertSafePath(world.home), world.home);
});

test('the guard refuses the sockets of real fleets and tmux\'s default', () => {
  for (const name of ['soma', 'codex_soma', 'default', 'anything-else', '', undefined, '/tmp/tmux-1/cslt-x', 'cslt-/x']) {
    assert.throws(() => assertSafeSocket(name), /test guard/, String(name));
  }
  assert.match(uniqueSocket(), /^cslt-/);
  assert.notEqual(uniqueSocket(), uniqueSocket());
  assert.throws(() => tmux('cslt-made-by-someone-else', 'list-sessions'), /not made by this process/);
  assert.throws(() => killTmux('codex_soma'), /test guard/);
});

test('the guard reads an environment the way the product does, defaults included', () => {
  const { CODEX_SOMA_HOME, CODEX_HOME, HOME, CODEX_SOMA_TMUX_SOCKET } = world.env;
  assertSafeEnv({ CODEX_SOMA_HOME, CODEX_HOME, HOME, CODEX_SOMA_TMUX_SOCKET });
  assertSafeEnv({ HOME, CODEX_SOMA_TMUX_SOCKET });
  assert.throws(() => assertSafeEnv({ CODEX_SOMA_HOME, CODEX_HOME, HOME }), /socket/);
  assert.throws(() => assertSafeEnv({ CODEX_HOME, CODEX_SOMA_TMUX_SOCKET }), /CODEX_SOMA_HOME/);
  assert.throws(() => assertSafeEnv({ CODEX_SOMA_HOME, CODEX_SOMA_TMUX_SOCKET }), /CODEX_HOME/);
  assert.throws(() => assertSafeEnv({ ...world.env, HOME: REAL_HOME }), /real home/);
});

test('no test can put a notification on the operator\'s screen', () => {
  for (const program of ['osascript', 'notify-send']) {
    assert.equal(spawnSync(program, ['-e', 'display notification (item 2 of argv)', `a title from ${program}`, 'a body'], { env: world.env }).status, 0);
  }
  assert.deepEqual(world.toasts(), [['a title from osascript', 'a body'], ['a title from notify-send', 'a body']]);
});

test('a world\'s cleanup ends its processes and tmux server, and leaves other worlds alone', async () => {
  const [mine, other] = [createWorld({ label: 'mine' }), createWorld({ label: 'other' })];
  const start = (w) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: w.env, stdio: 'ignore', detached: true });
  const [a, b] = [start(mine), start(other)];
  await waitFor(() => processesOf(mine.dir).some(({ pid }) => pid === a.pid), { what: 'ps to show the child' });
  mine.cleanup();
  await waitFor(() => a.exitCode !== null || a.signalCode !== null, { what: 'the child to end' });
  assert.ok(!fs.existsSync(mine.dir));
  assert.ok(isAlive(b.pid) && fs.existsSync(other.dir), 'the other world still stands');
  other.cleanup();
  await waitFor(() => b.signalCode !== null, { what: 'the other child to end' });
});

test('killTmux ends only the server on its own socket', needsTmux, () => {
  const [mine, other] = [uniqueSocket(), uniqueSocket()];
  for (const socket of [mine, other]) assert.equal(tmux(socket, 'new-session', '-d', '-s', 's', 'sleep 60').status, 0);
  killTmux(mine);
  assert.notEqual(tmux(mine, 'has-session', '-t', '=s').status, 0);
  assert.equal(tmux(other, 'has-session', '-t', '=s').status, 0);
  killTmux(other);
});

test('createRepo makes an unsigned repo by default and a signing one on request', () => {
  const plain = createRepo(world, { name: 'plain', files: { 'src/a.txt': 'a\n' } });
  assert.equal(plain.git('log', '--format=%an|%G?|%s'), 'Test Operator|N|chore: fixture');
  assert.equal(plain.git('ls-files'), 'src/a.txt');
  assert.equal(plain.git('rev-parse', '--show-toplevel'), plain.dir);
  assert.equal(plain.commit({ 'b.txt': 'b\n' }, 'feat: b'), plain.git('rev-parse', 'main'));

  const signed = createRepo(world, { name: 'signed', sign: true });
  const tree = path.join(world.dir, 'signed-worktree');
  signed.git('worktree', 'add', '--quiet', '-b', 'soma/x', tree);
  const run = spawnSync('git', ['-C', tree, 'commit', '--quiet', '--allow-empty', '-m', 'feat: signed'], { env: world.env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(signed.git('log', '--format=%G?', 'soma/x'), 'G\nG');
});

test('waitFor returns the first truthy value, and says what it was waiting for when it gives up', async () => {
  let calls = 0;
  assert.equal(await waitFor(async () => { calls += 1; if (calls < 3) throw new Error('not yet'); return 'ready'; }, { interval: 1 }), 'ready');
  const started = Date.now();
  await assert.rejects(waitFor(() => { throw new Error('boom'); }, { timeout: 60, interval: 5, what: () => 'a unicorn' }), /60 ms waiting for a unicorn \(last error: boom\)/);
  assert.ok(Date.now() - started < 1000);
  await sleep(1);
});

test('importing the helpers takes away what leads to the operator, and leaves the switches of the tests', () => {
  const switches = { CODEX_SOMA_TEST_TMP: path.dirname(world.dir), CODEX_SOMA_ANY_CODEX: '1', CODEX_SOMA_NET_TESTS: '1' };
  const operators = { CODEX_HOME: '/operator/codex', CODEX_SOMA_HOME: '/operator/fleet', CODEX_SOMA_TMUX_SOCKET: 'operator', CODEX_SOMA_LEAD_ID: 'x', CODEX_API_KEY: 'x', GIT_DIR: '/operator/git', TMUX: 'x', SOMA_HOME: '/operator/soma' };
  const print = `await import(${JSON.stringify(new URL('../helpers.mjs', import.meta.url).href)}); console.log(JSON.stringify(process.env));`;
  const { stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', print], { env: { PATH: process.env.PATH, ...operators, ...switches }, encoding: 'utf8' });
  assert.equal(stderr, '');
  const env = JSON.parse(stdout);
  assert.partialDeepStrictEqual(env, switches);
  for (const [name, value] of Object.entries(operators)) assert.notEqual(env[name], value, name);
});

test('a test that is interrupted twice leaves nothing behind', needsTmux, async (t) => {
  // `timeout` does that, and so does a second Ctrl-C: the next signal comes while the first one is still being handled.
  const script = `const { createWorld, tmux } = await import(${JSON.stringify(new URL('../helpers.mjs', import.meta.url).href)});
    const world = createWorld({ label: 'interrupted' });
    tmux(world.socket, 'new-session', '-d', '-s', 'x', 'exec ' + world.bin + '/linger here');
    console.log(world.dir);
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  const ended = once(child, 'exit');
  const [text] = await once(child.stdout, 'data');
  const dir = String(text).trim();
  assert.ok(processesOf(dir).some(({ command }) => command.includes('linger here')));
  child.kill('SIGTERM');
  await sleep(20);
  child.kill('SIGTERM');
  assert.deepEqual(await ended, [143, null]);
  assert.deepEqual(processesOf(dir), []);
  assert.ok(!fs.existsSync(dir));
});
