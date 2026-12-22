// The files in examples/ are what a newcomer copies first, so they have to work together as they are.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ROOT, world } from '../helpers.mjs';
import { parseBacklog } from '../../lib/backlog.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { enqueue } from '../../lib/fleet.mjs';
import { paths } from '../../lib/paths.mjs';

const example = (name) => join(PACKAGE_ROOT, 'examples', name);
const read = (name) => readFileSync(example(name), 'utf8');
function settings() {
  const home = mkdtempSync(join(world.tmp, 'examples-'));
  copyFileSync(example('codex-soma.json'), paths(home).config);
  return loadConfig(home);
}

test('the example settings are valid, and every key in them does something', () => {
  const { config, warnings } = settings();
  assert.deepEqual(warnings, []);
  assert.deepEqual(Object.keys(config.repos), ['app', 'docs']);
  assert.equal(config.repos.app.internet, false, 'the first one shows the default');
  assert.ok(config.repos.docs.internet && config.repos.docs.hosts.length > 0, 'the second one shows internet, for named hosts only');
});

test('the example backlog and the example tasks can be queued as they are', () => {
  const { config } = settings();
  const backlog = parseBacklog(read('backlog.md'), { repo: 'app' });
  assert.deepEqual(backlog.errors, []);
  const fleet = { version: 1, tasks: [] };
  const tasks = JSON.parse(read('tasks.json'));
  const { added, skipped } = enqueue(fleet, [...backlog.tasks, ...tasks], config, 1);
  assert.deepEqual(skipped, []);
  assert.deepEqual(added.slice(0, 2), ['export-csv', 'slow-search']);
  assert.equal(added.length, backlog.tasks.length + tasks.length);
  assert.ok(!read('backlog.md').match(/^- \[x\]/m) === false, 'it shows a finished item');
  assert.ok(!added.includes('login-redirect'), 'which is not queued');
  assert.equal(fleet.tasks[0].verify_hint, 'npm test');
  assert.equal(fleet.tasks[1].verify_hint, null, 'a research task has nothing to run');
  // A task may build on the branch of another one, but only on one that exists.
  for (const { base_branch } of tasks.filter((task) => task.base_branch?.startsWith('soma/'))) assert.ok(added.includes(base_branch.slice(5)), base_branch);
});

test('nothing in examples/ is left untested', () => {
  assert.deepEqual(readdirSync(join(PACKAGE_ROOT, 'examples')).sort(), ['backlog.md', 'codex-soma.json', 'tasks.json']);
});
