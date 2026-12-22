// Who may run, and when: slots, order, stagger and pause. docs/plan.md §4.2 and §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, report, started } from './support.mjs';

const heldTurn = (name) => [started, harness(), { hold: name }, change(name), completed()];

test('two leads work at the same time, and the third waits for a slot', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { max_leads: 2 }, leads: { a: [heldTurn('a')], b: [heldTurn('b')], c: [goodTurn('c')] } });
  await fleet.enqueue('a', 'b', 'c');
  await fleet.up();
  await Promise.all([fleet.event('HARNESS', 'a'), fleet.event('HARNESS', 'b')]);
  assert.deepEqual(fleet.sessions(), ['lead-a', 'lead-b', 'watchdog']);
  assert.equal(fleet.processes(/ exec /).length, 2, 'both leads have a codex running right now');
  await sleep(1000); // ten ticks
  assert.equal(fleet.row('c').status, 'queued');

  fleet.codex.release('a');
  await fleet.until('a', 'done');
  await fleet.until('c', 'done');
  assert.equal(fleet.row('b').status, 'running', 'c took the slot of a, not that of b');
  fleet.codex.release('b');
  await fleet.until('b', 'done');

  assert.deepEqual(fleet.events('SPAWNED').map((event) => event.lead), ['a', 'b', 'c']);
  for (const id of ['a', 'b', 'c']) assert.deepEqual(fleet.commits(id), [`feat: add ${id}`]);
  assert.equal((await fleet.event('FLEET_DRAINED')).payload.counts.done, 3);
});

test('six leads that start together in one repo do not get in each other\'s way', needsTmux, async (t) => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const talk = Array.from({ length: 5 }, (_, i) => ({ tool: 'soma_checkpoint', args: { note: `step ${i}` } }));
  const fleet = createFleet(t, {
    config: { max_leads: 6, tick_ms: 1, meter_interval_s: 0.05 },
    leads: Object.fromEntries(ids.map((id) => [id, [[started, harness(), ...talk, change(id), completed()]]])),
  });
  await fleet.enqueue(...ids);
  await fleet.up();
  await Promise.all(ids.map((id) => fleet.until(id, 'done', { timeout: 90_000 })));
  for (const id of ids) {
    assert.deepEqual(fleet.commits(id), [`feat: add ${id}`]);
    assert.deepEqual(fleet.events(null, id).map((event) => event.type), [
      'SPAWNED', 'STARTED', 'HARNESS', ...talk.map(() => 'MILESTONE'), 'COMPLETED', 'VERIFY', 'WRITEBACK_OK',
    ]);
  }
  await fleet.event('FLEET_DRAINED');
  const all = fleet.events().map((event) => event.id);
  assert.equal(new Set(all).size, all.length, 'every event has an id of its own');
});

test('a resumed lead goes before tasks that were never started', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 1, blocked_slot_minutes: 0.005 },
    leads: { a: [[started, harness(), ask('Which colour?')], [change('a'), completed()]], b: [heldTurn('b')], c: [goodTurn('c')] },
  });
  await fleet.enqueue('a', 'b', 'c');
  await fleet.up();
  await fleet.event('HARNESS', 'b');
  assert.equal(fleet.row('a').status, 'parked');
  await fleet.cli(['answer', 'a', 'teal']);
  await waitFor(() => fleet.row('a').status === 'queued', { what: 'the watchdog to queue a again' });
  assert.equal(fleet.row('a').resume, true);
  fleet.codex.release('b');
  await Promise.all(['a', 'b', 'c'].map((id) => fleet.until(id, 'done')));
  assert.deepEqual(fleet.events('SPAWNED').map((event) => event.lead), ['a', 'b', 'a', 'c']);
});

/** What `status` says about a task. */
const statusOf = async (fleet, id) => (await fleet.cli(['status'])).stdout.split('\n').find((line) => line.startsWith(`${id} `));
/** The commits of a task since the start of the repository, newest first. */
const history = (fleet, id) => fleet.repo.git('log', '--format=%G? %H %s', `${fleet.repo.head}..soma/${id}`).split('\n');

