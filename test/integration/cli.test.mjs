// The operator's side: from a markdown backlog to a digest, with the exit codes of docs/plan.md §8.3.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { needsTmux } from '../helpers.mjs';
import { createFleet, goodTurn } from './support.mjs';

const BACKLOG = `# Backlog

Some words that are no task.

- [ ] add-one: Add the first file
  Create one.txt.
  Keep it short.
  verify: test -f one.txt
- [x] old-one: Finished long ago
- [ ] add-two: Add the second file
  Create two.txt.

## Notes
- a plain bullet
`;

test('a markdown backlog becomes branches and a digest, and stays as it was', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { 'add-one': [goodTurn('one')], 'add-two': [goodTurn('two')] } });
  const backlog = path.join(fleet.world.dir, 'backlog.md');
  fs.writeFileSync(backlog, BACKLOG);
  const { stdout } = await fleet.cli(['enqueue', '--markdown', backlog, '--repo', 'app']);
  for (const id of ['add-one', 'add-two']) assert.ok(stdout.includes(id), stdout);
  assert.ok(!stdout.includes('old-one'));
  assert.partialDeepStrictEqual(fleet.row('add-one'), { title: 'Add the first file', repo: 'app', verify_hint: 'test -f one.txt', status: 'queued' });
  assert.match(fleet.row('add-one').brief, /Create one\.txt\.\s+Keep it short\./);
  assert.ok(!fleet.row('add-two').verify_hint);

  const up = await fleet.cli(['up']);
  assert.match(up.stdout, /tokens/, 'it says what this can cost at worst');
  await Promise.all(['add-one', 'add-two'].map((id) => fleet.until(id, 'done')));
  await fleet.event('FLEET_DRAINED');
  const digest = (await fleet.cli(['digest'])).stdout;
  for (const words of ['add-one', 'add-two', 'soma/add-one', 'soma/add-two', 'not verified']) assert.ok(digest.toLowerCase().includes(words), `the digest says ${words}`);
  assert.equal(fs.readFileSync(backlog, 'utf8'), BACKLOG, 'the backlog is never edited');
});

test('exit codes: 1 for a wrong command, 2 for a machine that can\'t, 3 for a fleet that won\'t', async (t) => {
  const fleet = createFleet(t);
  for (const args of [['no-such-command'], ['enqueue'], ['enqueue', '--file', '/no/such/file'], ['answer'], ['budget', 'a'], ['budget', 'a', '--tokens', 'lots']]) {
    const { stderr } = await fleet.cli(args, { expect: 1 });
    assert.ok(stderr.trim().length > 0, `${args.join(' ')} says why`);
    assert.doesNotMatch(stderr, /\n\s+at .*:\d+:\d+/, 'no stack trace');
  }
  await fleet.enqueue('a');
  await fleet.cli(['answer', 'a', 'nobody asked'], { expect: 3 });
  await fleet.cli(['resume', 'a'], { expect: 3 });
  fs.writeFileSync(fleet.file('codex-soma.json'), '{ "max_leads": "many" }');
  assert.match((await fleet.cli(['up'], { expect: 2 })).stderr, /max_leads/);
});

test('reading commands leave no trace', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [goodTurn('a')] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  await fleet.event('FLEET_DRAINED');
  await fleet.cli(['down']);
  await fleet.ended(/codex-soma\.mjs/);
  const snapshot = () => fs.globSync('**/*', { cwd: fleet.world.home, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).sort().map((file) => `${file} ${fs.statSync(file).mtimeMs}`);
  const before = snapshot();
  for (const args of [['status'], ['status', '--json'], ['events'], ['digest'], ['queue', 'status'], ['peek', 'a']]) await fleet.cli(args);
  assert.deepEqual(snapshot(), before);
});
