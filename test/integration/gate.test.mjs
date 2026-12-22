// The completion gate: five checks, one fix round, then it is over. docs/plan.md §4.5.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { needsTmux, sleep, waitFor } from '../helpers.mjs';
import { change, completed, createFleet, detached, goodTurn, harness, started } from './support.mjs';

const TRAILER = 'Co-Authored-By: Somebody <somebody@example.invalid>';

test('every reason at once, one fix round, then done', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: {
      a: [
        [started, harness(), change('a', `feat: add a\n\n${TRAILER}`), { write: { 'left-over.txt': 'x' } }, completed()],
        [{ sh: 'git reset -q --soft HEAD~1 && rm left-over.txt' }, change('proof', 'feat: add a and the proof'), completed()],
      ],
    },
  });
  await fleet.enqueue({ id: 'a', verify_hint: 'test -f proof.txt' });
  await fleet.up();
  const row = await fleet.until('a', 'done');

  const [failure, ...others] = fleet.events('GATE_FAILED', 'a');
  assert.deepEqual(others, []);
  assert.deepEqual([failure.payload.round, failure.payload.final], [1, false]);
  const reasons = failure.payload.reasons.join('\n');
  assert.match(reasons, /left-over\.txt/, 'the dirty tree, naming the file');
  assert.match(reasons, /Co-Authored-By/i, 'the trailer');
  assert.match(reasons, /proof\.txt|verify/i, 'the verify command');
  assert.equal(failure.payload.reasons.length, 3);

  const [first, second, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual([second.command, second.session, more.length], ['resume', first.thread, 0]);
  for (const reason of failure.payload.reasons) assert.ok(second.prompt.includes(reason), `the lead is told: ${reason}`);

  assert.deepEqual(fleet.events('VERIFY', 'a').map((event) => event.payload.status), ['fail', 'pass']);
  assert.equal(fleet.events('WRITEBACK_OK', 'a').length, 1);
  assert.equal(row.gate_result.pass, true);
  assert.equal(fleet.events('LEAD_DEAD').length, 0, 'a fix round is not a revival');
  assert.equal(row.attempts, 0);
});

for (const [name, turns, expected] of [
  ['no commits', [[completed()], [completed()]], /commit/i],
  ['a dirty tree', [[change('a'), { write: { 'left.txt': 'x' } }, completed()], [completed()]], /left\.txt/],
  ['a changed file', [[change('a'), { write: { 'README.md': 'changed' } }, completed()], [completed()]], /README\.md/],
  ['a "Generated with" line', [[change('a', 'feat: a\n\nGenerated with a robot'), completed()], [completed()]], /Generated with/i],
  ['a failing verify command', [[change('b'), completed()], [change('c'), completed()]], /verify|exit/i],
]) {
  test(`${name}, twice, fails the task after exactly one fix round`, needsTmux, async (t) => {
    const fleet = createFleet(t, { leads: { a: [[started, harness(), ...turns[0]], turns[1]] } });
    await fleet.enqueue({ id: 'a', verify_hint: name.includes('verify') ? 'test -f never.txt' : 'true' });
    await fleet.up();
    const row = await fleet.until('a', 'failed');
    const failures = fleet.events('GATE_FAILED', 'a').map((event) => event.payload);
    assert.deepEqual(failures.map(({ round, final }) => [round, final]), [[1, false], [2, true]]);
    for (const { reasons } of failures) {
      assert.equal(reasons.length, 1, reasons.join(' | '));
      assert.match(reasons[0], expected);
    }
    assert.equal(fleet.codex.invocations({ lead: 'a' }).length, 2);
    assert.equal(fleet.events('WRITEBACK_OK').length, 0);
    assert.equal(row.gate_rounds, 2);
    await fleet.event('FLEET_DRAINED');
    await fleet.toast(/\ba failed/);
  });
}

