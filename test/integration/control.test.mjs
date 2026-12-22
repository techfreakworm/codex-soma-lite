// What people do to a running lead: messages, kill, resume; and what the runner does with a lead that says nothing.
// docs/plan.md §4.2, §4.4, §5.5.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isAlive, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, report, started } from './support.mjs';

test('kill ends the lead and everything it runs, and resume continues the same thread', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 1 },
    leads: { a: [[started, harness(), change('a'), { sh: 'linger here' }], [change('b'), completed()]], b: [goodTurn('b')] },
  });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  await fleet.lingering('here');
  const pids = fleet.processes(/linger here| exec |codex-soma-bus/).map(({ pid }) => pid);
  assert.ok(pids.length >= 3, 'codex, its bus and its command are running');

  await fleet.cli(['kill', 'a', 'wrong task']);
  assert.deepEqual([fleet.row('a').status, fleet.row('a').reason], ['killed', 'wrong task'], '`kill` returns when the lead has stopped');
  assert.deepEqual(pids.filter(isAlive), [], 'and with it everything it ran');
  await fleet.ended(/codex-soma\.mjs runner/);
  assert.partialDeepStrictEqual(fleet.events('KILLED', 'a')[0].payload, { reason: 'wrong task' });
  await fleet.until('b', 'done'); // the slot is free again
  assert.equal(fleet.events('LEAD_DEAD').length, 0, 'a killed lead is not revived');

  await fleet.cli(['resume', 'a', 'it was right after all']);
  await fleet.until('a', 'done');
  const [first, second, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual([second.command, second.session, more.length], ['resume', first.thread, 0]);
  assert.deepEqual(fleet.commits('a'), ['feat: add a', 'feat: add b']);
  assert.equal(fleet.events('RESUMED', 'a').length, 1);
});

/** A lead whose runner and codex have died while `linger command` ran. Nobody has written that down, and nobody watches. */
async function abandoned(t) {
  const fleet = createFleet(t, { config: { meter_interval_s: 60, launch_grace_s: 1 }, leads: { a: [[started, harness(), { sh: 'linger command' }]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.lingering('command');
  const { pid, codex } = await waitFor(() => fleet.runner('a').codex && fleet.runner('a'), { what: 'the runner to name its codex' });
  await fleet.cli(['down']);
  for (const each of [pid, codex.pid]) process.kill(each, 'SIGKILL');
  await sleep(1500);
  return fleet;
}

test('kill calls a lead stopped only when nothing of it runs any more', needsTmux, async (t) => {
  const fleet = await abandoned(t);
  const { stdout } = await fleet.cli(['kill', 'a', 'enough']);
  if (/\bis stopped\b/.test(stdout)) await waitFor(() => fleet.processes(/linger command/).length === 0, { timeout: 3000, what: `its command to end; kill said "${stdout.trim()}"` });
  await fleet.up();
  await fleet.ended(/linger command/);
  await fleet.until('a', 'killed');
});

const lsofTells = { skip: needsTmux.skip || (process.platform !== 'darwin' && 'only macOS needs lsof to know where a program works') };
test('when nobody could look for what a lead has left running, nobody calls it stopped', lsofTells, async (t) => {
  const fleet = await abandoned(t);
  const env = { ...fleet.world.env, NODE_OPTIONS: `--import=${new URL('../fixtures/broken-lsof.mjs', import.meta.url).href}` };
  for (const args of [['down', '--all'], ['kill', 'a']]) {
    const { stdout, stderr } = await fleet.cli(args, { env, expect: 3 });
    assert.match(stderr, /could not look whether anything of a is still running: lsof failed/, args.join(' '));
    assert.doesNotMatch(stdout, /\ba is stopped|stopped a\b/, args.join(' '));
    assert.equal(fleet.processes(/linger command/).length, 1, args.join(' '));
  }
  await fleet.cli(['kill', 'a']); // now it can look
  await fleet.ended(/linger command/);
});

test('a queued, a waiting and a parked lead can be killed as well', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 1, blocked_slot_minutes: 0.01 },
    leads: { parked: [[started, harness(), ask('Which colour?')]], waiting: [[started, harness(), ask('Which one?')]] },
  });
  await fleet.enqueue('parked');
  await fleet.up();
  await fleet.until('parked', 'parked');
  fleet.configure({ max_leads: 1, blocked_slot_minutes: 30 });
  await fleet.enqueue('waiting', 'queued');
  await fleet.until('waiting', 'waiting');
  for (const id of ['queued', 'waiting', 'parked']) {
    await fleet.cli(['kill', id, 'not needed']);
    assert.equal(fleet.row(id).status, 'killed', id);
  }
  await fleet.ended(/codex-soma\.mjs runner/);
  assert.equal(fleet.codex.invocations({ lead: 'queued' }).length, 0);
});

