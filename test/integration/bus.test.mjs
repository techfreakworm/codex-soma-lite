// The bus over the wire, as Codex speaks to it: what a lead may report, and everything an orchestrator can do.
// docs/plan.md §5.1 to §5.4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsTmux, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, harness, openBus, started } from './support.mjs';

const leadBus = (t, fleet, id = 'a') => openBus(t, fleet, { env: { CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: id } });

test('a HARNESS report that breaks a rule is refused, and the reply names the field', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  const lead = await leadBus(t, fleet);
  const choose = (payload) => lead.call('soma_report', { type: 'HARNESS', payload });
  for (const [payload, field] of [
    [{ harness_id: 'H9', budget_class: 'standard' }, 'harness_id'],
    [{ harness_id: 'H5', budget_class: 'babysit' }, 'harness_id'],
    [{ harness_id: 'H2', budget_class: 'standard' }, 'budget_class'],
    [{ harness_id: 'H2', budget_class: 'iterate', max_iterations: 11 }, 'max_iterations'],
    [{ harness_id: 'H4', budget_class: 'review', max_iterations: 4 }, 'max_iterations'],
  ]) {
    const reply = await choose(payload);
    assert.deepEqual([reply.ok, reply.error?.code], [false, 'BAD_ARGUMENT'], JSON.stringify(payload));
    assert.ok(reply.error.message.includes(field), `${field}: ${reply.error.message}`);
  }
  assert.equal(fleet.events('HARNESS').length, 0, 'a refused report leaves no event');

  assert.equal((await choose({ harness_id: 'H2', budget_class: 'iterate', max_iterations: 10 })).ok, true);
  const second = await choose({ harness_id: 'H1', budget_class: 'standard' });
  assert.equal(second.ok, false);
  assert.match(second.error.message, /supersedes/);
  assert.equal((await choose({ harness_id: 'H1', budget_class: 'standard', supersedes: true })).ok, true);
  assert.equal(fleet.events('HARNESS').length, 2);
});

test('reports are checked and clamped, and nothing a client sends brings the bus down', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  const lead = await leadBus(t, fleet);
  const say = (type, payload) => lead.call('soma_report', { type, payload });
  for (const [type, payload] of [['MILESTONE', {}], ['COMPLETED', {}], ['ERROR', { tried: 'x' }], ['GAVE_UP', { attempts: 1 }], ['nonsense', {}]]) {
    assert.equal((await say(type, payload)).error?.code, 'BAD_ARGUMENT', type);
  }
  assert.equal(fleet.events().length, 0);

  const long = await say('MILESTONE', { note: 'x'.repeat(10_000) });
  assert.deepEqual([long.ok, long.clamped], [true, true]);
  assert.equal(fleet.events('MILESTONE')[0].payload.note.length <= 2001, true);
  assert.equal((await say('MILESTONE', { note: 'short' })).clamped, false);

  assert.equal((await lead.request('no/such/method', {})).error.code, -32601);
  lead.child.stdin.write('this is not JSON\n[]\n{"jsonrpc":"2.0"}\n42\n\n');
  assert.equal((await lead.call('soma_checkpoint', { note: 'still here' })).ok, true);
  lead.child.kill('SIGTERM');
  assert.equal((await lead.ended).code, 0);
});

test('an orchestrator can run the whole fleet through its tools', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { budgets: { standard: { tokens: 3_000, requests: 0, active_minutes: 0 } } },
    leads: { a: [[started, harness(), ask('Which colour?')], [change('a'), { usage: { input: 4_000, cached: 0, output: 0 } }, { sh: 'linger here' }], [change('b'), { sh: 'linger again' }], [completed()]] },
  });
  await fleet.up();
  const orch = await openBus(t, fleet, { thread: 'thread-orch' });
  const ok = async (tool, args) => {
    const reply = await orch.call(tool, args);
    assert.equal(reply.ok, true, `${tool}: ${JSON.stringify(reply.error)}`);
    return reply;
  };
  await ok('soma_adopt');

  const task = { id: 'a', title: 'Paint it', repo: 'app', brief: 'Pick a colour.', verify_hint: 'true' };
  const { added, skipped } = await ok('soma_enqueue', { tasks: [task, { ...task, id: 'b', repo: 'nope' }, { ...task, id: 'Not An Id' }] });
  assert.deepEqual(added, ['a']);
  assert.deepEqual(skipped, [{ id: 'b', reason: 'unknown-repo' }, { id: 'Not An Id', reason: 'invalid-id' }]);

  await fleet.until('a', 'waiting');
  const peek = await ok('soma_inbox', { mark_read: false });
  const first = await ok('soma_inbox', { limit: 2 });
  assert.equal(first.events.length, 2);
  assert.equal(first.remaining, peek.events.length - 2);
  const rest = await ok('soma_inbox');
  assert.deepEqual([...first.events, ...rest.events].map((event) => event.id), peek.events.map((event) => event.id), 'peeking marked nothing as read, and nothing is lost');
  assert.deepEqual((await ok('soma_inbox')).events, []);

  const status = await ok('soma_status');
  assert.deepEqual([status.leads.length, status.leads[0].status, status.counts.waiting, status.paused, status.watchdog_alive], [1, 'waiting', 1, false, true]);
  assert.equal(status.lease.holder_id, 'thread-orch');
  assert.equal((await ok('soma_status', { lead: 'a' })).leads[0].id, 'a');

  await ok('soma_answer', { lead: 'a', answer: 'teal' });
  assert.equal((await fleet.until('a', 'parked')).reason, 'budget');
  await ok('soma_budget', { lead: 'a', tokens: 1_000_000 });
  await fleet.lingering('again');
  assert.match((await ok('soma_transcript', { lead: 'a', lines: 400 })).text, /Which colour|soma_ask/);
  await ok('soma_send', { lead: 'a', message: 'nice work' });

  await ok('soma_kill', { lead: 'a', reason: 'enough for today' });
  await fleet.until('a', 'killed');
  await fleet.ended(/linger| exec /);
  assert.match((await ok('soma_digest')).markdown, /killed/i);
  await ok('soma_resume', { lead: 'a', note: 'finish it' });
  await fleet.until('a', 'done');
  const [, , , last] = await waitFor(() => { const all = fleet.codex.invocations({ lead: 'a' }); return all.length === 4 && all; }, { what: 'four turns' });
  assert.ok(last.prompt.includes('finish it') && last.prompt.includes('nice work'), last.prompt);
  assert.deepEqual(fleet.commits('a'), ['feat: add a', 'feat: add b']);
  await ok('soma_queue', { action: 'pause' });
  assert.equal((await ok('soma_queue', { action: 'status' })).paused, true);
  await ok('soma_release');
});