for (const [kind, link, fails] of [
  ['a link of git', 'echo "ref: refs/heads/feature" > "$refs/soma/a"', true],
  // Codex would start no command for the lead any more. So this one is gone after the turn, and the branch is where the link led.
  ['a symbolic link', 'ln -sf ../feature "$refs/soma/a"', false],
]) {
  test(`a lead that makes its branch ${kind} to another one does not move the other one`, needsTmux, async (t) => {
    const fleet = createFleet(t, {
      repo: { sign: true },
      leads: {
        a: [
          [started, harness(), { sh: `refs=$(git rev-parse --path-format=absolute --git-common-dir)/refs/heads; git reset -q --hard feature && ${link}` }, completed()],
          [{ sh: 'git update-ref --no-deref refs/heads/soma/a "$(git rev-parse HEAD)"' }, completed()], // what the gate tells it to do
        ],
      },
    });
    const { git, head } = fleet.repo;
    const theirs = git('commit-tree', `${head}^{tree}`, '-p', head, '-m', 'feat: by the operator'); // unsigned, so there is something to sign
    git('branch', 'feature', theirs);
    await fleet.enqueue('a');
    await fleet.up();
    await fleet.until('a', 'done');
    const reasons = fleet.events('GATE_FAILED', 'a').map(({ payload }) => payload.reasons.join(' | '));
    assert.equal(reasons.length, fails ? 1 : 0, reasons.join('\n'));
    if (fails) assert.match(reasons[0], /^soma\/a [^|]*\blink\b[^|]*$/, 'that is the only reason');
    assert.equal(git('log', '-1', '--format=%G? %s', 'soma/a'), 'G feat: by the operator');
    assert.equal(git('rev-parse', 'feature'), theirs, 'only the branch of the lead moved to a signed commit');
  });
}

test('work that git can\'t sign is done all the same, and everybody is told', needsTmux, async (t) => {
  const HEAD = 'git rev-parse HEAD';
  const fleet = createFleet(t, { repo: { sign: true }, leads: { a: [[started, harness(), change('a'), completed(), { sh: HEAD }]] } });
  fs.rmSync(fleet.repo.signingKey);
  await fleet.enqueue({ id: 'a', verify_hint: 'test -f a.txt' });
  await fleet.up();
  await fleet.until('a', 'done');
  const [{ output }] = fleet.codex.log('shell').filter(({ command }) => command === HEAD);
  const { payload } = await fleet.event('WRITEBACK_OK', 'a');
  assert.deepEqual([payload.signed, payload.head, fleet.repo.git('rev-parse', 'soma/a')], [false, output.trim(), output.trim()], 'the work is as the lead left it');
  const told = { status: (await fleet.cli(['status'])).stdout, digest: (await fleet.cli(['digest'])).stdout, notification: await fleet.toast(/soma\/a/) };
  for (const [where, text] of Object.entries(told)) {
    assert.match(text, /not signed/i, where);
    t.diagnostic(`${where}: ${text.split('\n').find((line) => /not signed/i.test(line)).trim()}`);
  }
});

test('a verify command that hangs is a failure, and nothing of it survives', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { verify_timeout_s: 1 },
    leads: { a: [[started, harness(), change('a'), completed()], [change('b'), completed()]] },
  });
  await fleet.enqueue({ id: 'a', verify_hint: 'test -f b.txt || linger here' });
  await fleet.up();
  await fleet.until('a', 'done');
  assert.deepEqual(fleet.events('VERIFY').map((event) => event.payload.status), ['timeout', 'pass']);
  await fleet.ended(/linger| sandbox /);
});

test('a kill ends a check with everything that it has started', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { verify_timeout_s: 120 }, leads: { a: [goodTurn('a')] } });
  await fleet.enqueue({ id: 'a', verify_hint: `${detached('server')}; linger check` });
  await fleet.up();
  for (const name of ['server', 'check']) await fleet.lingering(name);
  await fleet.cli(['kill', 'a', 'not needed any more']);
  await fleet.until('a', 'killed');
  await fleet.ended(/linger (server|check)|codex-soma\.mjs gate/);
});

