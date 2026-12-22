// The budget: a warning at 80 %, a stop at 100 %, and a raise that lets the lead go on. docs/plan.md §4.4 and §6.
//
// A fake model request costs 200 tokens by the plan's formula unless a step sets its `usage`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isAlive, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, harness, readNdjson, report, started } from './support.mjs';

const only = (caps) => ({ budgets: { standard: { tokens: 0, requests: 0, active_minutes: 0, ...caps } } });
const spend = (tokens) => ({ usage: { input: tokens, cached: 0, output: 0 } });

test('a warning at 80 %, a stop at 100 %, and a raise', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: only({ tokens: 10_000 }),
    leads: {
      a: [
        [
          started, harness(), spend(7_700), { hold: 'warned' }, report('MILESTONE', { note: 'still going' }),
          { hold: 'enough' }, { ...change('a'), usage: { input: 3_000, cached: 0, output: 0 } }, { sh: 'linger here' },
        ],
        [change('b'), completed()],
      ],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();

  const warning = await fleet.event('BUDGET', 'a');
  assert.partialDeepStrictEqual(warning.payload, { pct: 80, by: 'tokens' });
  await waitFor(() => readNdjson(fleet.file('leads/a/mailbox.ndjson')).length > 0, { what: 'the message that goes with it' });
  fleet.codex.release('warned');
  const milestone = await waitFor(() => fleet.codex.toolCalls('a', 'soma_report')[2], { what: 'the third report' });
  assert.deepEqual(milestone.reply.messages.map((message) => message.kind), ['budget'], 'the lead hears it with its next bus reply');
  assert.equal(fleet.row('a').status, 'running');

  fleet.codex.release('enough');
  const row = await fleet.until('a', 'parked');
  assert.equal(row.reason, 'budget');
  const trip = await fleet.event('BUDGET', 'a', { nth: 2 });
  assert.partialDeepStrictEqual(trip.payload, { pct: 100, by: 'tokens' });
  assert.equal((await fleet.event('PARKED', 'a')).payload.reason, 'budget');
  assert.ok(fs.existsSync(fleet.file('leads/a/BUDGET_TRIPPED')));
  const [end] = fleet.codex.log('end');
  assert.equal(end.code, 1, 'codex was stopped with SIGINT, which cleans up the running command');
  await fleet.ended(/ exec |linger|codex-soma\.mjs runner/);

  await fleet.cli(['budget', 'a', '--tokens', '10500']);
  await sleep(500);
  assert.equal(fleet.row('a').status, 'parked', 'the new cap would trip at once, so the lead stays where it is');
  await fleet.cli(['budget', 'a', '--tokens', '50000']);
  await fleet.until('a', 'done');
  assert.ok(!fs.existsSync(fleet.file('leads/a/BUDGET_TRIPPED')));
  const [first, second, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual([second.command, second.session, more.length], ['resume', first.thread, 0]);
  assert.deepEqual(fleet.events('BUDGET', 'a').map((event) => event.payload.pct), [80, 100], 'each said once');
  assert.equal(fleet.events('LEAD_DEAD').length, 0);
  assert.deepEqual(fleet.commits('a'), ['feat: add a', 'feat: add b']);
});

test('a raise never lowers a cap, and repeating it changes nothing', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: only({ tokens: 10_000 }), leads: { a: [[started, harness(), { hold: 'end' }, change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  await fleet.cli(['budget', 'a', '--tokens', '20000']);
  await fleet.cli(['budget', 'a', '--tokens', '20000']);
  await fleet.cli(['budget', 'a', '--tokens', '5000']);
  assert.equal(fleet.row('a').caps.tokens, 20_000);
  fleet.codex.release('end');
  await fleet.until('a', 'done');
});

test('a lead that finishes on its last token is done, not parked', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: only({ tokens: 10_000 }),
    leads: { a: [[started, harness(), change('a'), completed(), spend(30_000), { sleep: 1500 }]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  assert.equal(fleet.events('PARKED').length, 0);
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1);
});

test('the runner stops an expensive lead even when no watchdog is there', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: only({ tokens: 10_000 }),
    leads: { a: [[started, harness(), { hold: 'alone' }, spend(30_000), { sh: 'linger here' }]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  await fleet.cli(['down']);
  assert.deepEqual(fleet.sessions(), ['lead-a'], '`down` stops the watchdog and leaves the lead running');
  fleet.codex.release('alone');
  assert.equal((await fleet.until('a', 'parked')).reason, 'budget');
  assert.equal(fleet.events('BUDGET', 'a').filter((event) => event.payload.pct === 100).length, 1);
  await fleet.ended(/ exec |linger/);
});

test('a codex that ignores SIGINT is killed after stop_grace_s, and so is what it left running', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { ...only({ tokens: 10_000 }), stop_grace_s: 1 },
    leads: { a: [[started, harness(), { deaf: true }, spend(30_000), { sh: 'linger here' }]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.lingering('here');
  assert.equal((await fleet.until('a', 'parked')).reason, 'budget');
  assert.deepEqual(fleet.processes(/ exec |linger/), [], 'all gone before the row says so');
  assert.equal(fleet.codex.log('ignored').length, 1, 'it was asked first');
  assert.equal(fleet.codex.log('end').length, 0);
});

test('the cap holds, whatever is damaged while a lead works', { ...needsTmux, concurrency: 4 }, async (t) => {
  const readOnly = (dir) => (fleet) => {
    fs.chmodSync(fleet.file(dir), 0o500);
    return () => fs.chmodSync(fleet.file(dir), 0o700);
  };
  const damages = {
    'the settings are gone': (fleet) => { fs.rmSync(fleet.file('codex-soma.json')); return () => {}; },
    'its usage is damaged': (fleet) => { fs.writeFileSync(fleet.file('leads/a/usage.json'), '{"est_tok'); return () => {}; },
    'no event can be written': readOnly('events'),
    'nothing can be written in state/': readOnly('state'),
  };
  await Promise.all(Object.entries(damages).map(([what, damage]) => t.test(what, async (t2) => {
    const fleet = createFleet(t2, {
      trouble: true, config: { budgets: { standard: { tokens: 10_000, requests: 0, active_minutes: 0 } } },
      leads: { a: [[started, harness(), { sh: 'linger here > /dev/null 2>&1 &' }, { hold: 'damaged' }, { usage: { input: 50_000, cached: 0, output: 0 } }, { sh: 'linger spending' }]] },
    });
    await fleet.enqueue('a');
    await fleet.up();
    await fleet.lingering('here');
    const { pid } = fleet.runner('a');
    const repair = damage(fleet);
    try {
      await sleep(1500);
      assert.ok(isAlive(pid) && fleet.processes(/ exec .*--json/).length > 0, 'the damage alone changes nothing');
      fleet.codex.release('damaged');
      await fleet.ended(/ exec .*--json|linger/);
    } finally {
      repair();
    }
  })));
});

/** Commands that are over at once. Each is a model request, so each brings a new number, if codex writes one down. */
const work = (n) => Array.from({ length: n }, () => ({ sh: 'true' }));
/** The runner waits 30 s for the first number. The cap is far away, so only the missing numbers can stop a lead. */
const SOON = { ...only({ tokens: 1_000_000 }), blind_after_s: 1 };
const silent = [{ mute: true }, ...work(6), { sh: 'linger here' }];
const blind = [...work(1), ...silent];
const NO_NUMBERS = {
  'there is none at all': { script: { rollout: false }, turns: [[started, harness(), ...work(4), { sh: 'linger here' }]] },
  'they stop moving': { turns: [[started, harness(), ...blind]] },
  // Codex writes a number before a command and another line after it, so the runner sees the file grow once more.
  'they stop moving during a long command': { turns: [[started, harness(), { sh: 'sleep 1.5' }, ...silent]] },
  'a thread that had some goes on without': { turns: [[started, harness(), ask('Go on?')], silent] },
};

test('a lead is stopped when there are no numbers about what it spends', { ...needsTmux, concurrency: 4 }, async (t) => {
  await Promise.all(Object.entries(NO_NUMBERS).map(([what, { script, turns }]) => t.test(what, async (t2) => {
    const fleet = createFleet(t2, { config: SOON, script, leads: { a: turns } });
    await fleet.enqueue('a');
    await fleet.up();
    if (turns.length > 1) {
      await fleet.until('a', 'waiting');
      await fleet.cli(['answer', 'a', 'yes']);
    }
    const row = await fleet.until('a', 'parked');
    await fleet.ended(/ exec .*--json|linger/);
    assert.equal(row.reason, 'unmeasured');
    assert.partialDeepStrictEqual(fleet.events('METER_BLIND', 'a').map(({ payload }) => payload), [{ stopped: true, times: 1 }]);
    await fleet.toast(/\ba\b.*spending can't be measured/s);
    for (const [where, text] of Object.entries({ status: (await fleet.cli(['status'])).stdout, digest: (await fleet.cli(['digest'])).stdout })) assert.match(text, /spending can't be measured/, where);
  })));
});

test('a lead that has finished without any numbers is done, not parked', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { ...SOON, blind_after_s: 5 }, script: { rollout: false },
    leads: { a: [[started, harness(), change('a'), completed(), { sh: 'linger here' }]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  assert.equal(fleet.events('PARKED').length, 0);
});

for (const [what, script] of [['however many commands it runs and however long one takes', {}], ['also when codex writes nothing else about its commands', { finished: false }]]) {
  test(`a lead whose numbers move is left alone, ${what}`, needsTmux, async (t) => {
    const fleet = createFleet(t, { config: SOON, script, leads: { a: [[started, harness(), ...work(8), { sh: 'sleep 3' }, ...work(4), change('a'), completed()]] } });
    await fleet.enqueue('a');
    await fleet.up();
    await fleet.until('a', 'done');
    assert.equal(fleet.events('PARKED').length, 0);
  });
}

test('a lead is left alone when its runner is behind and finds many reports at once', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: SOON, leads: { a: [[started, harness(), ...work(1), { hold: 'asleep' }, ...work(20), { hold: 'awake' }, change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  const ran = (n) => waitFor(() => fleet.codex.log('shell').length === n, { timeout: 30_000, what: () => `${n} commands\n${fleet.describe()}` });
  await ran(1);
  await fleet.whileAsleep('a', async () => {
    fleet.codex.release('asleep');
    await ran(21);
  });
  await sleep(1500); // it reads all of them, and codex writes nothing meanwhile
  fleet.codex.release('awake');
  await fleet.until('a', 'done');
  assert.equal(fleet.events('PARKED').length, 0);
});

test('the third time in a row fails the task, and a turn with numbers starts the count again', needsTmux, async (t) => {
  const good = [...work(3), ask('Go on?')];
  const fleet = createFleet(t, {
    config: { ...SOON, max_leads: 2 },
    leads: { a: [[started, harness(), ...blind], blind, blind], b: [[started, harness(), ...blind], blind, good, blind, blind] },
  });
  const parked = (id, nth) => fleet.event('PARKED', id, { nth, timeout: 60_000 });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  for (const n of [1, 2]) {
    await Promise.all(['a', 'b'].map((id) => parked(id, n)));
    for (const id of ['a', 'b']) await fleet.cli(['resume', id, 'try again']);
  }
  await fleet.until('a', 'failed');
  assert.deepEqual(fleet.events('METER_BLIND', 'a').map(({ payload }) => payload.times), [1, 2, 3]);
  await fleet.until('b', 'waiting');
  await fleet.cli(['answer', 'b', 'yes']);
  await parked('b', 3);
  await fleet.cli(['resume', 'b', 'try again']);
  await parked('b', 4);
  await fleet.until('b', 'parked'); // two in a row since the good turn, not four
});

test('without a rollout the meter uses what codex says at the end of a turn, and reports that once', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: only({ tokens: 10_000 }),
    script: { rollout: false },
    leads: { a: [[started, harness(), spend(30_000)]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  assert.equal((await fleet.until('a', 'parked')).reason, 'budget');
  assert.equal(fleet.events('METER_BLIND', 'a').length, 1);
  assert.ok(fleet.usage('a').est_tokens >= 30_000, 'never a silent zero');
});

for (const [cap, value, steps] of [
  ['requests', 6, Array.from({ length: 8 }, () => report('MILESTONE', { note: 'one more' }))],
  ['active_minutes', 0.02, []],
]) {
  test(`the ${cap} cap stops a lead too`, needsTmux, async (t) => {
    const fleet = createFleet(t, { config: only({ [cap]: value }), leads: { a: [[started, harness(), ...steps, { sh: 'linger here' }]] } });
    await fleet.enqueue('a');
    await fleet.up();
    assert.equal((await fleet.until('a', 'parked')).reason, 'budget');
    const trip = fleet.events('BUDGET', 'a').find((event) => event.payload.pct === 100);
    assert.equal(trip.payload.by, cap);
    await fleet.ended(/ exec |linger|codex-soma\.mjs runner/);
  });
}
