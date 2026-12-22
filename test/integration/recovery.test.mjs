// Stopping, restarting and losing the machine: all state is on disk, so the fleet goes on where it was.
// docs/plan.md §3, §6 and §8.3.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isAlive, killTmux, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, report, started } from './support.mjs';

test('`down` leaves leads working, and `up` picks up what they did', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { max_leads: 1 }, leads: { a: [[started, harness(), { hold: 'alone' }, change('a'), completed()]], b: [goodTurn('b')] } });
  await fleet.enqueue('a', 'b');
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  await fleet.cli(['down']);
  assert.equal((await fleet.status()).watchdog_alive, false);
  fleet.codex.release('alone');
  await fleet.until('a', 'completing');
  await sleep(500);
  assert.equal(fleet.row('a').status, 'completing', 'checks and admission are the watchdog\'s, so they wait');
  assert.equal(fleet.row('b').status, 'queued');

  await fleet.up();
  await Promise.all(['a', 'b'].map((id) => fleet.until(id, 'done')));
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1, 'the finished turn was not played again');
  assert.equal(fleet.events('SPAWNED', 'a').length, 1);
});

test('`up` twice still means one watchdog', needsTmux, async (t) => {
  const fleet = createFleet(t);
  await fleet.up();
  const watchdogs = () => fleet.processes(/codex-soma\.mjs watchdog/).map(({ pid }) => pid);
  const [first, ...others] = await waitFor(() => { const pids = watchdogs(); return pids.length > 0 && pids; }, { what: 'the watchdog' });
  await fleet.up();
  await sleep(500);
  assert.deepEqual([others, watchdogs()], [[], [first]]);
});

test('a second watchdog or a second runner for a lead refuses to start', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), { hold: 'end' }, change('a'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  for (const args of [['watchdog'], ['runner', 'a']]) {
    const { code, signal } = await fleet.cli(args, { expect: null, timeout: 15_000 });
    assert.ok(code > 0 && signal === null, `codex-soma ${args.join(' ')} exited ${code ?? signal}`);
  }
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1);
  fleet.codex.release('end');
  await fleet.until('a', 'done');
  assert.equal(fleet.events('LEAD_DEAD').length, 0, 'the first runner was not disturbed');
});

test('a second fleet on the same tmux socket is turned away, and does nothing to the first', needsTmux, async (t) => {
  const first = createFleet(t, { leads: { a: [[started, harness(), { hold: 'end' }, change('a'), completed()]] } });
  await first.enqueue('a');
  await first.up();
  await first.event('HARNESS', 'a');
  const env = { ...first.world.env, CODEX_SOMA_HOME: path.join(first.world.dir, 'second-state') }; // its operator forgot the socket
  await first.cli(['init'], { env });
  const { pid: lead } = first.runner('a');
  const intrude = async (...sessions) => {
    const { code, stderr } = await first.cli(['up'], { env, expect: null });
    assert.notEqual(code, 0);
    assert.match(stderr, /CODEX_SOMA_TMUX_SOCKET/, 'it says what is missing');
    await first.cli(['down', '--all'], { env, expect: null, timeout: 60_000 });
    await sleep(1000);
    assert.deepEqual([first.sessions(), isAlive(lead)], [sessions, true]);
  };
  const { pid: watchdog } = JSON.parse(fs.readFileSync(first.file('state/watchdog.json'), 'utf8'));
  await intrude('lead-a', 'watchdog');
  assert.ok(isAlive(watchdog));
  await first.cli(['down']);
  await intrude('lead-a'); // now it goes on unwatched, and only the name of its session tells
  await first.up();
  first.codex.release('end');
  await first.until('a', 'done');
});

test('`down --all` stops the leads too, and `up` continues them on their threads', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), change('a'), { sh: 'linger here' }], [change('b'), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.lingering('here');
  await fleet.cli(['down', '--all'], { timeout: 60_000 });
  await fleet.ended(/linger| exec |codex-soma\.mjs|codex-soma-bus/);
  assert.deepEqual(fleet.sessions(), []);

  await fleet.up();
  await fleet.until('a', 'done');
  const [first, second, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual([second.command, second.session, more.length], ['resume', first.thread, 0]);
  assert.deepEqual(fleet.commits('a'), ['feat: add a', 'feat: add b']);
});