test('a task on the branch of another one waits until that one is done, and starts from its last commit', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    repo: { sign: true }, config: { max_leads: 2 },
    leads: { first: [[started, harness(), change('half'), { hold: 'end' }, change('whole'), completed()]], second: [goodTurn('second')] },
  });
  await fleet.enqueue('first', { id: 'second', base_branch: 'soma/first' });
  await fleet.up();
  await waitFor(() => fleet.commits('first').length === 1, { timeout: 30_000, what: () => `half of the first task\n${fleet.describe()}` });
  await sleep(1500);
  assert.equal(fleet.row('second').status, 'queued', 'although there is a free slot, and the branch is there already');
  assert.match(await statusOf(fleet, 'second'), /waits for first/);
  fleet.codex.release('end');
  await fleet.until('second', 'done');
  assert.deepEqual(history(fleet, 'second').slice(1), history(fleet, 'first'), 'the signed commits of the first task, not earlier copies of them');
  assert.deepEqual(history(fleet, 'second').map((line) => line.replace(/ [0-9a-f]{40}/, '')), ['G feat: add second', 'G feat: add whole', 'G feat: add half']);
});

for (const [end, last] of [['failed', report('ERROR', { message: 'no access to the test server' })], ['killed', { hold: 'never' }]]) {
  test(`a task on the branch of one that is ${end} meanwhile needs a person, and starts when that one is done after all`, needsTmux, async (t) => {
    const fleet = createFleet(t, {
      config: { max_leads: 2 },
      leads: { first: [[started, harness(), change('half'), last], [change('whole'), completed()]], second: [goodTurn('second')] },
    });
    await fleet.enqueue('first', { id: 'second', base_branch: 'soma/first' });
    await fleet.up();
    await waitFor(() => fleet.commits('first').length === 1, { timeout: 30_000, what: () => `half of the first task\n${fleet.describe()}` });
    if (end === 'killed') await fleet.cli(['kill', 'first', 'the wrong way']);
    await fleet.until('first', end);
    await sleep(1500);
    assert.equal(fleet.codex.invocations({ lead: 'second' }).length, 0, 'it would build on half a change');
    const why = new RegExp(`first.*${end}`);
    assert.match(await statusOf(fleet, 'second'), why);
    const needsYou = (await fleet.cli(['digest'])).stdout.match(/^## Needs you\n([^]*?)(?=^## |$(?![^]))/m)?.[1] ?? '';
    assert.match(needsYou.slice(needsYou.indexOf('second')), why, 'and the digest names it where somebody has to act');
    await fleet.cli(['resume', 'first', 'try again']);
    await fleet.until('second', 'done');
    assert.deepEqual(fleet.commits('second'), ['feat: add half', 'feat: add whole', 'feat: add second']);
  });
}

test('a task that is queued on the branch of one that has failed already starts at once, as the RUNBOOK recommends', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 2 },
    leads: { first: [[started, harness(), change('half'), report('ERROR', { message: 'I am stuck' })]], stuck: [goodTurn('stuck')], rest: [goodTurn('rest')] },
  });
  await fleet.enqueue('first', { id: 'stuck', base_branch: 'soma/first' });
  await fleet.up();
  await fleet.until('first', 'failed');
  // The way forward for the one that waits: end it, and queue it again. Whoever does that knows what it builds on.
  await fleet.cli(['kill', 'stuck']);
  await fleet.enqueue({ id: 'rest', base_branch: 'soma/first' });
  await fleet.until('rest', 'done');
  assert.deepEqual(fleet.commits('rest'), ['feat: add half', 'feat: add rest']);
  assert.equal(fleet.codex.invocations({ lead: 'stuck' }).length, 0);
});

test('leads start at least admission_stagger_s apart', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { max_leads: 3, admission_stagger_s: 1 }, leads: { a: [goodTurn('a')], b: [goodTurn('b')], c: [goodTurn('c')] } });
  await fleet.enqueue('a', 'b', 'c');
  await fleet.up();
  await fleet.event('SPAWNED', 'c');
  const [a, b, c] = fleet.events('SPAWNED').map((event) => event.ts);
  assert.ok(b - a >= 1000 && c - b >= 1000, `started ${b - a} and ${c - b} ms apart`);
  await Promise.all(['a', 'b', 'c'].map((id) => fleet.until(id, 'done')));
});

test('a paused queue starts nothing new and leaves running leads alone', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [heldTurn('a')], b: [goodTurn('b')] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  await fleet.cli(['queue', 'pause']);
  assert.equal((await fleet.status()).paused, true);
  await fleet.enqueue('b');
  fleet.codex.release('a');
  await fleet.until('a', 'done');
  await sleep(500);
  assert.equal(fleet.row('b').status, 'queued');
  await fleet.cli(['queue', 'resume']);
  await fleet.until('b', 'done');
  assert.equal((await fleet.status()).paused, false);
});
