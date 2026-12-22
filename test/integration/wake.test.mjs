// Waking an interactive orchestrator means typing into somebody's terminal. It must hit the right pane, at the right
// moment, or nothing at all: in a shell the text would run, in a dialog Enter would say yes. docs/plan.md §5.6, §8.2.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BUS, PACKAGE_ROOT, killTmux, needsTmux, sleep, tmux, uniqueSocket, waitFor } from '../helpers.mjs';
import { createFleet, openBus } from './support.mjs';

const COMPOSER = 'some history\n\n› Ask Codex to do anything\n  gpt-6-luna · ? for shortcuts\n';
const DIALOG = 'Allow the codex_soma MCP server to run tool "soma_kill"?\n› 1. Allow\n  2. Cancel\nenter to submit | esc to cancel\n';

/** The operator's own tmux server, with one pane in which an interactive session has adopted the fleet. */
async function desk(t, fleet) {
  const socket = uniqueSocket();
  const dir = path.join(fleet.world.dir, 'desk');
  fs.mkdirSync(dir);
  const file = (name) => path.join(dir, name);
  const show = (screen) => {
    fs.writeFileSync(file('screen.new'), screen);
    fs.renameSync(file('screen.new'), file('screen'));
  };
  show(COMPOSER);
  t.after(() => killTmux(socket));
  const env = Object.entries(fleet.world.env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  const program = [process.execPath, path.join(PACKAGE_ROOT, 'test/fixtures/fake-tui.mjs'), BUS, dir];
  const { status, stderr } = tmux(socket, 'new-session', '-d', '-s', 'desk', '-x', '120', '-y', '30', ...env, ...program);
  assert.equal(status, 0, stderr);
  const adopted = await waitFor(() => JSON.parse(fs.readFileSync(file('adopted'), 'utf8')), { what: 'the session to adopt' });
  const screen = () => tmux(socket, 'capture-pane', '-p', '-t', '=desk:').stdout;
  return {
    socket, dir, adopted, screen, pane: tmux(socket, 'display-message', '-p', '-t', '=desk:', '#{pane_id}').stdout.trim(),
    typed: () => (fs.existsSync(file('typed')) ? fs.readFileSync(file('typed'), 'utf8') : ''),
    async show(text) {
      show(text);
      const [first] = text.split('\n');
      await waitFor(() => screen().includes(first), { what: 'the screen to change' });
    },
  };
}

test('an urgent event is typed into the composer of the session that holds the lease, once', needsTmux, async (t) => {
  const fleet = createFleet(t);
  const session = await desk(t, fleet);
  assert.deepEqual([session.adopted.ok, session.adopted.wake], [true, 'tmux']);
  await fleet.up();
  await fleet.cli(['tell', 'look at this']);
  await waitFor(() => session.typed().endsWith('\r'), { what: () => `a line to be typed\n${fleet.describe()}` });
  await sleep(1000);
  assert.match(session.typed(), /^[^\r]*TELL[^\r]*soma_inbox[^\r]*\r$/, 'one line, and Enter once');
  assert.ok(!session.typed().includes('look at this'), 'the words of an event are not typed: they could be anything');
  assert.ok(fleet.sessions().includes('watchdog'));
});

test('nothing is typed into a dialog or a half-written message, and the wake is not lost', needsTmux, async (t) => {
  const fleet = createFleet(t);
  const session = await desk(t, fleet);
  await fleet.up();
  await session.show(DIALOG);
  await fleet.cli(['tell', 'one']);
  await sleep(1500);
  assert.equal(session.typed(), '', 'Enter would have approved the call');
  await session.show('› please merge the branch of\n  gpt-6-luna · ? for shortcuts\n');
  await sleep(1500);
  assert.equal(session.typed(), '', 'it would have sent half a sentence');
  await session.show(COMPOSER);
  await waitFor(() => session.typed().endsWith('\r'), { what: 'the line to be typed now' });
});

test('nothing is typed once something else runs in the pane', needsTmux, async (t) => {
  const fleet = createFleet(t);
  const session = await desk(t, fleet);
  await fleet.up();
  // The session is over and a shell has the pane, still showing the same screen.
  const input = path.join(session.dir, 'shell-input');
  tmux(session.socket, 'respawn-pane', '-k', '-t', session.pane, `cat ${session.dir}/screen; cat > ${input}`);
  await waitFor(() => fs.existsSync(input) && session.screen().includes('Ask Codex to do anything'), { what: 'the other program' });
  await fleet.cli(['tell', 'anybody there?']);
  await sleep(1500);
  tmux(session.socket, 'send-keys', '-t', session.pane, 'C-d');
  await sleep(200);
  assert.equal(fs.readFileSync(input, 'utf8'), '');
});

test('a session that only claims a pane is not woken by typing', needsTmux, async (t) => {
  // Codex's shared daemon hands every session the TMUX_PANE of the first one.
  const fleet = createFleet(t);
  const first = await desk(t, fleet);
  const socketPath = tmux(first.socket, 'display-message', '-p', '-t', '=desk:', '#{socket_path}').stdout.trim();
  const other = await openBus(t, fleet, { thread: 'thread-on-the-daemon', env: { TMUX: `${socketPath},1,0`, TMUX_PANE: first.pane } });
  const adopted = await other.call('soma_adopt', { force: true });
  assert.deepEqual([adopted.ok, adopted.wake], [true, 'pull']);
  await fleet.up();
  await fleet.cli(['tell', 'for the other one']);
  await sleep(1500);
  assert.equal(first.typed(), '');
  const { events } = await other.call('soma_inbox');
  assert.ok(events.some((event) => event.type === 'TELL'), 'it can still ask');
});
