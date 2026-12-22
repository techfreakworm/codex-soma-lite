// The operator's side: from a markdown backlog to a digest, with the exit codes of docs/plan.md §8.3.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { needsTmux } from '../helpers.mjs';
import { ask, change, createFleet, goodTurn, harness, report } from './support.mjs';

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

test('nothing that a lead says or names can steer the terminal of the operator', needsTmux, async (t) => {
  // A new title for the window, red letters, and "clear the screen" in the short form that is a single character.
  const EVIL = 'before\u001b]0;owned\u0007\u001b[31m\u009b2Jafter';
  const fleet = createFleet(t, {
    leads: {
      a: [
        [report('STARTED', { note: EVIL }), harness({ plan_summary: EVIL }), report('MILESTONE', { note: EVIL }), { say: EVIL }, { sh: "touch \"$(printf 'file\\033[31mname')\"" }, change('a', `feat: ${EVIL}`), ask(EVIL)],
        [report('ERROR', { message: EVIL })],
      ],
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  const shown = {};
  const look = async (...lists) => { for (const args of lists) { const { stdout, stderr } = await fleet.cli(args, { expect: null }); shown[`${args.join(' ')} (${fleet.row('a').status})`] = stdout + stderr; } };
  const everything = [['status'], ['status', '--json'], ['events'], ['digest'], ['peek', 'a']];
  await fleet.until('a', 'waiting');
  await look(...everything);
  await fleet.cli(['answer', 'a', 'go on']);
  await fleet.until('a', 'failed');
  await fleet.toast(/\ba\b/);
  await look(...everything, ['clean', 'a']);
  for (const name of ['logs/a.log', 'logs/watchdog.log', 'leads/a/stderr.log']) if (fs.existsSync(fleet.file(name))) shown[name] = fs.readFileSync(fleet.file(name), 'utf8');
  shown.notifications = fleet.world.toasts().flat().join('\n');

  assert.ok(Object.values(shown).filter((text) => text.includes('before')).length >= 8, 'the text itself is shown');
  assert.match(shown['clean a (failed)'], /name/);
  // Everything but tab and new line, the characters from 0x80 to 0x9f included. A terminal's log ends its lines with \r\n.
  const steers = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
  const bad = Object.entries(shown).flatMap(([where, text]) => text.split(/\r?\n/).filter((line) => steers.test(line)).map((line) => `${where}: ${JSON.stringify(line).slice(0, 160)}`));
  assert.deepEqual(bad, []);
});
