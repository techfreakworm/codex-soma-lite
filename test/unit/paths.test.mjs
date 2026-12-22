import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, ensureTree, isValidId, paths, resolveHome } from '../../lib/paths.mjs';

const code = (expected) => (e) => e instanceof SomaError && e.code === expected;

test('resolveHome takes CODEX_SOMA_HOME when it is absolute, and normalises it', () => {
  assert.equal(resolveHome({ CODEX_SOMA_HOME: '/x/soma' }), '/x/soma');
  assert.equal(resolveHome({ CODEX_SOMA_HOME: '/x/soma/' }), '/x/soma');
  assert.equal(resolveHome({ CODEX_SOMA_HOME: '/x/./y/../soma' }), '/x/soma');
});

test('resolveHome falls back to ~/.codex-soma when the variable is unset or empty', () => {
  assert.equal(resolveHome({ HOME: '/Users/me' }), '/Users/me/.codex-soma');
  assert.equal(resolveHome({ HOME: '/Users/me', CODEX_SOMA_HOME: '' }), '/Users/me/.codex-soma');
  assert.equal(resolveHome({}), join(homedir(), '.codex-soma'));
});

test('a relative root is refused, not resolved, and the message shows what was given', () => {
  for (const bad of ['soma', './soma', '../soma', '~/soma']) {
    assert.throws(() => resolveHome({ HOME: '/Users/me', CODEX_SOMA_HOME: bad }), (e) => code('E_HOME_RELATIVE')(e) && e.message.includes(bad));
  }
  assert.throws(() => paths('soma'), code('E_HOME_RELATIVE'));
});

test('paths names every file of the state layout', () => {
  const p = paths('/r');
  assert.equal(p.home, '/r');
  assert.equal(p.config, '/r/codex-soma.json');
  assert.equal(p.fleet, '/r/state/fleet.json');
  assert.equal(p.fleetLock, '/r/state/fleet.lock');
  assert.equal(p.lease, '/r/state/orch.lease');
  assert.equal(p.queuePaused, '/r/state/queue.paused');
  assert.equal(p.backpressure, '/r/state/backpressure.json');
  assert.equal(p.watchdog, '/r/state/watchdog.json');
  assert.equal(p.cursors, '/r/state/cursors.json');
  assert.equal(p.stream('fleet'), '/r/events/fleet.ndjson');
  assert.equal(p.stream('task-1'), '/r/events/task-1.ndjson');
  assert.equal(p.worktree('app', 'task-1'), '/r/worktrees/app/task-1');
  assert.equal(p.log('task-1'), '/r/logs/task-1.log');
  assert.equal(p.setupLog('task-1'), '/r/logs/task-1.setup.log');
  assert.equal(p.digest('2026-12-22'), '/r/digests/2026-12-22.md');
});

test('paths.lead names every file of one lead, and paths.orch the same files for the orchestrator', () => {
  const l = paths('/r').lead('task-1');
  assert.deepEqual(l, {
    dir: '/r/leads/task-1',
    task: '/r/leads/task-1/task.json',
    instructions: '/r/leads/task-1/instructions.md',
    runner: '/r/leads/task-1/runner.json',
    runnerLock: '/r/leads/task-1/runner.lock',
    usage: '/r/leads/task-1/usage.json',
    mailbox: '/r/leads/task-1/mailbox.ndjson',
    mailboxLock: '/r/leads/task-1/mailbox.lock',
    delivered: '/r/leads/task-1/delivered.json',
    turns: '/r/leads/task-1/turns.jsonl',
    stderr: '/r/leads/task-1/stderr.log',
    gate: '/r/leads/task-1/gate.json',
    budgetTripped: '/r/leads/task-1/BUDGET_TRIPPED',
    stop: '/r/leads/task-1/STOP',
    tmp: '/r/leads/task-1/tmp',
  });
  const { orch } = paths('/r');
  assert.deepEqual(Object.keys(orch), Object.keys(l));
  assert.equal(orch.dir, '/r/orch');
  assert.equal(orch.usage, '/r/orch/usage.json');
});

test('an id that is not a plain name never becomes a path', () => {
  const p = paths('/r');
  for (const bad of ['../evil', 'a/b', 'A', '1a', '', '-a', 'a b', 'a'.repeat(65), 'orch', 'fleet', 'watchdog', null, undefined, 7]) {
    assert.equal(isValidId(bad), false, String(bad));
    assert.throws(() => p.lead(bad), code('E_BAD_ID'), String(bad));
  }
  for (const good of ['a', 'export-csv', 'a'.repeat(64), 'orch-1', 'fleet2']) assert.equal(isValidId(good), true, good);
});

test('streams are lead ids or "fleet"; repo keys, log names and dates cannot escape their folder', () => {
  const p = paths('/r');
  assert.throws(() => p.stream('../x'), code('E_BAD_ID'));
  assert.throws(() => p.stream('orch'), code('E_BAD_ID'));
  for (const bad of ['..', '.', 'a/b', '', '.git', '-x', null]) assert.throws(() => p.worktree(bad, 'task-1'), code('E_BAD_ID'), String(bad));
  assert.equal(p.worktree('My.App_2', 'task-1'), '/r/worktrees/My.App_2/task-1');
  assert.throws(() => p.log('../x'), code('E_BAD_ID'));
  assert.throws(() => p.setupLog('../x'), code('E_BAD_ID'));
  assert.equal(p.log('watchdog'), '/r/logs/watchdog.log');
  assert.throws(() => p.digest('../../x'), code('E_BAD_ID'));
});

test('ensureTree creates the folders, private to the operator, and can run again', () => {
  const home = join(world.tmp, 'root');
  ensureTree(home);
  ensureTree(home);
  for (const dir of ['state', 'events', 'leads', 'orch', 'worktrees', 'logs', 'digests']) assert.ok(statSync(join(home, dir)).isDirectory(), dir);
  assert.equal(statSync(home).mode & 0o777, 0o700, 'briefs and transcripts are readable by the operator only');
});
