import test from 'node:test';
import assert from 'node:assert/strict';
import { needsTmux, tmux as rawTmux, waitFor, world } from '../helpers.mjs';
import { createTmux } from '../../lib/tmux.mjs';
import { canType, toast, wake } from '../../lib/notify.mjs';

const recorder = (code = 0) => {
  const calls = [];
  return { calls, run: async (...call) => { calls.push(call); return { code, stdout: '', stderr: '' }; } };
};

test('a toast passes its text as data, short and on one line', async () => {
  const mac = recorder();
  assert.equal(await toast({ title: 'codex-soma', body: 'a "b"\n\u001b[31mc' + 'x'.repeat(500) }, { run: mac.run, platform: 'darwin' }), true);
  const [file, args] = mac.calls[0];
  assert.equal(file, 'osascript');
  assert.equal(args.at(-2), 'codex-soma');
  assert.ok(args.at(-1).startsWith('a "b" [31mcxx') && args.at(-1).length <= 300);
  assert.ok(!args.slice(0, -2).join(' ').includes('a "b"'), 'the text is never part of the script');
  const linux = recorder();
  await toast({ title: 't', body: 'b' }, { run: linux.run, platform: 'linux' });
  assert.deepEqual(linux.calls[0].slice(0, 2), ['notify-send', ['-a', 'codex-soma', '--', 't', 'b']]);
  assert.equal(await toast({ title: 't', body: 'b' }, { run: recorder(127).run, platform: 'linux' }), false);
});

// Screens copied from codex 0.174 in a tmux pane.
const RULE = '─'.repeat(60);
const IDLE = `• DONE-1\n\n  Worked for 24s • 3:18 PM\n${RULE}\n› Ask Codex to do anything\n${RULE}\n  GPT-6-Luna low · ~/p\n  ← for agents · ? for shortcuts`;
const BUSY = `• Working (6s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close\n${RULE}\n› Ask Codex to do anything\n${RULE}\n  GPT-6-Luna low · ~/p\n  ← for agents · ? for shortcuts`;
const TRUST = '  Folder access\n  Trust this folder? …\n› 1. Trust and continue\n  2. Back to Agent Command Center\n  enter continue · esc back · ⌃c quit';
const HOOKS = '  Hooks need review\n› 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won\'t run)\n  enter confirm · esc skip';
const DRAFT = `${RULE}\n› please also check the\n${RULE}\n  GPT-6-Luna low · ~/p`;

test('only an empty Codex composer may be typed into', () => {
  assert.equal(canType(IDLE), true);
  assert.equal(canType(BUSY), true, 'text sent during a turn joins that turn');
  for (const [name, screen] of Object.entries({ TRUST, HOOKS, DRAFT, shell: 'user@mac ~ %', empty: '', unreadable: null })) assert.equal(canType(screen), false, name);
  assert.equal(canType(`${TRUST}\n${RULE}\n› Ask Codex to do anything`), false, 'a dialog hint near the end wins');
});

const lease = { wake: { socket: '/private/tmp/tmux-502/x', pane: '%3', tty: 'ttys004', host_pid: 77 } };
const scene = ({ paneTty = '/dev/ttys004', hostTty = 'ttys004', screen = IDLE, typed = true } = {}) => {
  const sent = [];
  return { sent, deps: { ttyOf: async () => hostTty, tmuxAt: () => ({ paneTty: async () => paneTty, screen: async () => screen, sendLine: async (pane, text) => { sent.push([pane, text]); return typed; } }) } };
};

test('wake types only when pane and session still belong together', async () => {
  const good = scene();
  assert.deepEqual(await wake({ lease, text: 'look', deps: good.deps }), { delivered: true, why: 'typed' });
  assert.deepEqual(good.sent, [['%3', 'look']]);
  for (const [change, why] of [
    [{ paneTty: null }, 'pane-gone'], [{ paneTty: '/dev/ttys009' }, 'pane-changed'], [{ hostTty: '??' }, 'session-gone'], [{ hostTty: null }, 'session-gone'],
    [{ screen: TRUST }, 'not-at-the-prompt'], [{ screen: null }, 'not-at-the-prompt'],
  ]) {
    const { sent, deps } = scene(change);
    assert.deepEqual(await wake({ lease, text: 'look', deps }), { delivered: false, why }, JSON.stringify(change));
    assert.deepEqual(sent, []);
  }
  assert.equal((await wake({ lease, text: 'x', deps: scene({ typed: false }).deps })).why, 'not-typed');
  assert.deepEqual(await wake({ lease: { wake: null }, text: 'x' }), { delivered: false, why: 'no-pane' });
  assert.deepEqual(await wake({ lease: null, text: 'x' }), { delivered: false, why: 'no-pane' });
});

test('against a real pane that looks like an idle Codex', needsTmux, async () => {
  const ours = createTmux({ socket: world.socket });
  const show = `process.stdout.write(${JSON.stringify(`${IDLE}\n`)}); process.stdin.on('data', (d) => console.log('GOT ' + d));`;
  const host_pid = await ours.newSession({ name: 'orch', cwd: world.dir, env: world.env, argv: [process.execPath, '-e', show] });
  const [{ pane, tty }] = await ours.list();
  await waitFor(async () => (await ours.capture('orch', 0)).includes('Ask Codex'), { what: 'the screen' });
  const socket = rawTmux(world.socket, 'display-message', '-p', '#{socket_path}').stdout.trim();
  const at = { wake: { socket, pane, tty: tty.replace('/dev/', ''), host_pid } };
  assert.deepEqual(await wake({ lease: at, text: '[codex-soma] a NEEDS_INPUT' }), { delivered: true, why: 'typed' });
  await waitFor(async () => (await ours.capture('orch', 0)).includes('GOT [codex-soma] a NEEDS_INPUT'), { what: 'the typed line to arrive' });
});