test('one task never has two checks at once, even when the first is slow to start', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { launch_grace_s: 1 }, leads: { a: [[started, harness(), { hold: 'end' }, change('a'), completed()]] } });
  // Like a test suite that needs a port for itself: a second one at the same time fails.
  await fleet.enqueue({ id: 'a', verify_hint: 'mkdir "$HOME/port" || { echo x > "$HOME/two-at-once"; exit 1; }; sleep 3; rmdir "$HOME/port"' });
  // The fleet runs on a node of its own. Once the lead is at work, it takes that node longer than launch_grace_s to start, as on
  // a Mac that is very busy or was asleep just then.
  const node = path.join(fleet.world.dir, 'node');
  fs.copyFileSync(process.execPath, node, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(node, 0o755);
  await fleet.cli(['up'], { node });
  await fleet.event('HARNESS', 'a');
  fs.rmSync(node);
  fs.writeFileSync(node, `#!/bin/sh\nsleep 1.5\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  fleet.codex.release('end');
  const row = await fleet.until('a', 'done', { timeout: 60_000 });
  assert.ok(!fs.existsSync(path.join(fleet.world.userHome, 'two-at-once')));
  assert.deepEqual([row.status, fleet.events('GATE_FAILED').length], ['done', 0]);
});

test('a check that somebody else kills is run again, and does not cost the lead its fix round', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [goodTurn('a')] } });
  const flag = `${fleet.world.dir}/second-time`;
  await fleet.enqueue({ id: 'a', verify_hint: `test -f ${flag} || linger here` });
  await fleet.up();
  await fleet.lingering('here');
  fs.writeFileSync(flag, '');
  const [sandbox] = fleet.processes(/\/codex sandbox /);
  process.kill(sandbox.pid, 'SIGKILL');
  await fleet.until('a', 'done', { timeout: 60_000 });
  assert.equal(fleet.events('GATE_FAILED').length, 0);
  await fleet.ended(/linger/);
});

test('an old verdict says nothing about newer commits', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    leads: { a: [goodTurn('a'), [change('bad'), completed()], [{ sh: 'git rm -q bad.txt && git commit -q -m "fix: remove bad"' }, completed()]] },
  });
  await fleet.enqueue({ id: 'a', verify_hint: 'sleep 1; test ! -f bad.txt' });
  await fleet.up();
  await waitFor(() => fleet.checks().length === 1, { timeout: 30_000, what: () => `the check to start\n${fleet.describe()}` });
  await fleet.cli(['down']); // nobody acts on the verdict
  await waitFor(() => JSON.parse(fs.readFileSync(fleet.file('leads/a/gate.json'), 'utf8')).pass === true, { what: 'the check to pass' });
  await fleet.cli(['kill', 'a', 'one more thing']);
  await fleet.cli(['resume', 'a', 'add the other file too']);
  await fleet.up();
  await fleet.until('a', 'done', { timeout: 60_000 });
  assert.deepEqual(fleet.events('VERIFY').map((event) => event.payload.status), ['fail', 'pass']);
  assert.equal(fleet.events('GATE_FAILED')[0].payload.round, 1, 'the rounds start again after a resume');
});

test('a check does not count a file that only lies there, because git ignores it', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    repo: { files: { 'README.md': '# fixture\n', '.gitignore': 'build/\nnode_modules/\n' } },
    settings: { setup: 'mkdir -p node_modules && echo ok > node_modules/dependency' },
    leads: {
      a: [
        [started, harness(), change('a'), { sh: 'mkdir build && echo by hand > build/result' }, completed()],
        [{ sh: 'git add -f build/result && git commit -q -m "feat: add the result"' }, completed()],
      ],
    },
  });
  await fleet.enqueue({ id: 'a', verify_hint: 'cat node_modules/dependency && cat build/result' });
  await fleet.up();
  await fleet.until('a', 'done');
  assert.deepEqual(fleet.events('VERIFY').map(({ payload }) => payload.status), ['fail', 'pass'], 'whoever takes the branch does not get that file');
  assert.equal(fleet.events('GATE_FAILED').length, 1);
});

for (const [how, end, after] of [
  ['`down --all`', async (fleet) => { await fleet.cli(['down', '--all'], { timeout: 60_000 }); }, 'done'],
  ['a crash', async (fleet) => { for (const { pid } of fleet.processes(/codex-soma\.mjs gate|linger check/)) process.kill(pid, 'SIGKILL'); }, 'done'],
  ['a kill', async (fleet) => { await fleet.cli(['kill', 'a', 'not needed any more']); }, 'killed'],
]) {
  test(`what a check has moved out of the way is back after ${how} in the middle of it`, needsTmux, async (t) => {
    const fleet = createFleet(t, {
      repo: { files: { 'README.md': '# fixture\n', '.gitignore': 'notes/\n' } }, config: { verify_timeout_s: 120 },
      leads: { a: [[started, harness(), change('a'), { sh: 'mkdir notes && echo hours of work > notes/draft.txt' }, completed()]] },
    });
    const draft = `${fleet.worktree('a')}/notes/draft.txt`;
    const isBack = () => fs.existsSync(draft) && fs.readFileSync(draft, 'utf8') === 'hours of work\n';
    await fleet.enqueue({ id: 'a', verify_hint: '[ ! -e notes ] && { [ -e "$HOME/again" ] || linger check; }' });
    await fleet.up();
    await fleet.lingering('check');
    assert.ok(!fs.existsSync(draft), 'the check does not see it');
    await end(fleet);
    if (how === '`down --all`') assert.ok(isBack(), 'nobody runs any more who could still bring it back');
    fs.writeFileSync(path.join(fleet.world.userHome, 'again'), '');
    await fleet.cli(['up']);
    await fleet.until('a', after, { timeout: 60_000 });
    await waitFor(isBack, { what: () => `the lead's file to be back\n${fleet.describe()}` });
    assert.equal(fleet.events('GATE_FAILED').length, 0);
  });
}

