import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createWorld, needsTmux, waitFor } from '../helpers.mjs';
import { createTmux, serviceEnv } from '../../lib/tmux.mjs';

/** A tmux whose binary only records its arguments and answers from `replies`. */
function recorder(replies = {}) {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    return { code: 0, stdout: '', stderr: '', ...replies[args[2]] };
  };
  return { calls, tmux: createTmux({ socket: 'cslt-unit', run }) };
}

test('a socket is always named, and never tmux\'s default one', () => {
  for (const socket of ['', undefined, 'default']) assert.throws(() => createTmux({ socket }), { code: 'E_TMUX_SOCKET' });
});

test('a session gets exactly the environment it is given', async () => {
  const { calls, tmux } = recorder({ 'list-panes': { stdout: 'lead-a\t%1\t4242\t0\t/dev/ttys001\t/w\n' } });
  assert.equal(await tmux.newSession({ name: 'lead-a', cwd: '/w', env: { PATH: '/b', X: 'a b' }, argv: ['/n/node', 'x.mjs', "it's"], log: "/l/o'g.log" }), 4242);
  const [first] = calls;
  assert.deepEqual(first.slice(0, 5), ['tmux', '-L', 'cslt-unit', 'new-session', '-d']);
  const at = first.indexOf('env');
  assert.deepEqual(first.slice(at, at + 7), ['env', '-i', 'PATH=/b', 'X=a b', '/n/node', 'x.mjs', "it's"]);
  assert.ok(first.includes(`cat >> '/l/o'\\''g.log'`), 'the log path is quoted for the shell tmux runs');
  await assert.rejects(tmux.newSession({ name: 'lead-a', cwd: '/w', env: {}, argv: ['x'] }), { code: 'E_ENV' }, 'without PATH the pane dies at once and tmux says nothing');
});

test('tmux exits 0 even when the command could not start, so newSession looks', async () => {
  const { tmux } = recorder({ 'list-panes': { stdout: 'other\t%1\t1\t0\t/dev/ttys001\n' } });
  await assert.rejects(tmux.newSession({ name: 'lead-a', cwd: '/w', env: { PATH: '/b' }, argv: ['x'] }), { code: 'E_TMUX' });
});

test('no server means no sessions; an answer we cannot read means we do not know', async () => {
  const listing = async (reply) => recorder({ 'list-panes': reply }).tmux.list();
  assert.deepEqual(await listing({ code: 1, stderr: 'no server running on /private/tmp/tmux-502/x' }), []);
  assert.deepEqual(await listing({ code: 1, stderr: 'error connecting to /private/tmp/tmux-502/x (No such file or directory)' }), []);
  assert.equal(await listing({ code: 1, stderr: 'lost server' }), null);
  assert.equal(await listing({ code: null, timedOut: true }), null);
  assert.deepEqual(await listing({ stdout: 'lead-a\t%1\t10\t0\t/dev/ttys001\t/r\nlead-b\t%2\t11\t1\t\t/r\n' }), [
    { session: 'lead-a', pane: '%1', pid: 10, dead: false, tty: '/dev/ttys001', home: '/r' },
    { session: 'lead-b', pane: '%2', pid: 11, dead: true, tty: '', home: '/r' },
  ]);
});

test('text is typed literally, on one line, and Enter only follows if the text arrived', async () => {
  const good = recorder();
  assert.equal(await good.tmux.sendLine('%3', '-l two\nlines  here\u001b'), true);
  assert.deepEqual(good.calls.map((call) => call.slice(3)), [
    ['send-keys', '-t', '%3', '-l', '--', '-l two lines here'], ['send-keys', '-t', '%3', 'Enter'],
  ]);
  const bad = recorder({ 'send-keys': { code: 1 } });
  assert.equal(await bad.tmux.sendLine('%3', 'x'), false);
  assert.equal(bad.calls.length, 1);
});

