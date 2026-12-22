// `down --all`, whatever the leads are doing at that moment: when it returns, nothing of the fleet is left, and nothing starts
// later. Nothing is lost either: after the next `up`, each task goes on where it was. RUNBOOK.md, docs/plan.md §4.4.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, detached, goodTurn, harness, started } from './support.mjs';

const turns = (fleet) => fleet.codex.invocations({}).filter(({ command }) => command !== 'sandbox').length;
const running = (fleet) => fleet.processes(/./).map(({ command }) => command.slice(0, 160));

/** Stops everything, and makes sure that it is over, and stays over. */
async function down(fleet, quiet = 2500) {
  await fleet.cli(['down', '--all'], { timeout: 90_000 });
  const before = turns(fleet);
  // What was told to end may need a moment to be gone. What was forgotten stays.
  await waitFor(() => running(fleet).length === 0, { timeout: 3000, what: () => `everything to end; still there after \`down --all\`:\n${running(fleet).join('\n')}\n${fleet.describe()}` });
  await sleep(quiet);
  assert.deepEqual([running(fleet), fleet.sessions(), turns(fleet) - before], [[], [], 0], 'and nothing has started since');
}
/** Something that takes for ever, but only the first time. */
const once = (name) => `[ -e "$HOME/again" ] || linger ${name}`;
const again = (fleet) => fs.writeFileSync(path.join(fleet.world.userHome, 'again'), '');

test('during a setup command: no lead starts, and the next `up` runs it again', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { setup_timeout_s: 120 }, settings: { setup: once('setup') }, leads: { a: [goodTurn('a')] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.lingering('setup');
  await down(fleet);
  assert.equal(turns(fleet), 0);
  again(fleet);
  await fleet.up();
  await fleet.until('a', 'done');
  assert.equal(fleet.events('SETUP_FAILED').length, 0, 'an interruption is not a failure');
});

test('during a check: it ends as well, with a server that it has started, and the next `up` runs it again', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { verify_timeout_s: 120 }, leads: { a: [goodTurn('a')] } });
  await fleet.enqueue({ id: 'a', verify_hint: `[ -e "$HOME/again" ] || { ${detached('server')}; linger check; }; test -f a.txt` });
  await fleet.up();
  for (const name of ['server', 'check']) await fleet.lingering(name);
  await down(fleet);
  assert.equal(fleet.row('a').status, 'completing');
  again(fleet);
  await fleet.up();
  await fleet.until('a', 'done');
  assert.deepEqual([fleet.events('GATE_FAILED').length, turns(fleet)], [0, 1], 'it was not the lead\'s fault, and cost no turn');
});

test('while leads work, wait, and have programs in the background, also one that has left the worktree', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { max_leads: 3 },
    leads: {
      works: [[started, harness(), change('a'), { sh: 'nohup linger server > /dev/null 2>&1 &' }, { sh: '(cd "$TMPDIR" && exec nohup linger moved) > /dev/null 2>&1 &' }, { sh: 'linger work' }], [change('b'), completed()]],
      waits: [[started, harness(), ask('Which colour?')], [change('c'), completed()]],
      deaf: [[started, harness(), { deaf: true }, { sh: 'linger deaf' }], [change('d'), completed()]],
    },
  });
  await fleet.enqueue('works', 'waits', 'deaf');
  await fleet.up();
  for (const name of ['server', 'moved', 'work', 'deaf']) await fleet.lingering(name);
  await fleet.until('waits', 'waiting');
  await down(fleet);
  await fleet.up();
  await fleet.cli(['answer', 'waits', 'teal']);
  await Promise.all(['works', 'waits', 'deaf'].map((id) => fleet.until(id, 'done', { timeout: 60_000 })));
  assert.deepEqual(fleet.commits('works'), ['feat: add a', 'feat: add b']);
  assert.equal(fleet.events('LEAD_DEAD').length, 0, 'none of them died');
});

for (const [what, file] of [['settings are', 'codex-soma.json'], ['list of tasks is', 'state/fleet.json']]) {
  test(`also when the ${what} damaged: that may be why somebody wants to stop it all`, needsTmux, async (t) => {
    const fleet = createFleet(t, { trouble: true, leads: { a: [[started, harness(), { sh: 'linger here' }], [change('a'), completed()]] } });
    await fleet.enqueue('a');
    await fleet.up();
    await fleet.lingering('here');
    const whole = fs.readFileSync(fleet.file(file));
    fs.writeFileSync(fleet.file(file), whole.subarray(0, 25));
    await down(fleet);
    fs.writeFileSync(fleet.file(file), whole);
    await fleet.up();
    await fleet.until('a', 'done');
  });
}

test('at any moment while a lead is being started', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [{ repeat: [started, { sh: 'linger here' }] }] } });
  await fleet.enqueue('a');
  for (const ms of [0, 200, 400, 600, 900]) {
    await fleet.up();
    await sleep(ms);
    await down(fleet, 1000);
  }
  assert.ok(['queued', 'running'].includes(fleet.row('a').status), fleet.row('a').status);
});
