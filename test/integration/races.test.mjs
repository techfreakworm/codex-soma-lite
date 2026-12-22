// Two things at once: what a review of the watchdog and the runner found, seen from outside. docs/plan.md §4.2 to §4.5, §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isAlive, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { isUrgent } from '../../lib/events.mjs';
import { change, completed, createFleet, harness, openBus, report, started } from './support.mjs';

const turnsOf = (fleet, lead = 'a') => fleet.codex.invocations({ lead });

test('a kill holds, whenever it comes while a lead is about to park', needsTmux, async (t) => {
  // Between the end of a turn and the row that says `parked` lie a few hundred milliseconds. Eight kills are spread over them.
  const ids = [...'abcdefgh'];
  const fleet = createFleet(t, {
    config: { max_leads: ids.length },
    leads: Object.fromEntries(ids.map((id) => [id, [[started, harness(), { fail: 'usage-limit' }], { repeat: [change('after-the-kill'), completed()] }]])),
  });
  const orch = await openBus(t, fleet, { thread: 'thread-orch' }); // answers within milliseconds; a new process of the CLI would not
  await orch.call('soma_adopt');
  await fleet.enqueue(...ids);
  await fleet.up();
  const before = await Promise.all(ids.map(async (id, i) => {
    await waitFor(() => fleet.runner(id).phase === 'deciding', { interval: 2, timeout: 60_000, what: () => `the first turn of ${id} to end\n${fleet.describe()}` });
    await sleep(i * 25);
    const { status } = fleet.row(id);
    assert.equal((await orch.call('soma_kill', { lead: id, reason: 'enough' })).ok, true);
    return status;
  }));
  t.diagnostic(`they were ${before.join(', ')}`);
  await sleep(4000); // the usage limit is over by then
  assert.deepEqual(ids.map((id) => [id, fleet.row(id).status, turnsOf(fleet, id).length]), ids.map((id) => [id, 'killed', 1]));
});

test('a message that comes while the checks run sends the lead back to work', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), change('a'), completed()], [change('changelog'), completed()]] } });
  await fleet.enqueue({ id: 'a', verify_hint: 'until [ -e "$HOME/go-on" ]; do sleep 0.1; done' });
  await fleet.up();
  await waitFor(() => fleet.checks().length === 1, { timeout: 30_000, what: () => `the checks to run\n${fleet.describe()}` });
  await fleet.cli(['send', 'a', 'Also update the changelog']);
  fs.writeFileSync(path.join(fleet.world.userHome, 'go-on'), '');
  await fleet.until('a', 'done');
  const [, second, ...more] = turnsOf(fleet);
  assert.deepEqual([second.command, more.length], ['resume', 0]);
  assert.ok(second.prompt.includes('Also update the changelog'), second.prompt);
  assert.deepEqual(fleet.commits('a'), ['feat: add a', 'feat: add changelog']);
  assert.deepEqual([fleet.events('GATE_FAILED').length, fleet.events('WRITEBACK_OK').length], [0, 1], 'nothing had failed, and it is delivered once');
});

test('a lead whose budget ends in the fix round is reported again', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { budgets: { standard: { tokens: 10_000, requests: 0, active_minutes: 0 } } },
    leads: { a: [[started, harness(), change('a'), completed(), { usage: { input: 30_000, cached: 0, output: 0 } }, { sleep: 1500 }], { repeat: [{ sleep: 8000 }, change('b'), completed()] }] },
  });
  await fleet.enqueue({ id: 'a', verify_hint: 'test -f never.txt' });
  await fleet.up();
  const failed = await fleet.event('GATE_FAILED', 'a');
  await fleet.until('a', 'parked');
  const news = await waitFor(() => fleet.events(undefined, 'a').find((event) => event.id > failed.id && isUrgent(event)), { what: () => `urgent news after the failed checks\n${fleet.describe()}` });
  t.diagnostic(`the news: ${news.type} ${JSON.stringify(news.payload)}`);
});

test('`down --all` stops every lead, also when one ends by itself meanwhile', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 3 },
    leads: { a: [[started, harness(), { hold: 'end' }, change('a'), completed()]], b: [[started, harness(), { sh: 'linger b' }]], orch: [[{ deaf: true }, { hold: 'never' }]] },
  });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  await fleet.cli(['orch', 'hello']);
  await fleet.event('HARNESS', 'a');
  await fleet.lingering('b');
  await waitFor(() => turnsOf(fleet, 'orch').length === 1, { timeout: 30_000, what: () => `the orchestrator to work\n${fleet.describe()}` });
  const { pid } = fleet.runner('b');
  const down = fleet.cli(['down', '--all'], { expect: null, timeout: 60_000 });
  await sleep(700); // it waits for the orchestrator, which doesn't listen
  fleet.codex.release('end');
  await down;
  await waitFor(() => !isAlive(pid), { what: () => `the runner of b to end\n${fleet.describe()}` });
  await fleet.ended(/linger b/);
  assert.deepEqual(fleet.sessions(), []);
});

test('a lead that filed COMPLETED is checked, even if its runner dies right after', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), change('a'), completed(), { hold: 'never' }], { repeat: [{ say: 'I have already reported this.' }] }] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('COMPLETED', 'a');
  process.kill(fleet.runner('a').pid, 'SIGKILL');
  await fleet.until('a', 'done', { timeout: 60_000 });
  assert.deepEqual(fleet.commits('a'), ['feat: add a']);
});

test('a lock whose record was lost in a power cut can be taken', needsTmux, async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  const lock = fleet.file('state/fleet.lock');
  const last = Math.max(...fs.readdirSync(lock).filter((name) => /^\d+$/.test(name)).map(Number));
  fs.writeFileSync(path.join(lock, String(last)), '');
  await fleet.enqueue('b');
  assert.deepEqual((await fleet.status()).leads.map(({ id }) => id).sort(), ['a', 'b']);
});

test('the fleet says so each time it has nothing left to do', needsTmux, async (t) => {
  const fail = report('ERROR', { message: 'no way' });
  const fleet = createFleet(t, { leads: { a: [[started, fail], [fail]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('FLEET_DRAINED');
  await fleet.cli(['resume', 'a', 'try again']);
  await fleet.event('ERROR', 'a', { nth: 2 });
  await fleet.event('FLEET_DRAINED', undefined, { nth: 2 });
});
