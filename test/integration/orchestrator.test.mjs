// The headless orchestrator: one thread, one lease, a turn for each batch of urgent news. docs/plan.md §4.1, §5.4, §5.6, §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BUS, PACKAGE_ROOT, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, openBus, report, started } from './support.mjs';

const inbox = { tool: 'soma_inbox' };
const turnsOf = (fleet) => fleet.codex.invocations({ lead: 'orch' });
const lease = (fleet) => JSON.parse(fs.readFileSync(fleet.file('state/orch.lease'), 'utf8'));
/** Waits until the orchestrator has taken `n` turns and is idle again. */
const turns = async (fleet, n) => {
  await waitFor(() => fleet.codex.log('end').filter((entry) => entry.lead === 'orch').length >= n, { timeout: 30_000, what: () => `${n} orchestrator turns, not ${turnsOf(fleet).length}\n${fleet.describe()}` });
  return turnsOf(fleet);
};

/** Waits until it knows of an event: from the prompt of a turn, or because it read its inbox during one. */
const hears = (fleet, type) => waitFor(() => turnsOf(fleet).some((turn) => turn.prompt.includes(type))
  || fleet.codex.toolCalls('orch', 'soma_inbox').some((call) => call.reply.events.some((event) => event.type === type)), { timeout: 30_000, what: () => `the orchestrator to hear of ${type}\n${fleet.describe()}` });

test('it takes in an instruction, answers a lead and hears that the fleet is done', needsTmux, async (t) => {
  const task = { id: 'a', title: 'Paint it', repo: 'app', brief: 'Pick a colour and commit it.', verify_hint: 'true' };
  const fleet = createFleet(t, {
    leads: {
      orch: [[inbox, { tool: 'soma_enqueue', args: { tasks: [task] } }, { say: 'queued a' }], { repeat: [inbox, { tool: 'soma_answer', args: { lead: 'a', answer: 'teal, because it matches' } }] }],
      a: [[started, harness(), ask('Which colour?')], [change('a'), completed()]],
    },
  });
  await fleet.up();
  await fleet.cli(['orch', 'Take in the backlog: paint it']);
  await fleet.until('a', 'done', { timeout: 60_000 });
  await fleet.event('FLEET_DRAINED');
  await hears(fleet, 'FLEET_DRAINED');

  const [first, ...rest] = turnsOf(fleet);
  assert.equal(first.command, 'exec');
  assert.ok(first.prompt.includes('Take in the backlog: paint it'), first.prompt);
  assert.ok(rest.every((turn) => turn.command === 'resume' && turn.session === first.thread), 'one thread for all turns');
  assert.ok(rest.some((turn) => turn.prompt.includes('NEEDS_INPUT')));
  const [enqueued] = fleet.codex.toolCalls('orch', 'soma_enqueue');
  assert.deepEqual(enqueued.reply, { ok: true, added: ['a'], skipped: [] });
  const heard = [...fleet.codex.toolCalls('a', 'soma_ask').map((call) => call.reply.answer), ...fleet.codex.invocations({ lead: 'a' }).map((turn) => turn.prompt)];
  assert.ok(heard.some((text) => text?.includes('teal, because it matches')), 'the lead got the answer');

  // Its inbox shows every event once, whoever else has read them.
  await turns(fleet, turnsOf(fleet).length);
  const seen = fleet.codex.toolCalls('orch', 'soma_inbox').flatMap((call) => call.reply.events.map((event) => event.id));
  assert.equal(new Set(seen).size, seen.length);
  const known = new Set(seen);
  const missed = fleet.events().filter((event) => event.ts < turnsOf(fleet).at(-1).at && !known.has(event.id));
  assert.deepEqual(missed.map((event) => event.type), []);
});

test('it is started as docs/plan.md §4.1 says: read-only, outside a repo, with the orchestrator\'s contract', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { orch: { model: 'gpt-6-luna', effort: 'low', tokens: 3_000_000 } }, leads: { orch: [[inbox], [inbox]] } });
  await fleet.cli(['orch', 'hello']);
  await turns(fleet, 1);
  await fleet.cli(['tell', 'and again']);
  const [start, resume] = await turns(fleet, 2);
  for (const run of [start, resume]) {
    const words = run.argv.slice(0, run.argv.lastIndexOf('--'));
    for (const flag of ['--json', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check']) assert.ok(words.includes(flag), flag);
    for (const feature of ['apps', 'plugins', 'goals', 'image_generation', 'unbounded_connection_retries']) assert.equal(run.config.features[feature], false, feature);
    assert.equal(run.model, 'gpt-6-luna');
    assert.equal(run.cwd, fleet.world.home);
    const { extends: base, filesystem, network } = run.config.permissions[run.config.default_permissions];
    assert.deepEqual([base, network], [':read-only', undefined]);
    assert.deepEqual(Object.values(filesystem).filter((access) => access === 'write'), []);
    assert.equal(filesystem['~/.ssh'], 'deny');
    assert.deepEqual([run.config.approval_policy, run.config.model_reasoning_effort, run.config.agents, run.config.web_search], ['never', 'low', { enabled: false }, 'disabled']);
    assert.equal(run.config.developer_instructions, fs.readFileSync(path.join(PACKAGE_ROOT, 'prompts/orchestrator.md'), 'utf8'));
    const { env, args, required, default_tools_approval_mode: approval } = run.config.mcp_servers.codex_soma;
    assert.deepEqual([args, required, approval], [[BUS], true, 'approve']);
    assert.partialDeepStrictEqual(env, { CODEX_SOMA_HOME: fleet.world.home, CODEX_SOMA_ROLE: 'orch', CODEX_SOMA_ORCH_SESSION: lease(fleet).holder_id });
    assert.equal(env.CODEX_SOMA_LEAD_ID, undefined);
  }
  assert.deepEqual([resume.command, resume.session], ['resume', start.thread]);
  assert.ok(resume.prompt.includes('and again'));
  assert.equal(lease(fleet).kind, 'headless');
});