test('a message reaches a working lead with its next bus reply, once', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: { a: [[started, harness(), { hold: 'sent' }, report('MILESTONE', { note: 'one' }), report('MILESTONE', { note: 'two' }), { tool: 'soma_task' }, change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.called('a', 2); // the bus writes the event first and collects messages for the reply after that
  await fleet.cli(['send', 'a', 'use the blue one']);
  await fleet.cli(['send', 'a', 'and be quick']);
  fleet.codex.release('sent');
  await fleet.until('a', 'done');
  const heard = fleet.codex.toolCalls('a').map((call) => (call.reply.messages ?? []).map(({ kind, text }) => `${kind}: ${text}`));
  assert.deepEqual(heard, [[], [], ['message: use the blue one', 'message: and be quick'], [], [], []]);
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1);
});

test('a message to a lead that made no more bus calls resumes it', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), { hold: 'sent' }, { say: 'I will continue next' }], [change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.called('a', 2); // the bus writes the event first and collects messages for the reply after that
  await fleet.cli(['send', 'a', 'use the blue one']);
  fleet.codex.release('sent');
  await fleet.until('a', 'done');
  const [, second] = fleet.codex.invocations({ lead: 'a' });
  assert.ok(second.prompt.includes('use the blue one'), second.prompt);
});

