// NEEDS_INPUT both ways: an answer inside the turn, and an answer that resumes the lead. docs/plan.md §5.5.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsTmux, sleep } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, openBus, report, started } from './support.mjs';

test('an answer within ask_wait_s comes back in the same turn', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { ask_wait_s: 20 },
    leads: { a: [[started, harness(), ask('Tabs or spaces?', { options: ['tabs', 'spaces'], recommendation: 'spaces' }), change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const question = await fleet.event('NEEDS_INPUT', 'a');
  assert.partialDeepStrictEqual(question.payload, { question: 'Tabs or spaces?', options: ['tabs', 'spaces'], recommendation: 'spaces' });
  assert.equal(fleet.row('a').status, 'running', 'codex is still inside the call');
  await fleet.cli(['answer', 'a', 'spaces, always']);
  await fleet.until('a', 'done');

  const [{ reply }] = fleet.codex.toolCalls('a', 'soma_ask');
  assert.partialDeepStrictEqual(reply, { ok: true, question_id: question.payload.question_id, status: 'ANSWERED', answer: 'spaces, always' });
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1, 'no second turn');
  assert.equal(fleet.events('PARKED').length, 0);
});

test('an unanswered question ends the turn, and the answer resumes the same thread', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), ask('Which colour?')], [change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'waiting');
  const [{ reply }] = fleet.codex.toolCalls('a', 'soma_ask');
  assert.partialDeepStrictEqual(reply, { ok: true, status: 'NO_ANSWER_YET', instruction: 'End your turn now. You will be resumed with the answer.' });
  assert.equal(row.question.id, reply.question_id);

  const spent = fleet.usage('a').requests;
  await sleep(500);
  assert.deepEqual(fleet.processes(/ exec /), [], 'nothing runs, so nothing is spent, while it waits');
  assert.equal(fleet.usage('a').requests, spent);

  await fleet.cli(['answer', 'a', 'teal']);
  await fleet.until('a', 'done');
  const [first, second, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual(more, []);
  assert.deepEqual([second.command, second.session], ['resume', first.thread]);
  assert.match(second.prompt, new RegExp(`ANSWER to question ${reply.question_id}: teal`));
  assert.equal(fleet.row('a').question, null);
  assert.equal(fleet.events('NEEDS_INPUT').length, 1);
});

test('an answer that comes late, while the turn is still going, resumes the lead without waiting', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), ask('Which colour?'), { hold: 'answered' }], [change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('NEEDS_INPUT', 'a');
  await sleep(500); // past ask_wait_s: the bus has given up, the turn has not ended
  await fleet.cli(['answer', 'a', 'teal']);
  fleet.codex.release('answered');
  await fleet.until('a', 'done');
  const [{ reply }] = fleet.codex.toolCalls('a', 'soma_ask');
  assert.equal(reply.status, 'NO_ANSWER_YET');
  const [, second] = fleet.codex.invocations({ lead: 'a' });
  assert.match(second.prompt, new RegExp(`ANSWER to question ${reply.question_id}: teal`));
});

test('a lead that waits too long gives up its slot, and gets one back with the answer', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 1, blocked_slot_minutes: 0.01 },
    leads: { a: [[started, harness(), ask('Which colour?')], [change('a'), completed()]], b: [goodTurn('b')] },
  });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  const parked = await fleet.until('a', 'parked');
  assert.equal(parked.reason, 'needs-input');
  const { payload } = await fleet.event('PARKED', 'a');
  assert.deepEqual([payload.reason, payload.question_id], ['needs-input', parked.question.id]);
  await fleet.until('b', 'done');
  assert.equal(fleet.row('a').status, 'parked', 'nobody has answered yet');
  await fleet.ended(/codex-soma\.mjs runner/); // a parked lead has no process

  await fleet.cli(['answer', 'a', 'teal']);
  await fleet.until('a', 'done');
  const [first, second] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual([second.command, second.session], ['resume', first.thread]);
  assert.ok(second.prompt.includes('teal'));
  assert.deepEqual(fleet.events('SPAWNED', 'a').map((event) => event.payload.resume ?? false), [false, true]);
  assert.equal(fleet.events('LEAD_DEAD').length, 0, 'parking is not dying');
});

test('a second question replaces the first, and only the open one can be answered', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: { a: [[started, harness(), ask('First?'), ask('Second?')], [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting');
  const [first, second] = fleet.events('NEEDS_INPUT').map((event) => event.payload.question_id);
  assert.notEqual(first, second);
  assert.equal(fleet.row('a').question.id, second);

  const orch = await openBus(t, fleet, { thread: 'thread-orch' });
  assert.equal((await orch.call('soma_adopt')).ok, true);
  const stale = await orch.call('soma_answer', { lead: 'a', answer: 'to the old one', question_id: first });
  assert.equal(stale.ok, false, 'an answer to a question that is no longer open is refused');
  const right = await orch.call('soma_answer', { lead: 'a', answer: 'to the new one', question_id: second });
  assert.equal(right.ok, true);
  assert.equal(typeof right.message_id, 'string');
  await fleet.until('a', 'done');
  assert.match(fleet.codex.invocations({ lead: 'a' })[1].prompt, new RegExp(`ANSWER to question ${second}: to the new one`));

  const late = await orch.call('soma_answer', { lead: 'a', answer: 'too late' });
  assert.equal(late.ok, false, 'no question is open any more');
  const unknown = await orch.call('soma_answer', { lead: 'nobody', answer: 'hello' });
  assert.equal(unknown.error.code, 'UNKNOWN_LEAD');
});

test('a note answers the open question of a lead that was killed, and it does not go back to waiting', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), ask('Which colour?')], [change('half')], [change('whole'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting');
  await fleet.cli(['kill', 'a', 'a pause']);
  await fleet.until('a', 'killed');
  await fleet.cli(['resume', 'a', 'teal is fine']);
  await fleet.until('a', 'done'); // its second turn ends without a report, and before, it waited for ever after that
  assert.match(fleet.codex.invocations({ lead: 'a' })[1].prompt, /teal is fine/);
  assert.equal(fleet.events('NEEDS_INPUT', 'a').length, 1);
});

test('COMPLETED closes an open question', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), ask('Which colour?'), change('a'), report('MILESTONE', { note: 'picked one' }), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'done');
  assert.equal(row.question, null);
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1);
});
