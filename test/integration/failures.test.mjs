// How a turn can fail, and what follows. docs/plan.md §4.6. Usage limits are in limits.test.mjs, crashes in revive.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, report, started } from './support.mjs';

test('network failures are retried without a limit', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { retry_delays_s: [0.1, 0.1] },
    leads: { a: [[started, harness(), { fail: 'network' }], ...Array.from({ length: 5 }, () => [{ fail: 'network' }]), [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'done');
  const runs = fleet.codex.invocations({ lead: 'a' });
  assert.equal(runs.length, 7);
  assert.ok(runs.slice(1).every((run) => run.session === runs[0].thread));
  assert.equal(row.attempts, 0, `a retry is not a revival\n${fleet.describe()}`);
  assert.equal(fleet.events('LEAD_FAILED').length + fleet.events('LEAD_DEAD').length, 0);
});

for (const kind of ['high-demand', 'rate-limited', 'something nobody has seen before']) {
  test(`"${kind}" is retried once per delay, then the task fails`, needsTmux, async (t) => {
    const fleet = createFleet(t, { config: { retry_delays_s: [0.1, 0.1, 0.1] }, leads: { a: [[started, harness(), { fail: kind }], { repeat: [{ fail: kind }] }] } });
    await fleet.enqueue('a');
    await fleet.up();
    await fleet.until('a', 'failed');
    assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 4);
    await fleet.event('LEAD_FAILED', 'a');
    const [failed, ...more] = fleet.events('LEAD_FAILED', 'a');
    assert.deepEqual([failed.payload.class, more.length], ['transient', 0]);
    assert.ok(failed.payload.message.length > 0);
  });
}

test('a turn that works resets the retries', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { retry_delays_s: [0.1] },
    leads: { a: [[started, harness(), { fail: 'high-demand' }], [report('MILESTONE', { note: 'better' })], [{ fail: 'high-demand' }], [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
});

test('a login failure fails the lead and stops the queue until somebody has logged in', needsTmux, async (t) => {
  // A watchdog that ticks all the time: b must not slip in between the freed slot and the closed queue.
  const fleet = createFleet(t, { config: { max_leads: 1, tick_ms: 1 }, leads: { a: [[started, harness(), { fail: 'auth' }], [change('a'), completed()]], b: [goodTurn('b')] } });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  await fleet.until('a', 'failed');
  assert.equal((await fleet.event('LEAD_FAILED', 'a')).payload.class, 'auth');
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1, 'no retry');
  await sleep(500);
  assert.equal(fleet.row('b').status, 'queued', 'b would fail the same way');
  assert.equal((await fleet.status()).paused, true);
  await fleet.cli(['queue', 'resume']);
  await fleet.until('b', 'done');
});

test('a thread that codex no longer knows fails the lead at once', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), ask('Which colour?')]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting');
  fs.rmSync(`${fleet.world.codexHome}/sessions`, { recursive: true });
  await fleet.cli(['answer', 'a', 'teal']);
  await fleet.until('a', 'failed');
  assert.equal((await fleet.event('LEAD_FAILED', 'a')).payload.class, 'thread');
});

test('a damaged thread id never becomes a new, empty thread', needsTmux, async (t) => {
  // Codex takes an id that is not a UUID for a thread's name, finds none and quietly starts over.
  const fleet = createFleet(t, { leads: { a: [[started, harness(), ask('Which colour?')]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting');
  await fleet.cli(['kill', 'a', 'to change its row']);
  await fleet.until('a', 'killed');
  await fleet.cli(['down']);
  const file = fleet.file('state/fleet.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(fleet.row('a').thread_id, 'garbage'));
  await fleet.cli(['resume', 'a']);
  await fleet.up();
  await waitFor(() => fleet.row('a').status !== 'killed' && fleet.row('a').status !== 'queued', { what: 'a to start again' });
  await fleet.until('a', 'failed');
  assert.equal((await fleet.event('LEAD_FAILED', 'a')).payload.class, 'thread');
  assert.equal(fleet.codex.log('step').filter((entry) => entry.turn > 0).length, 0, 'no turn was played on another thread');
});
