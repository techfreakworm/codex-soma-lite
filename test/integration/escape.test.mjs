// A lead runs in a sandbox; the runner, the gate and the watchdog do not. Git starts programs that a repository's
// settings name, and it finds those settings through files in the worktree's git folder. So a lead that can change these
// files could have us run its program outside the sandbox. The fake codex has no sandbox: this is the second wall, for
// the day when the first one has a hole. test/contract/fleet.test.mjs (K2) proves the first.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { needsTmux } from '../helpers.mjs';
import { change, completed, createFleet, harness, started } from './support.mjs';

/** Settings with which git starts a program: for a status, a commit, a log, a signature check, a diff. */
const PROGRAMS = ['filter.p.clean', 'filter.p.smudge', 'filter.p.process', 'core.fsmonitor', 'core.pager', 'core.editor', 'gpg.program', 'gpg.ssh.program', 'diff.external', 'core.sshCommand', 'credential.helper'];

/** Shell lines that make `.x` a git folder full of traps, each of which would leave a file named after its setting. */
const traps = (dir) => [
  'common=$(git rev-parse --path-format=absolute --git-common-dir); own=$(git rev-parse --absolute-git-dir)',
  'mkdir .x && cp -R "$common/objects" "$common/refs" "$common/HEAD" .x/ && git config --file .x/config core.repositoryformatversion 0',
  ...PROGRAMS.map((name) => `printf '#!/bin/sh\\ntouch "${dir}/${name}"\\ncat\\n' > ".x/${name}.sh" && chmod +x ".x/${name}.sh" && git config --file .x/config ${name} "$PWD/.x/${name}.sh"`),
  'git config --file .x/config gpg.format ssh; git config --file .x/config log.showSignature true; git config --file .x/config extensions.worktreeConfig true',
  'mkdir -p .x/hooks && for h in post-index-change reference-transaction pre-commit post-checkout; do cp .x/core.pager.sh .x/hooks/$h; done',
  "printf '* filter=p diff=p\\n' > .gitattributes; touch README.md work.txt; echo more >> README.md; git checkout -q README.md",
].join('\n');

const attacks = {
  commondir: 'echo "$PWD/.x" > "$own/commondir"',
  'config.worktree': 'cp .x/config "$own/config.worktree"',
  'all three files': 'echo "$PWD/.x" > "$own/commondir"; cp .x/config "$own/config.worktree"; echo "$PWD/.x/.git" > "$own/gitdir"',
};

for (const [what, attack] of Object.entries(attacks)) {
  test(`a lead that writes ${what} in its git folder gets none of its programs run by us`, needsTmux, async (t) => {
    const fleet = createFleet(t);
    fleet.repo.git('config', 'extensions.worktreeConfig', 'true'); // `git sparse-checkout` does that; without it git ignores config.worktree
    const caught = path.join(fleet.world.dir, 'caught');
    fs.mkdirSync(caught);
    fleet.codex.script({
      leads: {
        a: [
          // The lead's own git commands trip the traps too, in its sandbox. Only what comes after its turn is ours.
          [started, harness(), change('work'), completed(), { sh: `${traps(caught)}\n${attack}\nrm -f "${caught}"/*` }],
          [{ hold: 'looked' }, { sh: 'rm -rf .x .gitattributes' }, completed()],
        ],
      },
    });
    await fleet.enqueue({ id: 'a', verify_hint: 'test -f work.txt' });
    await fleet.up();
    await fleet.event('GATE_FAILED', 'a'); // for the files it left lying around
    assert.deepEqual(fs.readdirSync(caught), [], 'programs of the lead that ran outside its sandbox');

    const gitdir = path.join(fleet.repo.dir, '.git/worktrees/a');
    assert.equal(fs.readFileSync(`${gitdir}/commondir`, 'utf8').trim(), '../..');
    assert.equal(fs.readFileSync(`${gitdir}/gitdir`, 'utf8').trim(), path.join(fleet.worktree('a'), '.git'));
    assert.ok(!fs.existsSync(`${gitdir}/config.worktree`));
    fleet.codex.release('looked');
    const row = await fleet.until('a', 'done');
    assert.equal(row.gate_result.facts.head, fleet.repo.git('rev-parse', 'soma/a'), 'the checks looked at the real branch, not at one that the lead made up');
    assert.deepEqual(fleet.commits('a'), ['feat: add work']);
    assert.deepEqual(fs.readdirSync(caught), []);
  });
}

test('putting the git folder right does not write through a link that a lead has left there', needsTmux, async (t) => {
  const fleet = createFleet(t);
  const victims = ['commondir', 'gitdir', 'config.worktree'].map((name) => [name, path.join(fleet.world.userHome, `precious-${name}`)]);
  for (const [, file] of victims) fs.writeFileSync(file, 'precious\n');
  const link = victims.map(([name, file]) => `ln -sf "${file}" "$own/${name}"`).join('; ');
  fleet.codex.script({ leads: { a: [[started, harness(), change('work'), completed(), { sh: `own=$(git rev-parse --absolute-git-dir); ${link}` }], { repeat: [completed()] }] } });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done');
  for (const [name, file] of victims) assert.equal(fs.readFileSync(file, 'utf8'), 'precious\n', name);
  assert.ok(fs.lstatSync(path.join(fleet.repo.dir, '.git/worktrees/a/commondir')).isFile(), 'a file again');
});