test('a lead that ends its turns without a report is nudged, then parked as stalled', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { nudge_max: 2 },
    leads: { a: [[started, harness(), change('a')], [{ say: 'next I will…' }], [{ say: 'any moment now' }], [completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'parked');
  assert.equal(row.reason, 'stalled');
  assert.partialDeepStrictEqual((await fleet.event('STALLED', 'a')).payload, { kind: 'no-report', nudges: 2 });
  const runs = fleet.codex.invocations({ lead: 'a' });
  assert.equal(runs.length, 3, 'the first turn and two nudges');
  for (const nudge of runs.slice(1)) assert.match(nudge.prompt, /COMPLETED/, 'the nudge says how a turn may end');

  await fleet.cli(['send', 'a', 'please finish']);
  await fleet.until('a', 'done');
  const [, , , last] = fleet.codex.invocations({ lead: 'a' });
  assert.ok(last.prompt.includes('please finish'));
  assert.equal(last.session, runs[0].thread);
});

test('a lead whose bus died is nudged, and the next turn has a new one', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: { a: [[started, harness(), { breakBus: true }, change('a'), completed(), { say: 'I could not report' }], [completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  const [, , lost, filed] = fleet.codex.toolCalls('a', 'soma_report');
  assert.match(lost.error, /Transport closed/);
  assert.equal(filed.reply.ok, true);
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 2);
  assert.equal(fleet.events('COMPLETED', 'a').length, 1);
});

test('a progress report starts the count of nudges again', needsTmux, async (t) => {
  const progress = [report('MILESTONE', { note: 'a step further' })];
  const fleet = createFleet(t, { config: { nudge_max: 1 }, leads: { a: [[started, harness()], progress, progress, progress, [{ say: 'hm' }], [completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  // One nudge is allowed. Turns 1 to 4 each made progress and then ended without a report; turn 5 made none.
  await fleet.until('a', 'parked');
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 5);
});

test('a turn that stays silent for stall_minutes raises STALLED once and goes on', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { stall_minutes: 0.02 }, leads: { a: [[started, harness(), { hold: 'long-build' }, change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  const stalled = await fleet.event('STALLED', 'a');
  assert.equal(stalled.payload.kind, 'quiet');
  await sleep(2000);
  assert.equal(fleet.events('STALLED').length, 1);
  assert.equal(fleet.row('a').status, 'running', 'it may be a long build, so nothing is stopped');
  fleet.codex.release('long-build');
  await fleet.until('a', 'done');
});

test('a server that a lead left running ends with the lead, and what the operator runs in the worktree does not', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), { sh: 'nohup linger server > /dev/null 2>&1 &' }, { hold: 'look' }, change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  const server = await fleet.lingering('server');
  const operator = spawn('linger', ['operator'], { cwd: fleet.worktree('a'), env: fleet.world.env, stdio: 'ignore' });
  t.after(() => operator.kill('SIGKILL'));
  fleet.codex.release('look');
  await fleet.until('a', 'done');
  assert.ok(!isAlive(server.pid), 'nobody else would ever end it');
  assert.equal(operator.exitCode ?? operator.signalCode, null, 'somebody may be looking at the work');
});

test('what the operator has started in the worktree of a task that is over or parked is left alone, by kill and by `down --all`', needsTmux, async (t) => {
  const broke = [started, harness(), { usage: { input: 100_000_000, cached: 0, output: 0 } }, { sleep: 20_000 }];
  const fleet = createFleet(t, { leads: { a: [goodTurn('a')], b: [broke] } });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  await fleet.until('a', 'done');
  assert.equal((await fleet.until('b', 'parked')).reason, 'budget');
  await sleep(2100); // the start of a process is known to the second
  const own = {};
  for (const id of ['a', 'b']) {
    // From a terminal that has been closed since, so it has no parent any more, like something that a lead has left behind.
    spawn('/bin/sh', ['-c', `nohup linger operator-${id} > /dev/null 2>&1 &`], { cwd: fleet.worktree(id), env: fleet.world.env, stdio: 'ignore' });
    own[id] = (await fleet.lingering(`operator-${id}`)).pid;
  }
  await sleep(2100); // so that a kill would come later than their start in any case
  for (const args of [['kill', 'a'], ['kill', 'b'], ['down', '--all']]) {
    await fleet.cli(args, { expect: null, timeout: 60_000 });
    await sleep(1000);
    assert.deepEqual(Object.keys(own).filter((id) => !isAlive(own[id])), [], args.join(' '));
  }
  assert.equal(fleet.row('b').status, 'killed');
});

test('a program that has left the worktree ends with its lead as well', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: {
      a: [[started, harness(),
        { sh: '(cd "$TMPDIR" && exec nohup linger moved) > /dev/null 2>&1 &' }, // known by its folder
        { sh: '(cd / && exec nohup linger away) > /dev/null 2>&1 & sleep 1.5' }, // seen below codex before its command ended
        { hold: 'seen' }, change('a'), completed()]],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  for (const name of ['moved', 'away']) await fleet.lingering(name);
  await waitFor(() => fleet.codex.log('shell').length === 2, { timeout: 30_000, what: () => `both commands to end\n${fleet.describe()}` });
  fleet.codex.release('seen');
  await fleet.until('a', 'done');
  await fleet.ended(/linger (moved|away)/);
});

test('ERROR ends the task, and the operator hears what it takes to go on', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: { a: [[started, harness(), report('ERROR', { message: 'the API key is missing', tried: 'the .env file', unblock: 'a test key' })], [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'failed');
  await fleet.toast(/the API key is missing/);
  await fleet.cli(['resume', 'a', 'the key is in .env.test']);
  await fleet.until('a', 'done');
  const [, second] = fleet.codex.invocations({ lead: 'a' });
  assert.ok(second.prompt.includes('the key is in .env.test'), second.prompt);
});

test('done is final', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [goodTurn('a')] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  for (const args of [['resume', 'a'], ['kill', 'a', 'too late'], ['send', 'a', 'hello?'], ['answer', 'a', '42']]) await fleet.cli(args, { expect: 3 });
  const file = path.join(fleet.world.dir, 'again.json');
  fs.writeFileSync(file, JSON.stringify([{ id: 'a', title: 'again', repo: 'app', brief: 'again' }]));
  const again = await fleet.cli(['enqueue', '--file', file], { expect: 3 });
  assert.match(again.stdout + again.stderr, /duplicate/);
  assert.equal(fleet.row('a').status, 'done');
});
