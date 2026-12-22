// The orchestrator's lease, over the wire: adopt, refuse, steal, release, and never a lead. docs/plan.md §5.1, §5.6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from '../helpers.mjs';
import { createFleet, openBus } from './support.mjs';

const ORCHESTRATOR_TOOLS = [
  'soma_adopt', 'soma_release', 'soma_status', 'soma_inbox', 'soma_enqueue', 'soma_answer', 'soma_send', 'soma_kill',
  'soma_resume', 'soma_budget', 'soma_queue', 'soma_transcript', 'soma_digest',
];
const LEAD_TOOLS = ['soma_task', 'soma_report', 'soma_checkpoint', 'soma_ask'];
/** A valid call of every tool that only the holder may make. */
const HOLDER_ONLY = {
  soma_release: {}, soma_inbox: {}, soma_enqueue: { tasks: [{ id: 'z', title: 't', repo: 'app', brief: 'b' }] },
  soma_answer: { lead: 'a', answer: 'x' }, soma_send: { lead: 'a', message: 'x' }, soma_kill: { lead: 'a', reason: 'x' },
  soma_resume: { lead: 'a' }, soma_budget: { lead: 'a', tokens: 9_000_000 }, soma_queue: { action: 'pause' }, soma_transcript: { lead: 'a' }, soma_digest: {},
};
const lease = (fleet) => JSON.parse(fs.readFileSync(fleet.file('state/orch.lease'), 'utf8'));

test('an orchestrator sees every orchestrator tool, a lead only its four', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  assert.deepEqual((await openBus(t, fleet)).tools.sort(), [...ORCHESTRATOR_TOOLS].sort());
  assert.deepEqual((await openBus(t, fleet, { env: { CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'a' } })).tools.sort(), [...LEAD_TOOLS].sort());
});

test('without the lease only soma_adopt and soma_status work, and a refused call changes nothing', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  const before = fs.readFileSync(fleet.file('state/fleet.json'), 'utf8');
  const events = fleet.events().length;
  const visitor = await openBus(t, fleet, { thread: 'thread-visitor' });
  assert.deepEqual(Object.keys(HOLDER_ONLY).concat('soma_adopt', 'soma_status').sort(), [...ORCHESTRATOR_TOOLS].sort());
  for (const [tool, args] of Object.entries(HOLDER_ONLY)) {
    const reply = await visitor.call(tool, args);
    assert.deepEqual([tool, reply.ok, reply.error?.code], [tool, false, 'NOT_HOLDER']);
  }
  assert.equal((await visitor.call('soma_status')).ok, true);
  assert.equal(fs.readFileSync(fleet.file('state/fleet.json'), 'utf8'), before);
  assert.equal(fleet.events().length, events);
  assert.equal((await fleet.status()).paused, false);
});

test('adopt, refuse a second session, steal on request, release', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  const [first, second] = [await openBus(t, fleet, { thread: 'thread-1' }), await openBus(t, fleet, { thread: 'thread-2' })];

  const adopted = await first.call('soma_adopt');
  assert.equal(adopted.ok, true);
  assert.equal(adopted.wake, 'pull', 'no pane matched, so nothing will be typed anywhere');
  assert.equal(adopted.contract, fs.readFileSync(path.join(PACKAGE_ROOT, 'prompts/orchestrator.md'), 'utf8'));
  assert.equal(adopted.stolen_from ?? null, null);
  assert.equal(lease(fleet).holder_id, 'thread-1');
  assert.equal((await first.call('soma_queue', { action: 'status' })).paused, false);

  const refused = await second.call('soma_adopt');
  assert.equal(refused.ok, false);
  assert.match(JSON.stringify(refused.error), /thread-1/, 'the refusal says who holds it');
  assert.equal(lease(fleet).holder_id, 'thread-1');
  assert.equal(fleet.events('DEMOTED').length, 0);

  const stolen = await second.call('soma_adopt', { force: true });
  assert.partialDeepStrictEqual(stolen, { ok: true, stolen_from: 'thread-1', lease_seq: adopted.lease_seq + 1 });
  const [{ payload }] = fleet.events('DEMOTED');
  assert.deepEqual(payload, { from: 'thread-1', to: 'thread-2', seq: stolen.lease_seq });
  assert.equal((await first.call('soma_queue', { action: 'pause' })).error.code, 'NOT_HOLDER', 'the old holder finds out with its next call');
  assert.equal((await fleet.status()).paused, false);
  assert.equal((await first.call('soma_release')).ok, false, 'and can\'t release what it no longer has');

  assert.equal((await second.call('soma_release')).ok, true);
  assert.ok(!fs.existsSync(fleet.file('state/orch.lease')));
  assert.equal((await first.call('soma_adopt')).ok, true, 'a released lease is free');
});