test('work whose repository is taken out of the settings waits for its checks, takes no slot, and is checked when it is back', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { max_leads: 1 }, leads: { a: [[started, harness(), change('a'), { hold: 'end' }, completed()]], b: [goodTurn('b')] } });
  const { repo, file } = fleet;
  const settings = JSON.parse(fs.readFileSync(file('codex-soma.json'), 'utf8'));
  const { app } = settings.repos;
  const configure = (repos) => { fs.writeFileSync(file('new.json'), JSON.stringify({ ...settings, repos })); fs.renameSync(file('new.json'), file('codex-soma.json')); };
  configure({ app, other: { ...app } });
  await fleet.enqueue('a', { id: 'b', repo: 'other' });
  await fleet.up();
  await fleet.event('HARNESS', 'a');
  configure({ other: { ...app } });
  await sleep(500); // two ticks
  fleet.codex.release('end');
  await fleet.until('b', 'done'); // the only slot is free for it
  assert.equal(fleet.row('a').status, 'completing', 'it is neither checked without limits nor given up');
  assert.equal(fleet.checks().length, 1, 'only that of b');
  const status = (await fleet.cli(['status'])).stdout.split('\n').find((line) => line.startsWith('a '));
  const digest = (await fleet.cli(['digest'])).stdout;
  assert.match(status, /settings/, status);
  assert.match(digest, /^## Needs you\n[^#]*\*\*a\*\*[^#]*no longer in the settings/m);
  configure({ app, other: { ...app } });
  await fleet.until('a', 'done');
  assert.equal(repo.git('log', '-1', '--format=%s', 'soma/a'), 'feat: add a');
});

test('files that the verify command makes are not held against the lead', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), change('a'), completed()], [change('b'), completed()]] } });
  await fleet.enqueue({ id: 'a', verify_hint: 'mkdir -p out && date > out/report.txt; test -f b.txt' });
  await fleet.up();
  await fleet.until('a', 'done');
  assert.ok(fs.existsSync(`${fleet.worktree('a')}/out/report.txt`));
  assert.equal(fleet.events('GATE_FAILED').length, 1);
});

