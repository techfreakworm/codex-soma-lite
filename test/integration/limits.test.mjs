// Rate limits: freeze admission before the account runs dry, and wait out a limit that was hit. docs/plan.md §4.6, §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsTmux, sleep } from '../helpers.mjs';
import { change, completed, createFleet, goodTurn, harness, started } from './support.mjs';

const window = (used_percent, window_minutes, resets_in) => ({ used_percent, window_minutes, resets_in });
/** When a window that the fake reported resets, in ms. */
const resetOf = (fleet, name) => fleet.codex.log('rate')[0][name].resets_at * 1000;

test('a nearly used-up window freezes admission until it resets, and running leads go on', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { freeze_at_percent: 95 },
    leads: { a: [[started, { rate: { primary: window(96, 300, 8), secondary: window(20, 10_080, 9_999) } }, harness(), { hold: 'a' }, change('a'), completed()]], b: [goodTurn('b')] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const limited = await fleet.event('LIMITED');
  const reset = resetOf(fleet, 'primary');
  assert.partialDeepStrictEqual(limited.payload, { reason: 'threshold', window: 'primary', used_percent: 96, resets_at: reset });
  await fleet.enqueue('b');
  await sleep(700);
  assert.equal(fleet.row('b').status, 'queued', 'a slot is free, but the account is nearly out');
  assert.equal(fleet.row('a').status, 'running');
  assert.equal((await fleet.status()).frozen_until, reset);

  const spawned = await fleet.event('SPAWNED', 'b');
  assert.ok(spawned.ts >= reset, 'not before the reset');
  await fleet.until('b', 'done');
  assert.equal(fleet.events('LIMITED').length, 1, 'said once per freeze');
  fleet.codex.release('a');
  await fleet.until('a', 'done');
});

test('with both windows full, the later reset counts', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, { rate: { primary: window(99, 300, 5), secondary: window(97, 10_080, 9) } }, harness(), { hold: 'a' }, change('a'), completed()]], b: [goodTurn('b')] } });
  await fleet.enqueue('a');
  await fleet.up();
  const limited = await fleet.event('LIMITED');
  const reset = resetOf(fleet, 'secondary');
  assert.partialDeepStrictEqual(limited.payload, { window: 'secondary', resets_at: reset });
  await fleet.enqueue('b');
  const spawned = await fleet.event('SPAWNED', 'b');
  assert.ok(spawned.ts >= reset);
  fleet.codex.release('a');
  await Promise.all(['a', 'b'].map((id) => fleet.until(id, 'done')));
});

test('hitting the usage limit parks the lead until the reset, freezes the queue, and then it goes on', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: {
      a: [[started, harness(), change('a'), { rate: { primary: window(100, 300, 8), secondary: window(40, 10_080, 9_999) } }, { fail: 'usage-limit' }], [change('b'), completed()]],
      b: [goodTurn('b')],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'parked');
  const reset = resetOf(fleet, 'primary');
  assert.deepEqual([row.reason, row.parked_until], ['usage-limit', reset]);
  assert.partialDeepStrictEqual(fleet.events('PARKED', 'a')[0].payload, { reason: 'usage-limit', until: reset });
  await fleet.enqueue('b');
  await fleet.event('LIMITED');
  await sleep(500);
  assert.equal(fleet.row('b').status, 'queued');

  await fleet.until('a', 'done');
  const [first, second] = fleet.codex.invocations({ lead: 'a' });
  assert.ok(second.at >= reset, 'not before the reset');
  assert.deepEqual([second.command, second.session], ['resume', first.thread]);
  await fleet.until('b', 'done');
  assert.equal(fleet.events('LEAD_FAILED').length + fleet.events('LEAD_DEAD').length, 0);
});

test('without numbers from the server, a usage limit is waited out for usage_limit_fallback_s', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { usage_limit_fallback_s: 3 },
    leads: { a: [[started, harness(), { fail: 'usage-limit' }], [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'parked');
  await fleet.until('a', 'done');
  const [first, second] = fleet.codex.invocations({ lead: 'a' });
  assert.ok(second.at - first.at >= 3000, `resumed after ${second.at - first.at} ms`);
});