test('the holder is the thread, not the bus process', async (t) => {
  const fleet = createFleet(t);
  const one = await openBus(t, fleet, { thread: 'thread-1' });
  await one.call('soma_adopt');
  assert.deepEqual(await one.close().then(({ code }) => code), 0, 'a bus ends when its stdin does');
  const again = await openBus(t, fleet, { thread: 'thread-1' });
  assert.equal((await again.call('soma_queue', { action: 'pause' })).ok, true, 'the same thread, on a new bus after a restart');
  // Two sessions can share one bus on Codex's shared daemon; only the thread id in the call tells them apart.
  const other = await openBus(t, fleet, { thread: 'thread-2' });
  assert.equal((await other.call('soma_queue', { action: 'resume' })).error.code, 'NOT_HOLDER');
});

test('a host that sends no thread id is one session per bus process', async (t) => {
  const fleet = createFleet(t);
  const [one, two] = [await openBus(t, fleet), await openBus(t, fleet)];
  assert.equal((await one.call('soma_adopt')).ok, true);
  assert.equal((await one.call('soma_inbox')).ok, true);
  assert.equal((await two.call('soma_inbox')).error.code, 'NOT_HOLDER');
});

test('a lease without a sign of life for lease_stale_s is free to take', async (t) => {
  const fleet = createFleet(t, { config: { lease_stale_s: 1 } });
  const [first, second] = [await openBus(t, fleet, { thread: 'thread-1' }), await openBus(t, fleet, { thread: 'thread-2' })];
  const { lease_seq: seq } = await first.call('soma_adopt');
  assert.equal((await second.call('soma_adopt')).ok, false);
  await new Promise((resolve) => { setTimeout(resolve, 1300); });
  const taken = await second.call('soma_adopt');
  assert.partialDeepStrictEqual(taken, { ok: true, stolen_from: 'thread-1', lease_seq: seq + 1 });
  assert.equal(fleet.events('DEMOTED').length, 1);
});

test('the holder\'s own calls keep the lease alive', async (t) => {
  const fleet = createFleet(t, { config: { lease_stale_s: 1 } });
  const [first, second] = [await openBus(t, fleet, { thread: 'thread-1' }), await openBus(t, fleet, { thread: 'thread-2' })];
  await first.call('soma_adopt');
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    assert.equal((await first.call('soma_inbox')).ok, true);
  }
  assert.equal((await second.call('soma_adopt')).ok, false);
});

test('a lead can never adopt, whatever role it claims', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a');
  for (const env of [
    { CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'a' },
    { CODEX_SOMA_ROLE: 'orch', CODEX_SOMA_LEAD_ID: 'a' },
    { CODEX_SOMA_LEAD_ID: 'a' },
    { CODEX_SOMA_ROLE: 'orch', CODEX_SOMA_LEAD_ID: 'a', CODEX_SOMA_ORCH_SESSION: 'pretend' },
  ]) {
    const bus = await openBus(t, fleet, { env, thread: 'thread-of-a-lead' });
    for (const args of [{}, { force: true }]) {
      const reply = await bus.request('tools/call', { name: 'soma_adopt', arguments: args });
      const said = reply.error ? `error ${reply.error.code}` : JSON.parse(reply.result.content[0].text).error?.code;
      assert.ok(['LEAD_FORBIDDEN', 'error -32602', 'error -32601'].includes(said), `${JSON.stringify(env)} got ${JSON.stringify(reply)}`);
    }
    assert.ok(!fs.existsSync(fleet.file('state/orch.lease')));
  }
});

test('a lead bus takes neither a path nor another lead\'s id', async (t) => {
  const fleet = createFleet(t);
  await fleet.enqueue('a', 'b');
  const bus = await openBus(t, fleet, { env: { CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'a' } });
  for (const definition of bus.definitions) {
    const names = Object.keys(definition.inputSchema.properties ?? {});
    assert.deepEqual(names.filter((name) => /lead|id$|path|file|dir/i.test(name)), [], definition.name);
  }
  const odd = await bus.call('soma_checkpoint', { note: 'as somebody else', lead: 'b' });
  assert.equal(odd.error?.code, 'BAD_ARGUMENT', 'an argument that no tool has is refused, not ignored');
  await bus.call('soma_checkpoint', { note: 'mine' });
  assert.deepEqual(fleet.events('MILESTONE').map((event) => [event.lead, event.payload.note]), [['a', 'mine']]);
  const stranger = await openBus(t, fleet, { env: { CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: '../../escape' } }).catch((error) => error);
  assert.ok(stranger instanceof Error, 'an id that is no id starts no bus');
});