test('a session on somebody else\'s server is reached by its socket path', async () => {
  const calls = [];
  const tmux = createTmux({ socketPath: '/private/tmp/tmux-502/work', run: async (file, args) => { calls.push(args); return { code: 0, stdout: '/dev/ttys009\n', stderr: '' }; } });
  assert.equal(await tmux.paneTty('%7'), '/dev/ttys009');
  assert.deepEqual(calls[0], ['-S', '/private/tmp/tmux-502/work', 'display-message', '-p', '-t', '%7', '#{pane_tty}']);
});

test('services get their own settings and the operator\'s basics, nothing else', () => {
  const all = { PATH: '/b', HOME: '/h', USER: 'u', TMPDIR: '/t', CODEX_HOME: '/c', OPENAI_API_KEY: 'x', TMUX: 'y', SSH_AUTH_SOCK: '/a/agent', JAVA_HOME: '/opt/jdk' };
  const env = serviceEnv(all, { home: '/r', socket: 's' });
  assert.deepEqual(serviceEnv(all, { home: '/r', socket: 's', names: ['JAVA_HOME', 'NOT_SET'] }), { ...env, JAVA_HOME: '/opt/jdk' }, 'and what the settings name');
  assert.deepEqual(env, { HOME: '/h', PATH: '/b', USER: 'u', CODEX_HOME: '/c', TMPDIR: '/t', SSH_AUTH_SOCK: '/a/agent', TERM: 'xterm-256color', CODEX_SOMA_HOME: '/r', CODEX_SOMA_TMUX_SOCKET: 's' });
});

test('against a real tmux: start, find, read, kill', needsTmux, async (t) => {
  const own = createWorld({ t, label: 'tmux' });
  const tmux = createTmux({ socket: own.socket });
  assert.deepEqual(await tmux.list(), []);
  assert.equal(await tmux.kill('lead-a'), 'absent');
  const log = path.join(own.dir, 'a.log');
  const show = 'console.log("secret=" + process.env.SECRET, "x=" + process.env.X, process.cwd()); setInterval(() => {}, 1000)';
  process.env.SECRET = 'leaked';
  const pid = await tmux.newSession({ name: 'lead-a', cwd: own.dir, env: { ...own.env, X: '1 2' }, argv: [process.execPath, '-e', show], log });
  delete process.env.SECRET;
  await tmux.newSession({ name: 'lead-ab', cwd: own.dir, env: own.env, argv: ['sleep', '100'] });
  await waitFor(() => fs.readFileSync(log, 'utf8').includes('x=1 2'), { what: 'the session log' });
  assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`secret=undefined x=1 2 ${own.dir}`));
  assert.match(await tmux.capture('lead-a', 50), /secret=undefined/);
  const seen = (await tmux.list()).find((pane) => pane.session === 'lead-a');
  assert.deepEqual([seen.pid, seen.home], [pid, own.dir], 'where it was started tells whose it is');
  assert.equal(await tmux.paneTty(seen.pane), seen.tty);
  assert.equal(await tmux.kill('lead-a'), 'killed');
  assert.deepEqual((await tmux.list()).map((pane) => pane.session), ['lead-ab'], 'and not the one whose name starts the same');
});

test('a session whose command ended stays readable, and its name can be used again', needsTmux, async (t) => {
  const own = createWorld({ t, label: 'tmux' });
  const tmux = createTmux({ socket: own.socket });
  await tmux.newSession({ name: 'lead-a', cwd: own.dir, env: own.env, argv: ['/bin/sh', '-c', 'echo last words'] });
  await waitFor(async () => (await tmux.list())[0]?.dead, { what: 'the pane to be marked dead' });
  assert.match(await tmux.capture('lead-a', 50), /last words/);
  await tmux.newSession({ name: 'lead-a', cwd: own.dir, env: own.env, argv: ['sleep', '100'] });
  assert.equal((await tmux.list())[0].dead, false);
});
