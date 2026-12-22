// Rate limits: freeze admission before the account runs dry, and wait out a limit that was hit. docs/plan.md §4.6, §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsTmux, sleep } from '../helpers.mjs';
import { change, completed, createFleet, goodTurn, harness, started } from './support.mjs';

const window = (used_percent, window_minutes, inSeconds) => ({ used_percent, window_minutes, resets_at: Math.ceil(Date.now() / 1000) + inSeconds });

test('a nearly used-up window freezes admission until it resets, and running leads go on', needsTmux, async (t) => {
  const primary = window(96, 300, 5);
  const fleet = createFleet(t, {
    config: { freeze_at_percent: 95 },
    leads: { a: [[started, { rate: { primary, secondary: window(20, 10_080, 9_999) } }, harness(), { hold: 'a' }, change('a'), completed()]], b: [goodTurn('b')] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const limited = await fleet.event('LIMITED');
  assert.partialDeepStrictEqual(limited.payload, { reason: 'threshold', window: 'primary', used_percent: 96, resets_at: primary.resets_at * 1000 });
  await fleet.enqueue('b');
  await sleep(700);
  assert.equal(fleet.row('b').status, 'queued', 'a slot is free, but the account is nearly out');
  assert.equal(fleet.row('a').status, 'running');
  assert.equal((await fleet.status()).frozen_until, primary.resets_at * 1000);

  const spawned = await fleet.event('SPAWNED', 'b');
  assert.ok(spawned.ts >= primary.resets_at * 1000, 'not before the reset');
  await fleet.until('b', 'done');
  assert.equal(fleet.events('LIMITED').length, 1, 'said once per freeze');
  fleet.codex.release('a');
  await fleet.until('a', 'done');
});

test('with both windows full, the later reset counts', needsTmux, async (t) => {
  const [primary, secondary] = [window(99, 300, 2), window(97, 10_080, 6)];
  const fleet = createFleet(t, { leads: { a: [[started, { rate: { primary, secondary } }, harness(), { hold: 'a' }, change('a'), completed()]], b: [goodTurn('b')] } });
  await fleet.enqueue('a');
  await fleet.up();
  const limited = await fleet.event('LIMITED');
  assert.partialDeepStrictEqual(limited.payload, { window: 'secondary', resets_at: secondary.resets_at * 1000 });
  await fleet.enqueue('b');
  const spawned = await fleet.event('SPAWNED', 'b');
  assert.ok(spawned.ts >= secondary.resets_at * 1000);
  fleet.codex.release('a');
  await Promise.all(['a', 'b'].map((id) => fleet.until(id, 'done')));
});

test('hitting the usage limit parks the lead until the reset, freezes the queue, and then it goes on', needsTmux, async (t) => {
  const primary = window(100, 300, 5);
  const fleet = createFleet(t, {
    leads: {
      a: [[started, harness(), change('a'), { rate: { primary, secondary: window(40, 10_080, 9_999) } }, { fail: 'usage-limit' }], [change('b'), completed()]],
      b: [goodTurn('b')],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'parked');
  assert.deepEqual([row.reason, row.parked_until], ['usage-limit', primary.resets_at * 1000]);
  assert.partialDeepStrictEqual(fleet.events('PARKED', 'a')[0].payload, { reason: 'usage-limit', until: primary.resets_at * 1000 });
  await fleet.enqueue('b');
  await fleet.event('LIMITED');
  await sleep(500);
  assert.equal(fleet.row('b').status, 'queued');

  await fleet.until('a', 'done');
  const [first, second] = fleet.codex.invocations({ lead: 'a' });
  assert.ok(second.at >= primary.resets_at * 1000, 'not before the reset');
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
