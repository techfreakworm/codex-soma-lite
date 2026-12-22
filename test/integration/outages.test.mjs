// Turns, runners and disks that fail under the orchestrator and the watchdog, and what must not get lost with them.
// docs/plan.md §5.4, §5.6, §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isAlive, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, started } from './support.mjs';

const inbox = { tool: 'soma_inbox' };
const turnsOf = (fleet) => fleet.codex.invocations({ lead: 'orch' });
const orchRunner = (fleet) => JSON.parse(fs.readFileSync(fleet.file('orch/runner.json'), 'utf8'));
const turnEnds = (fleet, n) => waitFor(() => fleet.codex.log('end').length >= n, { timeout: 30_000, what: () => `${n} finished turns\n${fleet.describe()}` });
/** Waits until a later turn than the first knows of something, from its prompt or from its inbox. */
const hearsLater = (fleet, text) => waitFor(() => {
  const [first, ...later] = turnsOf(fleet);
  return later.some((turn) => turn.prompt.includes(text)) || fleet.codex.toolCalls('orch', 'soma_inbox').some((call) => call.pid !== first?.pid && JSON.stringify(call.reply).includes(text));
}, { timeout: 30_000, what: () => `a second turn that hears of "${text}"\n${fleet.describe()}` });

test('an instruction is not lost with the turn that read it', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { orch: [[inbox, { fail: 'network' }], { repeat: [inbox] }] } });
  await fleet.cli(['orch', 'Take in the backlog']);
  await hearsLater(fleet, 'Take in the backlog');
});

test('a question is not lost with the orchestrator that read it', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: {
      a: [[started, harness(), ask('Which colour?')], [change('a'), completed()]],
      orch: [[inbox, { hold: 'never' }], { repeat: [inbox, { tool: 'soma_answer', args: { lead: 'a', answer: 'teal' } }] }],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting');
  await fleet.cli(['orch']);
  await waitFor(() => fleet.codex.toolCalls('orch', 'soma_inbox').length >= 1, { timeout: 30_000, what: () => `the inbox to be read\n${fleet.describe()}` });
  const { pid, codex } = orchRunner(fleet);
  process.kill(pid, 'SIGKILL');
  process.kill(codex.pid, 'SIGKILL');
  await fleet.cli(['orch'], { expect: null }); // the watchdog may have started it again already
  await fleet.until('a', 'done', { timeout: 60_000 });
  assert.match(fleet.codex.invocations({ lead: 'a' })[1].prompt, /teal/);
});

test('the watchdog lives through a second in which nothing can be written', needsTmux, async (t) => {
  const fleet = createFleet(t, { trouble: true, leads: { a: [goodTurn('a')] } });
  await fleet.up();
  const { pid } = JSON.parse(fs.readFileSync(fleet.file('state/watchdog.json'), 'utf8'));
  fs.chmodSync(fleet.file('state'), 0o500);
  await sleep(1000);
  fs.chmodSync(fleet.file('state'), 0o700);
  await fleet.enqueue('a');
  await fleet.until('a', 'done');
  assert.ok(isAlive(pid), 'it is still the same one');
});

test('a headless orchestrator that was killed is started again', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { orch: [{ repeat: [inbox] }] } });
  await fleet.up();
  await fleet.cli(['orch', 'hello']);
  await turnEnds(fleet, 1);
  process.kill(orchRunner(fleet).pid, 'SIGKILL');
  await fleet.cli(['tell', 'are you there?']);
  await hearsLater(fleet, 'are you there?');
});

// It gives a sign of life every 30 s, so this takes that long.
test('and so is one that ended because nothing could be written for half a minute', needsTmux, async (t) => {
  const fleet = createFleet(t, { trouble: true, leads: { orch: [{ repeat: [inbox] }] } });
  await fleet.up();
  await fleet.cli(['orch', 'hello']);
  await turnEnds(fleet, 1);
  fs.chmodSync(fleet.file('state'), 0o500);
  await sleep(33_000);
  fs.chmodSync(fleet.file('state'), 0o700);
  await fleet.cli(['tell', 'are you there?']);
  await hearsLater(fleet, 'are you there?');
});

test('codex never goes on without the runner of the orchestrator either', { ...needsTmux, concurrency: 2 }, async (t) => {
  const damages = {
    'its lease is damaged': (fleet) => {
      fs.writeFileSync(fleet.file('state/orch.lease'), '{"holder_id":');
      return () => {};
    },
    'nothing can be written for it, as on a full disk': (fleet) => {
      fs.chmodSync(fleet.file('orch'), 0o500);
      return () => fs.chmodSync(fleet.file('orch'), 0o700);
    },
  };
  await Promise.all(Object.entries(damages).map(([what, damage]) => t.test(what, async (t2) => {
    const fleet = createFleet(t2, { trouble: true, leads: { orch: [[inbox, { sh: 'linger here' }], { repeat: [inbox] }] } });
    await fleet.up();
    await fleet.cli(['orch', 'watch the fleet']);
    await fleet.lingering('here');
    const { pid } = orchRunner(fleet);
    const repair = damage(fleet);
    try {
      await sleep(6000);
      const left = fleet.processes(/linger here/).map(({ command }) => command.slice(0, 120));
      assert.ok(isAlive(pid) || left.length === 0, `its runner is gone, and this goes on:\n${left.join('\n')}`);
    } finally {
      repair();
    }
  })));
});

test('the budget of the orchestrator also counts on a new thread, after the old one was lost', needsTmux, async (t) => {
  const spend = (input) => ({ usage: { input, cached: 0, output: 0 } });
  const fleet = createFleet(t, {
    config: { orch: { model: 'gpt-6-luna', effort: 'low', tokens: 10_000 } },
    leads: { orch: [[inbox, spend(1000)], { repeat: [inbox, spend(20_000), { sleep: 1000 }] }] },
  });
  await fleet.cli(['orch', 'one']);
  await turnEnds(fleet, 1);
  assert.equal(fleet.events('BUDGET').length, 0);
  fs.rmSync(path.join(fleet.world.codexHome, 'sessions'), { recursive: true });
  await fleet.cli(['tell', 'two']);
  await waitFor(() => fleet.events('BUDGET').some(({ payload }) => payload.pct === 100), { timeout: 30_000, what: () => `BUDGET 100\n${fleet.describe()}` });
});
