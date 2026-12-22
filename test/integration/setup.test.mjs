// Before the first turn: worktree, setup command, clean tree. docs/plan.md §4.3.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { needsTmux } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, started } from './support.mjs';

const failedSetup = async (fleet, id = 'a') => {
  await fleet.until(id, 'failed');
  await fleet.event('SETUP_FAILED', id);
  const [event, ...more] = fleet.events('SETUP_FAILED', id);
  assert.equal(more.length, 0);
  assert.equal(fleet.codex.invocations({ lead: id }).length, 0, 'nothing was spent on a lead that could not work');
  return event.payload;
};

test('setup runs once per worktree, before the first turn and outside the sandbox', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { blocked_slot_minutes: 0.005 }, // so that the second turn belongs to a second runner
    repo: { files: { '.gitignore': 'node_modules/\n' } },
    settings: { setup: 'mkdir node_modules && echo "$PWD ${CODEX_SANDBOX:-no sandbox}" >> node_modules/log && echo installed' },
    leads: { a: [[{ sh: 'cat node_modules/log' }, started, harness(), ask('Go on?')], [change('a'), completed()]] },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'parked');
  await fleet.cli(['answer', 'a', 'yes']);
  await fleet.until('a', 'done');
  assert.equal(fs.readFileSync(`${fleet.worktree('a')}/node_modules/log`, 'utf8').split('\n').length, 2, 'one line: it ran once');
  const [{ output }] = fleet.codex.log('shell');
  assert.equal(output, `${fleet.worktree('a')} no sandbox\n`, 'the lead found its work, done once');
  assert.match(fs.readFileSync(fleet.file('logs/a.setup.log'), 'utf8'), /installed/);
});

test('a setup command that fails, hangs or changes tracked files fails the task before any turn', needsTmux, async (t) => {
  for (const [setup, config, expected] of [
    ['echo "no such package" >&2; exit 7', {}, { reason: 'exit', exit_code: 7 }],
    ['linger here', { setup_timeout_s: 0.5 }, { reason: 'timeout' }],
    ['echo changed > README.md; echo new > stray.txt', {}, { reason: 'dirty-tree', files: ['README.md', 'stray.txt'] }],
  ]) {
    await t.test(expected.reason, async (t2) => {
      const fleet = createFleet(t2, { settings: { setup }, config, leads: { a: [goodTurn('a')] } });
      await fleet.enqueue('a');
      await fleet.up();
      const payload = await failedSetup(fleet);
      assert.partialDeepStrictEqual({ ...payload, files: payload.files?.toSorted() }, expected);
      await fleet.ended(/linger/);
    });
  }
});

test('a setup that failed can be tried again, on a clean tree', needsTmux, async (t) => {
  const fleet = createFleet(t, { settings: { setup: 'echo half > half-done.txt; test -f "$HOME/fixed" && rm half-done.txt' }, leads: { a: [goodTurn('a')] } });
  await fleet.enqueue('a');
  await fleet.up();
  assert.equal((await failedSetup(fleet)).reason, 'exit');
  fs.writeFileSync(`${fleet.world.userHome}/fixed`, '');
  await fleet.cli(['resume', 'a', 'the registry is back']);
  await fleet.until('a', 'done');
  assert.equal(fleet.codex.invocations({ lead: 'a' })[0].command, 'exec', 'there was no thread to resume');
  assert.deepEqual(fleet.commits('a'), ['feat: add a']);
});

test('a branch that exists already, or a base that does not, fails the task and touches nothing', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [goodTurn('a')], b: [goodTurn('b')] } });
  fleet.repo.git('branch', 'soma/a');
  await fleet.enqueue('a', { id: 'b', base_branch: 'develop' });
  await fleet.up();
  assert.equal((await failedSetup(fleet, 'a')).reason, 'branch-exists');
  assert.equal((await failedSetup(fleet, 'b')).reason, 'base-missing');
  assert.equal(fleet.repo.git('rev-parse', 'soma/a'), fleet.repo.head, 'the branch of somebody else is as it was');
  assert.equal(fleet.repo.git('worktree', 'list').split('\n').length, 1);
});