test('the steps of the RUNBOOK remove everything, except work that is nowhere else', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    repo: { files: { 'README.md': '# fixture\n', '.gitignore': 'notes/\n' } }, config: { max_leads: 4 },
    leads: {
      finished: [goodTurn('a')],
      works: [[started, harness(), change('b'), { sh: 'linger here' }]],
      waits: [[started, harness(), ask('Which colour?')]],
      unsaved: [[started, harness(), change('c'), { write: { 'hours-of-work.txt': 'only here\n', 'notes/idea.txt': 'only here, and git ignores it\n' } }, report('ERROR', { message: 'I am stuck' })]],
    },
  });
  await fleet.enqueue('finished', 'works', 'waits', 'unsaved');
  await fleet.up();
  await fleet.lingering('here');
  await Promise.all([fleet.until('finished', 'done'), fleet.until('waits', 'waiting'), fleet.until('unsaved', 'failed')]);
  await fleet.cli(['queue', 'pause']);
  await fleet.enqueue('queued');

  await fleet.cli(['down', '--all'], { timeout: 60_000 });
  for (const id of ['works', 'waits', 'queued']) await fleet.cli(['kill', id]);
  for (const id of ['finished', 'works', 'waits', 'queued']) await fleet.cli(['clean', id]); // the last one has never started, and that is no error
  const file = `${fleet.worktree('unsaved')}/hours-of-work.txt`;
  const refused = await fleet.cli(['clean', 'unsaved'], { expect: 3 });
  for (const lost of [/hours-of-work\.txt/, /notes\b/]) assert.match(refused.stderr, lost, 'it names what would be lost');
  assert.ok(fs.existsSync(file));
  await fleet.cli(['clean', 'unsaved', '--force']);

  assert.ok(!fs.existsSync(file));
  assert.equal(fleet.repo.git('worktree', 'list').split('\n').length, 1, 'only the checkout of the operator is left');
  assert.deepEqual([fleet.processes(/./), fleet.sessions()], [[], []]);
  assert.deepEqual(['finished', 'works', 'unsaved'].map((id) => fleet.commits(id).length), [1, 1, 1], 'the branches stay');
});

test('after the whole machine went down, `up` restores every lead to where it was', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 3 },
    leads: {
      working: [[started, harness(), change('one'), { sh: 'linger here' }], [change('two'), completed()]],
      waiting: [[started, harness(), ask('Which colour?')], [change('three'), completed()]],
      finished: [goodTurn('four')],
      queued: [goodTurn('five')],
    },
  });
  await fleet.enqueue('finished');
  await fleet.up();
  await fleet.until('finished', 'done');
  await fleet.enqueue('working', 'waiting');
  await fleet.until('waiting', 'waiting');
  await fleet.lingering('here');
  await fleet.cli(['queue', 'pause']);
  await fleet.enqueue('queued');

  // A power cut: every process of the fleet is gone at once, and the tmux server with them.
  for (const { pid } of fleet.processes(/./)) try { process.kill(pid, 'SIGKILL'); } catch { /* it went with another */ }
  killTmux(fleet.socket);
  await fleet.ended(/./);
  const before = Object.fromEntries(['working', 'waiting', 'finished', 'queued'].map((id) => [id, fleet.row(id).status]));
  assert.deepEqual(before, { working: 'running', waiting: 'waiting', finished: 'done', queued: 'queued' });

  await fleet.up();
  await fleet.until('working', 'done');
  assert.equal(fleet.row('waiting').status, 'waiting');
  assert.equal(fleet.row('queued').status, 'queued', 'the queue is still paused');
  await fleet.cli(['answer', 'waiting', 'teal']);
  await fleet.cli(['queue', 'resume']);
  await Promise.all(['waiting', 'queued'].map((id) => fleet.until(id, 'done')));

  assert.deepEqual(fleet.commits('working'), ['feat: add one', 'feat: add two']);
  assert.equal(fleet.codex.invocations({ lead: 'finished' }).length, 1, 'finished work is not done again');
  for (const id of ['working', 'waiting']) {
    const [first, second, ...more] = fleet.codex.invocations({ lead: id });
    assert.deepEqual([second.command, second.session, more.length], ['resume', first.thread, 0], id);
  }
  assert.equal(fleet.events('WRITEBACK_OK').length, 4);
  assert.equal(fleet.events('GAVE_UP').length, 0);
});