test('only urgent events wake it, and those that come together cost one turn', needsTmux, async (t) => {
  const quiet = [report('MILESTONE', { note: 'one' }), { tool: 'soma_checkpoint', args: { note: 'two' } }];
  const failing = (id) => [[started, { hold: 'go' }, ...quiet, { hold: 'fail' }, report('ERROR', { message: `no luck with ${id}` })]];
  const fleet = createFleet(t, { config: { max_leads: 3, orch_coalesce_s: 1 }, leads: { orch: [{ repeat: [inbox] }], a: failing('a'), b: failing('b'), c: failing('c') } });
  await fleet.cli(['orch', 'keep watch']);
  await turns(fleet, 1);
  await fleet.enqueue('a', 'b', 'c');
  await fleet.up();
  await Promise.all(['a', 'b', 'c'].map((id) => fleet.event('STARTED', id)));
  fleet.codex.release('go');
  await Promise.all(['a', 'b', 'c'].map((id) => fleet.event('MILESTONE', id, { nth: 2 })));
  await sleep(1500);
  assert.equal(turnsOf(fleet).length, 1, 'SPAWNED, STARTED and MILESTONE wake nobody');

  fleet.codex.release('fail');
  await Promise.all(['a', 'b', 'c'].map((id) => fleet.until(id, 'failed')));
  await hears(fleet, 'FLEET_DRAINED');
  const about = turnsOf(fleet).slice(1).map((turn) => turn.prompt);
  assert.ok(about.length <= 2, `three errors and the end cost ${about.length} turns`);
  await turns(fleet, turnsOf(fleet).length);
  const news = fleet.codex.toolCalls('orch', 'soma_inbox').flatMap((call) => call.reply.events);
  for (const id of ['a', 'b', 'c']) {
    assert.match(about.join('\n'), new RegExp(`\\b${id}\\b.*ERROR`), 'the prompt says who and what');
    assert.ok(news.some((event) => event.lead === id && event.payload.message === `no luck with ${id}`), 'the inbox has the rest');
  }
});

test('a veto reaches the lead with its next bus reply', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: {
      orch: [[inbox], [inbox, { tool: 'soma_send', args: { lead: 'a', message: 'Take H2 instead: there is a gate to iterate on.' } }], { repeat: [inbox] }],
      a: [[started, harness({ harness_id: 'H6', budget_class: 'research' }), { hold: 'vetoed' }, { tool: 'soma_checkpoint', args: { note: 'before my first edit' } },
        harness({ harness_id: 'H2', budget_class: 'iterate', max_iterations: 5, supersedes: true }), change('a'), completed()]],
    },
  });
  await fleet.cli(['orch', 'keep watch']);
  await turns(fleet, 1);
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  await turns(fleet, 2);
  assert.ok(turnsOf(fleet)[1].prompt.includes('HARNESS'));
  fleet.codex.release('vetoed');
  await fleet.until('a', 'done');
  // With the checkpoint, or already with the reply to HARNESS if the orchestrator was quick.
  const heardIt = fleet.codex.toolCalls('a').flatMap((call) => call.reply.messages ?? []).filter((message) => message.text.startsWith('Take H2 instead'));
  assert.ok(heardIt.length >= 1);
  assert.equal(fleet.row('a').harness, 'H2');
});

test('its lease keeps others out until somebody takes it by force, and then it stops', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { orch: [{ repeat: [inbox] }] } });
  await fleet.cli(['orch', 'keep watch']);
  await turns(fleet, 1);
  const { holder_id: holder } = lease(fleet);
  const session = await openBus(t, fleet, { thread: 'thread-of-the-operator' });
  assert.equal((await session.call('soma_adopt')).ok, false);
  assert.equal((await session.call('soma_adopt', { force: true })).stolen_from, holder);
  await fleet.cli(['tell', 'who listens?']);
  await waitFor(() => !fleet.sessions().includes('orch'), { timeout: 30_000, what: () => `the demoted orchestrator to end\n${fleet.describe()}` });
  assert.equal(turnsOf(fleet).length, 1, 'it took no further turn');
  assert.equal(lease(fleet).holder_id, 'thread-of-the-operator');
  await fleet.cli(['orch', 'hello?'], { expect: 3 });
  await fleet.cli(['orch', 'I insist', '--force']);
  await turns(fleet, 2);
  assert.equal(lease(fleet).kind, 'headless');
  assert.equal(fleet.events('DEMOTED').length, 2);
  assert.equal((await session.call('soma_inbox')).error.code, 'NOT_HOLDER');
});