test('the verify command comes from the task, else from the lead, else there is none', needsTmux, async (t) => {
  const turn = (id, payload) => [started, harness(payload), change(id), completed()];
  const fleet = createFleet(t, {
    config: { max_leads: 3 },
    leads: {
      task: [turn('task', { verify_command: 'false' })],
      lead: [turn('lead', { verify_command: 'test -f lead.txt' })],
      none: [turn('none')],
    },
  });
  await fleet.enqueue({ id: 'task', verify_hint: 'test -f task.txt' }, { id: 'lead', verify_hint: undefined }, { id: 'none', verify_hint: undefined });
  await fleet.up();
  for (const [id, status, source] of [['task', 'pass', 'task'], ['lead', 'pass', 'lead'], ['none', 'none', 'none']]) {
    await fleet.until(id, 'done');
    assert.partialDeepStrictEqual(fleet.events('VERIFY', id)[0].payload, { status, source });
    assert.partialDeepStrictEqual(fleet.events('WRITEBACK_OK', id)[0].payload, { verify: status, verify_source: source });
  }
  const { stdout } = await fleet.cli(['digest']);
  const [about] = stdout.split('\n').filter((line) => line.includes('soma/lead') || line.includes('lead-proposed'));
  assert.ok(about && stdout.includes('lead-proposed check'), 'the digest says who chose the check');
});

test('trailers are allowed when forbid_trailers is off', needsTmux, async (t) => {
  const fleet = createFleet(t, { config: { forbid_trailers: false }, leads: { a: [[started, harness(), change('a', `feat: a\n\n${TRAILER}`), completed()]] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
});

test('a key that only the ssh agent has signs as well, and no lead ever sees the agent', needsTmux, async (t) => {
  const PRINT = 'echo "agent: ${SSH_AUTH_SOCK:-none}"';
  const fleet = createFleet(t, { repo: { sign: true }, leads: { a: [[{ sh: PRINT }, started, harness(), change('a'), completed()]] } });
  const { world, repo } = fleet;
  const socket = `/tmp/cslt-${process.pid}.agent`; // a longer path can't be a socket
  const agent = spawn('ssh-agent', ['-D', '-a', socket], { env: world.env, stdio: 'ignore' });
  t.after(() => { agent.kill(); fs.rmSync(socket, { force: true }); });
  await waitFor(() => fs.existsSync(socket), { what: 'the agent' });
  world.env.SSH_AUTH_SOCK = socket;
  const added = spawnSync('ssh-add', ['-q', repo.signingKey], { env: world.env, encoding: 'utf8' });
  assert.equal(added.status, 0, added.stderr);
  fs.rmSync(repo.signingKey);
  repo.git('config', 'user.signingkey', `${repo.signingKey}.pub`);
  await fleet.enqueue('a');
  await fleet.up();
  const row = await fleet.until('a', 'done');
  assert.equal(repo.git('log', '-1', '--format=%G? %s', 'soma/a'), 'G feat: add a', row.gate_result.facts.sign_error);
  assert.equal(fleet.codex.log('shell').find(({ command }) => command === PRINT).output.trim(), 'agent: none');
});

test('commits that a lead merges from a remote branch stay as they are, and are not held against it', needsTmux, async (t) => {
  const fleet = createFleet(t, { repo: { sign: true }, leads: { a: [[started, harness(), change('a'), { sh: 'git merge -q --no-edit origin/main' }, change('b'), completed()]] } });
  const { git, head } = fleet.repo;
  const theirs = git('commit-tree', `${head}^{tree}`, '-p', head, '-m', `feat: by somebody else\n\n${TRAILER}`); // not signed either
  git('update-ref', 'refs/remotes/origin/main', theirs);
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  assert.equal(fleet.events('GATE_FAILED').length, 0);
  const log = git('log', '--format=%G? %H %s', `${head}..soma/a`).split('\n');
  assert.ok(log.includes(`N ${theirs} feat: by somebody else`), 'the very same commit, not a signed copy');
  assert.equal(log.filter((line) => line.startsWith('G ')).length, 3, log.join('\n'));
  assert.equal(log.length, 4);
});

test('trailers that were on the base branch already are not the lead\'s', needsTmux, async (t) => {
  const fleet = createFleet(t, { leads: { a: [[started, harness(), change('a'), completed()]] } });
  fleet.repo.head = fleet.repo.commit({ 'old.txt': 'old\n' }, `feat: old\n\n${TRAILER}`);
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
});