test('a gate that was interrupted runs again', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [goodTurn('a')] } });
  const flag = `${fleet.world.dir}/second-time`;
  await fleet.enqueue({ id: 'a', verify_hint: `test -f ${flag} || linger here` });
  await fleet.up();
  await fleet.lingering('here');
  fs.writeFileSync(flag, '');
  for (const { pid } of fleet.processes(/./)) try { process.kill(pid, 'SIGKILL'); } catch { /* it went with another */ }
  killTmux(fleet.socket);
  await fleet.ended(/./);
  assert.equal(fleet.row('a').status, 'completing');
  await fleet.up();
  await fleet.until('a', 'done', { timeout: 60_000 });
  assert.equal(fleet.events('GATE_FAILED').length, 0, 'being interrupted is not the lead\'s failure');
  assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 1);
});

test('codex never goes on without the runner that watches its budget, whatever is damaged', { ...needsTmux, concurrency: 4 }, async (t) => {
  const list = 'state/fleet.json';
  const rewrite = (change) => (fleet) => {
    const whole = fs.readFileSync(fleet.file(list));
    fs.writeFileSync(fleet.file(list), change(whole));
    return () => fs.writeFileSync(fleet.file(list), whole);
  };
  const damages = {
    'the list of tasks is damaged': rewrite((whole) => whole.subarray(0, 25)),
    'the list of tasks is an old one, without this lead': rewrite(() => '{"version":1,"tasks":[]}'),
    'the list of tasks is gone': (fleet) => {
      fs.renameSync(fleet.file(list), fleet.file('list'));
      return () => fs.renameSync(fleet.file('list'), fleet.file(list));
    },
    'nothing can be written for the lead, as on a full disk': (fleet) => {
      fs.chmodSync(fleet.file('leads/a'), 0o500);
      return () => fs.chmodSync(fleet.file('leads/a'), 0o700);
    },
  };
  await Promise.all(Object.entries(damages).map(([what, damage]) => t.test(what, async (t2) => {
    const fleet = createFleet(t2, { trouble: true, leads: { a: [[started, harness(), { sh: 'linger here' }], [change('a'), completed()]] } });
    await fleet.enqueue('a');
    await fleet.up();
    await fleet.lingering('here');
    const { pid } = fleet.runner('a');
    const repair = damage(fleet);
    try {
      await sleep(6000); // stop_grace_s is 2 here, and the watchdog can't help
      const left = fleet.processes(/linger here| exec .*--json/).map(({ command }) => command.slice(0, 120));
      assert.ok(isAlive(pid) || left.length === 0, `its runner is gone, and these go on:\n${left.join('\n')}`);
    } finally {
      repair();
    }
    if (!isAlive(pid)) await fleet.until('a', 'done', { timeout: 60_000 }); // on its thread, once everything is there again
  })));
});

test('a damaged checkpoint stops the watchdog from acting, and is left as it is', needsTmux, async (t) => {
  const fleet = createFleet(t, { trouble: true, leads: { a: [goodTurn('a')] } });
  await fleet.enqueue('a');
  const file = fleet.file('state/fleet.json');
  const good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, good.slice(0, -20));
  await fleet.cli(['up'], { expect: null });
  await fleet.cli(['status'], { expect: 2 });
  await sleep(1000);
  assert.equal(fs.readFileSync(file, 'utf8'), good.slice(0, -20), 'nobody replaced it with an empty fleet');
  assert.equal(fleet.codex.invocations().length, 0);
  fs.writeFileSync(file, good);
  await fleet.up();
  await fleet.until('a', 'done');
});