test('it keeps its thread across restarts, unless told to start a new one', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { orch: [{ repeat: [inbox] }] } });
  for (const [n, args] of [[1, ['one']], [2, ['two']], [3, ['three', '--new']]]) {
    await fleet.cli(['orch', ...args]);
    await turns(fleet, n);
    await fleet.cli(['orch', '--stop']);
  }
  const [one, two, three] = turnsOf(fleet);
  assert.deepEqual([two.command, two.session], ['resume', one.thread]);
  assert.equal(three.command, 'exec');
  assert.notEqual(three.thread, one.thread);
});

test('`orch --stop` ends it and frees the lease; so does its death', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { orch: [{ repeat: [inbox] }] } });
  await fleet.cli(['orch', 'keep watch']);
  await turns(fleet, 1);
  await fleet.cli(['orch', '--stop']);
  assert.ok(!fs.existsSync(fleet.file('state/orch.lease')));
  await fleet.ended(/orch-runner/);

  await fleet.cli(['orch', 'once more']);
  await turns(fleet, 2);
  const [runner] = await waitFor(() => { const found = fleet.processes(/orch-runner/); return found.length > 0 && found; }, { what: 'the orch-runner' });
  process.kill(runner.pid, 'SIGKILL');
  await fleet.ended(/orch-runner/);
  const session = await openBus(t, fleet, { thread: 'thread-of-the-operator' });
  assert.equal((await session.call('soma_adopt')).ok, true, 'the holder is dead, so nobody has to wait or use force');
});

test('at 100 % of orch.tokens it takes no more turns, and the operator hears it', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { orch: { model: 'gpt-6-luna', effort: 'low', tokens: 10_000 } },
    leads: { orch: [[inbox, { usage: { input: 12_000, cached: 0, output: 0 } }], { repeat: [inbox] }] },
  });
  await fleet.cli(['orch', 'keep watch']);
  const trip = await waitFor(() => fleet.events('BUDGET').find((event) => event.payload.pct === 100), { timeout: 30_000, what: () => `BUDGET 100\n${fleet.describe()}` });
  assert.equal(trip.lead, null);
  await fleet.up(); // the watchdog shows the notifications
  await fleet.toast(/orchestrator/i);
  await fleet.cli(['tell', 'one more thing'], { expect: null });
  await sleep(1500);
  assert.equal(turnsOf(fleet).length, 1);
});

for (const [what, script, steps] of [
  ['there is no number at all', { rollout: false }, Array.from({ length: 4 }, () => ({ sh: 'true' }))],
  ['the numbers stop moving', {}, [{ sh: 'true' }, { mute: true }, ...Array.from({ length: 6 }, () => ({ sh: 'true' }))]],
]) {
  test(`it is stopped when nobody can see what it spends, because ${what}`, needsTmux, async (t) => {
    const fleet = createFleet(t, { config: { blind_after_s: 1 }, script, leads: { orch: [[inbox, ...steps, { sh: 'linger here' }], { repeat: [inbox] }] } });
    await fleet.up();
    await fleet.cli(['orch', 'keep watch']);
    assert.partialDeepStrictEqual(await fleet.event('METER_BLIND'), { lead: null, payload: { stopped: true } });
    await fleet.ended(/ exec .*--json|linger/);
    await fleet.toast(/orchestrator.*spending can't be measured/is);
    await fleet.cli(['tell', 'one more thing'], { expect: null });
    await sleep(2000);
    assert.equal(turnsOf(fleet).length, 1, 'it does not go on by itself');
    await fleet.cli(['orch', '--stop']);
    await fleet.cli(['orch', 'go on']);
    await waitFor(() => turnsOf(fleet).length === 2, { timeout: 30_000, what: () => `a turn after somebody has started it again\n${fleet.describe()}` });
  });
}

test('leads go on while the orchestrator is away, and it hears everything when it is back', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { orch: [{ repeat: [inbox] }], a: [goodTurn('a')] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  await fleet.event('FLEET_DRAINED');
  await fleet.cli(['orch', 'what did I miss?']);
  await turns(fleet, 1);
  const [{ reply }] = fleet.codex.toolCalls('orch', 'soma_inbox');
  const types = reply.events.map((event) => event.type);
  for (const type of ['SPAWNED', 'HARNESS', 'COMPLETED', 'WRITEBACK_OK', 'FLEET_DRAINED']) assert.ok(types.includes(type), type);
});
