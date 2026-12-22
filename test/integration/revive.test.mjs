// Dead runners come back on the same thread, a limited number of times. docs/plan.md §4.3 and §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isAlive, needsTmux, waitFor } from '../helpers.mjs';
import { getRow, transition, updateFleet } from '../../lib/fleet.mjs';
import { defaultDeps, tick } from '../../lib/watchdog.mjs';
import { ask, change, completed, createFleet, gone, harness, report, started } from './support.mjs';

test('a runner killed in the middle of a turn comes back after the cooldown, on the same thread', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { revive: { max: 3, cooldown_s: [1.5, 1.5, 1.5] } },
    leads: { a: [[started, harness(), change('a'), { sh: 'linger here' }], [change('b'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const command = await fleet.lingering('here');
  // The runner writes its state on every meter pass; wait until it knows its codex.
  const before = await waitFor(() => { const state = fleet.runner('a'); return state.codex && state; }, { what: 'runner.json to name codex' });
  const thread = fleet.row('a').thread_id;
  process.kill(before.pid, 'SIGKILL');

  const dead = await fleet.event('LEAD_DEAD', 'a');
  assert.ok(isAlive(before.codex.pid), 'its codex lives on, as the real one does during a long command');
  const revived = await fleet.event('REVIVED', 'a');
  assert.ok(revived.ts - dead.ts >= 1400, `revived ${revived.ts - dead.ts} ms after the death was seen`);
  assert.equal(revived.payload.attempt, 1);
  await gone([before.codex.pid, command.pid], 'the old codex and the command it left running');

  const row = await fleet.until('a', 'done');
  const [first, second, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual(more, [], 'the new runner did not run into the old one');
  assert.deepEqual([second.command, second.session], ['resume', thread]);
  assert.equal(first.thread, thread);
  assert.equal(row.attempts, 1);
  assert.deepEqual(fleet.commits('a'), ['feat: add a', 'feat: add b'], 'the work of the first turn is still there');
  assert.equal(fleet.events('GAVE_UP').length, 0);
});

test('no command of a dead turn survives, even if codex went down with its runner', needsTmux, async (t) => {
  // When something in the runner's terminal session has opened /dev/tty, the runner's death sends SIGHUP to the whole
  // foreground group (measured on macOS; Linux always does). It ends codex and not codex's command, which has a session
  // of its own. A shell wrapper around codex is enough. The meter never ran, so nobody has written down the command.
  const fleet = createFleet(t, {
    config: { meter_interval_s: 60 },
    leads: { a: [[started, harness(), { sh: 'linger here' }], [change('b'), completed()]] },
  });
  const codex = `${fleet.world.bin}/codex`;
  fs.renameSync(codex, `${codex}-inner`);
  fs.writeFileSync(codex, `#!/bin/sh\nexec "${codex}-inner" "$@"\n`, { mode: 0o755 });
  await fleet.enqueue('a');
  await fleet.up();
  const command = await fleet.lingering('here');
  const { pid } = await waitFor(() => { const state = fleet.runner('a'); return state.codex && state; }, { what: 'runner.json to name codex' });
  process.kill(pid, 'SIGKILL');
  await fleet.until('a', 'done');
  assert.ok(!isAlive(command.pid), 'it would go on changing the worktree next to the resumed lead');
});

test('codex crashing takes its runner down, and the fourth death is final', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { revive: { max: 3, cooldown_s: [0.2, 0.3, 0.4] } },
    leads: { a: [{ repeat: [report('MILESTONE', { note: 'here we go' }), { exit: 101 }] }] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'failed', { timeout: 90_000 });
  const gaveUp = await fleet.event('GAVE_UP', 'a');
  assert.equal(gaveUp.payload.attempts, 3);
  assert.equal(fleet.events('GAVE_UP').length, 1);
  assert.deepEqual(fleet.events('REVIVED', 'a').map((event) => event.payload.attempt), [1, 2, 3]);
  const runs = fleet.codex.invocations({ lead: 'a' });
  assert.equal(runs.length, 4, 'one start and three revivals');
  assert.equal(new Set(runs.map((run) => run.thread)).size, 1, 'always the same thread');
  assert.equal(row.attempts, 3);
  await waitFor(() => fleet.sessions().join() === 'watchdog', { what: 'the lead session to be gone or dead' });
  await fleet.toast(/\ba was given up|a.*gave up|given up.*\ba\b/i);
});

test('a lead that is given up leaves nothing running', needsTmux, async (t) => {
  // The first death is the last one here. With the usual settings it is the fourth.
  const fleet = createFleet(t, { config: { revive: { max: 0, cooldown_s: [0.2] } }, leads: { a: [[started, harness(), { sh: 'linger command' }]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.lingering('command');
  process.kill(fleet.runner('a').pid, 'SIGKILL'); // codex and its command live on
  await fleet.until('a', 'failed');
  await fleet.ended(/linger command| exec /);
});

test('a runner that dies while its lead waits for an answer comes back without using an attempt', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: { a: [[started, harness(), ask('Which colour?')], [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting');
  const old = fleet.runner('a').pid;
  process.kill(old, 'SIGKILL');
  await waitFor(() => { const { pid } = fleet.runner('a'); return pid !== old && isAlive(pid); }, { timeout: 30_000, what: () => `a new runner\n${fleet.describe()}` });
  assert.equal(fleet.row('a').status, 'waiting', 'the question is still open');
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1, 'and no turn was spent on finding out');
  await fleet.cli(['answer', 'a', 'teal']);
  const row = await fleet.until('a', 'done');
  assert.equal(row.attempts, 0);
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 2);
});

for (const attempts of [0, 3]) {
  test(`a lead that finishes while the watchdog looks is not reported dead, after ${attempts} earlier deaths`, needsTmux, async (t) => {
    const fleet = createFleet(t);
    await fleet.enqueue('a');
    const { home, env } = { home: fleet.world.home, env: fleet.world.env };
    const move = (status, patch) => updateFleet(home, (all) => transition(getRow(all, 'a'), status, { now: Date.now(), patch }));
    move('running', { launched_at: Date.now() - 600_000, attempts });
    fs.mkdirSync(fleet.file('leads/a'), { recursive: true });
    fs.writeFileSync(fleet.file('leads/a/runner.json'), JSON.stringify({ pid: 4_000_000, start: Date.now() - 600_000, phase: 'deciding', children: [] }));
    let finished = false;
    await tick({
      ...defaultDeps({ home, env }), startGate: async () => {}, launchRunner: async () => assert.fail('there is nothing to revive'),
      isAlive(pid) {
        // The runner moves its row and exits; the watchdog read the row a moment before that.
        if (pid === 4_000_000 && !finished) {
          finished = true;
          move('completing');
        }
        return isAlive(pid) && pid !== 4_000_000;
      },
    });
    assert.ok(finished, 'the watchdog did look at the runner');
    assert.equal(fleet.row('a').status, 'completing');
    assert.deepEqual(fleet.events().map((event) => event.type), []);
  });
}

test('a message taken by a turn that then crashed is delivered again', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: {
      a: [
        [started, harness(), { hold: 'sent' }, report('MILESTONE', { note: 'one' }), { exit: 101 }],
        [report('MILESTONE', { note: 'two' }), change('a'), completed()],
      ],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.called('a', 2);
  await fleet.cli(['send', 'a', 'use the blue one']);
  fleet.codex.release('sent');
  await fleet.until('a', 'done');
  const [, , milestone] = fleet.codex.toolCalls('a', 'soma_report');
  const [message] = milestone.reply.messages;
  assert.partialDeepStrictEqual(message, { kind: 'message', text: 'use the blue one' });
  const [, second] = fleet.codex.invocations({ lead: 'a' });
  const later = fleet.codex.toolCalls('a').filter((call) => call.turn === 1).flatMap((call) => call.reply.messages ?? []);
  const again = second.prompt.includes('use the blue one') || later.some((each) => each.id === message.id);
  assert.ok(again, 'the revived turn hears it too, in its prompt or with a reply');
});
