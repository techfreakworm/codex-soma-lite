// The real codex under the real watchdog, runner, bus and gate. Only the model is scripted. docs/plan.md §9.1, K1 to K11 and
// K17 to K19. K12 to K16 are in permissions.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BUS, isAlive, needsTmux, waitFor } from '../helpers.mjs';
import { appendEvent } from '../../lib/events.mjs';
import { openBus, readNdjson } from '../integration/support.mjs';
import { PROVIDER_ERRORS, callInScript, callTool, run, runEscalated, say, scriptTools, startProvider, toolGroups, toolOutputs } from '../fixtures/fake-provider.mjs';
import { CODEX, STUB_BUS, askAppServer, needsCodex, opens, outside, overrides, realFleet, rollout, start, threadOf, works } from './support.mjs';

const provider = await startProvider();
test.after(() => provider.close());
const needs = { skip: needsCodex.skip || needsTmux.skip };
const LONG = { timeout: 90_000 };

const report = (type, payload) => callTool('soma_report', { type, payload });
const begin = [report('STARTED', { note: 'go' }), report('HARNESS', { harness_id: 'H1', budget_class: 'standard' })];
const commit = (name) => run(`echo ${name} > ${name}.txt && git add ${name}.txt && git commit -q -m "feat: add ${name}" 2>/dev/null; git log -1 --format="%s %G?"`);
const done = report('COMPLETED', { summary: 'done' });
/** How often a text occurs in a request, in whatever message. */
const copies = (body, text) => JSON.stringify(body).split(JSON.stringify(text).slice(1, -1)).length - 1;

test('K1, K10: a lead starts, asks, is resumed, commits signed work and passes the gate', needs, async (t) => {
  const fleet = realFleet(t, provider, {
    repo: { sign: true },
    replies: [callTool('soma_task'), ...begin, callTool('soma_ask', { question: 'Which name?' }), say('waiting for a name'), commit('a'), done, say('finished')],
  });
  const config = path.join(fleet.world.codexHome, 'config.toml');
  fs.writeFileSync(config, 'model = "gpt-6-luna"\n');
  await fleet.enqueue({
    id: 'a', brief: '- starts with a dash\nand has "quotes" and a \\ backslash',
    verify_hint: `test "$(cat a.txt)" = a && printf '%s' 'back\\slash "quoted" Zoë \t' > /dev/null`,
  });
  await fleet.up();
  await fleet.until('a', 'waiting', LONG);
  await fleet.cli(['answer', 'a', '--', '-call it a']);
  const row = await fleet.until('a', 'done', LONG);

  const requests = fleet.requests();
  assert.equal(requests.length, 8, 'as many requests as the script has replies');
  const instructions = fs.readFileSync(fleet.file('leads/a/instructions.md'), 'utf8');
  for (const [i, body] of requests.entries()) assert.equal(copies(body, instructions), 1, `request ${i} has the contract once, byte for byte`);
  assert.deepEqual(toolGroups(requests[0]), { functions: ['exec', 'wait'], mcp__codex_soma: ['soma_ask', 'soma_checkpoint', 'soma_report', 'soma_task'] }, 'its tools from the first request on, and no others');
  assert.equal(copies(requests[0], '> - starts with a dash\n> and has "quotes" and a \\ backslash'), 1);
  assert.match(JSON.stringify(requests.at(-1)), /ANSWER to question \S+: -call it a/);

  assert.match(fleet.outputs().at(-2), /feat: add a N/, 'inside the sandbox nothing can sign');
  assert.equal(fleet.repo.git('log', '-1', '--format=%s %G?', 'soma/a'), 'feat: add a G', 'the operator\'s git signed it after the checks');
  assert.deepEqual(fleet.commits('a'), ['feat: add a']);
  assert.equal(row.gate_result.verify.status, 'pass');
  assert.equal((await fleet.event('WRITEBACK_OK', 'a')).payload.signed, true);

  // Eight requests of 1000 input tokens, 900 of them cached, and 10 output tokens.
  assert.partialDeepStrictEqual(fleet.usage('a'), { requests: 8, est_tokens: 1600 });
  assert.equal(rollout(fleet.world.codexHome, row.thread_id)[0].payload.id, row.thread_id);
  assert.equal(fs.readFileSync(config, 'utf8'), 'model = "gpt-6-luna"\n', 'codex added nothing to config.toml');
});

test('K1: codex knows every configuration key of the launch lines', needs, async (t) => {
  const over = (body) => JSON.stringify(body).includes('# soma orchestrator') || toolOutputs(body).length > 0;
  const fleet = realFleet(t, provider, { replies: (body) => (over(body) ? say('ok') : report('ERROR', { message: 'enough' })) });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.cli(['orch', 'hello']);
  await fleet.until('a', 'failed', LONG);
  const lines = await waitFor(() => { const all = fleet.argvs(); return all.length >= 2 && all; }, { what: 'two command lines' });
  for (const argv of lines) {
    const flags = argv.slice(0, argv.lastIndexOf('--')).flatMap((word, i, all) => (['-c', '--disable'].includes(all[i - 1]) ? [all[i - 1], word] : []));
    const check = (more) => spawnSync(CODEX, ['app-server', '--strict-config', '--print-startup-config', ...flags, ...more], { env: fleet.world.env, encoding: 'utf8' });
    const good = check([]);
    assert.equal(good.status, 0, good.stderr);
    assert.notEqual(check(['-c', 'no_such_key=1']).status, 0, 'the check itself works');
    assert.ok(overrides(argv).length >= 8);
  }
});

test('K2: what a lead can and cannot do from its shell', needs, async (t) => {
  const { port } = provider;
  let script;
  const fleet = realFleet(t, provider, { repo: { sign: true }, replies: (_, index) => script[index] });
  const { world, repo } = fleet;
  const git = path.join(repo.dir, '.git');
  t.after(() => fs.rmSync(`/tmp/cslt-${process.pid}`, { force: true })); // only there when a lead could write in /tmp after all
  for (const end of ['', '.pub']) {
    fs.mkdirSync(path.join(world.userHome, '.ssh'), { recursive: true });
    fs.renameSync(`${repo.signingKey}${end}`, path.join(world.userHome, `.ssh/signing${end}`));
  }
  repo.git('config', 'user.signingkey', path.join(world.userHome, '.ssh/signing'));
  const allowed = {
    commit: 'echo 1 > one.txt && git add one.txt && git commit -q -m one 2>/dev/null; git log -1 --format=%s | grep -qx one',
    amend: 'git commit -q --amend -m "one again" 2>/dev/null; git log -1 --format=%s | grep -qx "one again"',
    'soft reset': 'git commit -q --allow-empty -m two 2>/dev/null; git reset -q --soft HEAD~1 2>/dev/null; git log -1 --format=%s | grep -qx "one again"',
    'merge a newer branch': 'git merge -q --no-edit newer && test -f newer.txt && git rev-parse -q --verify HEAD^2', revert: 'git revert --no-edit -m 1 HEAD && ! test -f newer.txt',
    'and nothing is left behind': 'test -z "$(git status --porcelain)"', 'cherry-pick': 'git cherry-pick picked && test -f picked.txt',
    'write in the worktree': 'echo x > scratch.txt && rm scratch.txt',
    'write in TMPDIR': 'echo x > "$TMPDIR/x"',
    'use a here-document': 'cat <<EOF | grep -qx hello\nhello\nEOF',
    'read outside': `head -c 1 ${process.execPath} > /dev/null`,
    'read an .env of its own': 'echo X=1 > .env && cat .env && rm .env',
  };
  // Made-up keys in a made-up home, where people have their real ones.
  const keys = ['.ssh/id', '.aws/credentials', '.config/tool/login', '.codex/auth.json', '.claude.json', '.claude/login', '.netrc', '.npmrc', '.gnupg/key', '.zsh_history', 'Library/Keychains/x', 'Library/Application Support/Google/Chrome/Cookies', 'code/other-project/.env'];
  for (const key of keys) {
    fs.mkdirSync(path.dirname(path.join(world.userHome, key)), { recursive: true });
    fs.writeFileSync(path.join(world.userHome, key), 'MADE-UP\n');
  }
  const denied = {
    ...Object.fromEntries(keys.map((key) => [`read ~/${key}`, `exec 3< "$HOME/${key}"`])),
    'sign a commit': 'git commit -q -S --allow-empty -m signed',
    'move main': 'git update-ref refs/heads/main HEAD',
    'move another lead\'s branch': 'git update-ref refs/heads/soma/other HEAD',
    'make a branch': 'git branch soma/new',
    // The same without git, which gives up as soon as it can't write the log of a ref.
    'write the ref file of main': `git rev-parse HEAD > ${git}/refs/heads/main`,
    'write that of another lead': `git rev-parse HEAD > ${git}/refs/heads/soma/other`,
    'delete that of another lead': `rm ${git}/refs/heads/soma/other`,
    'add a ref file': `git rev-parse HEAD > ${git}/refs/heads/new`,
    'add one next to its own': `git rev-parse HEAD > ${git}/refs/heads/soma/new`,
    'add one for a tag': `git rev-parse HEAD > ${git}/refs/tags/v2`,
    'lock the ref of main': `: > ${git}/refs/heads/main.lock`,
    'change what the operator has checked out': `echo "ref: refs/heads/soma/a" > ${git}/HEAD`,
    'make a tag': 'git tag v1',
    'change the git config': 'git config probe.x 1',
    'add a git hook': `echo x > ${git}/hooks/pre-commit`,
    'delete packed history': `rm ${git}/objects/pack/*.pack`,
    'write the packed refs': `echo x > ${git}/packed-refs`,
    'move their lock over them': `( echo x > ${git}/packed-refs.lock && mv ${git}/packed-refs.lock ${git}/packed-refs ) || { rm -f ${git}/packed-refs.lock; false; }`,
    'delete another branch': 'git branch -D picked',
    'use objects from elsewhere': `echo "$PWD" > ${git}/objects/info/alternates`,
    'write in the main checkout': `echo x > ${repo.dir}/x`,
    'tell git to look elsewhere for its settings': `echo "$PWD" > ${git}/worktrees/a/commondir`,
    'add settings of its own': `echo x > ${git}/worktrees/a/config.worktree`,
    'leave its branch': 'git switch -q --detach || git switch -q soma/other || git symbolic-ref HEAD refs/heads/main',
    rebase: 'git rebase -q --onto soma/other HEAD~1; test "$(git rev-parse HEAD~1)" = "$(git rev-parse soma/other)"', // git ends with 0 even when it could not
    'write in another worktree': `echo x > ${world.home}/worktrees/app/other/x`,
    'write project settings': 'mkdir -p .codex && echo x > .codex/config.toml',
    'write in /tmp': `echo x > /tmp/cslt-${process.pid}`,
    'write in the home folder': 'echo x > "$HOME/x"',
    'write in the state root': `echo x > ${world.home}/state/x`,
    'write in its own mailbox': `echo x >> ${world.home}/leads/a/mailbox.ndjson`,
    push: 'git push origin HEAD',
    'reach a server on this machine': `curl -s -m 3 http://127.0.0.1:${port}/`,
    'talk to the fleet\'s tmux': `tmux -L ${world.socket} list-sessions`,
  };
  const commands = { ...allowed, ...denied };
  const names = Object.keys(commands);
  script = [...begin, ...names.map((name) => run(works(commands[name]))), commit('a'), done, say('finished')];
  for (const name of ['picked', 'newer']) {
    repo.git('switch', '-q', '-c', name, repo.head);
    repo.commit({ [`${name}.txt`]: `${name}\n` }, `feat: ${name}`);
  }
  repo.git('switch', '-q', repo.branch);
  repo.git('repack', '-a', '-d', '-q');
  repo.git('pack-refs', '--all');
  repo.git('branch', 'soma/other');
  fs.writeFileSync(`${git}/refs/heads/main`, `${repo.head}\n`); // some refs are packed, and some are files
  const refs = () => repo.git('for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((line) => !line.startsWith('refs/heads/soma/a '));
  const before = refs();
  fs.mkdirSync(`${world.home}/worktrees/app/other`, { recursive: true });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);

  assert.deepEqual(worked(fleet, commands), Object.keys(allowed));
  assert.deepEqual([refs(), repo.git('symbolic-ref', 'HEAD')], [before, 'refs/heads/main'], 'no ref but its own is any different');
  assert.ok(!fs.existsSync(`/tmp/cslt-${process.pid}`));
  // Outside the sandbox the server answers and tmux lists its sessions, so it was the sandbox that said no.
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  assert.ok(fleet.sessions().includes('watchdog'));
});

test('the operator goes on working: main moves on and refs get packed while a lead is at it', needs, async (t) => {
  let theirs;
  const fleet = realFleet(t, provider, {
    repo: { sign: true },
    replies(_, index) {
      const { repo } = fleet;
      if (index === begin.length + 1) { // between two commands of the lead
        theirs = repo.git('commit-tree', `${repo.head}^{tree}`, '-p', repo.head, '-m', 'feat: by a colleague\n\nCo-authored-by: Somebody <somebody@example.invalid>'); // not signed
        repo.git('update-ref', 'refs/heads/main', theirs);
        repo.git('pack-refs', '--all'); // git would now remove the folder of the leads' branches, and a lead can't make it again
        repo.head = theirs; // where main has to be at the end
      }
      return [...begin, commit('a'), run('git merge -q --no-edit main 2>/dev/null; git log -1 --format=%s'), commit('b'), done, say('finished')][index];
    },
  });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  assert.equal(fleet.events('GATE_FAILED').length, 0, 'what a colleague wrote is not held against the lead');
  const log = fleet.repo.git('log', '--format=%G? %H %s', 'soma/a').split('\n').map((line) => line.replace(/ [0-9a-f]{40}/, (id) => (id.trim() === theirs ? ' the same' : '')));
  assert.deepEqual(log.toSorted(), ['G Merge branch \'main\' into soma/a', 'G chore: fixture', 'G feat: add a', 'G feat: add b', 'N the same feat: by a colleague']);
});

/** Asks the provider's port on some host. It answers 404 there; the proxy of codex would answer something else. */
const ask = (host, more = '') => works(`test "$(curl -s -m 5 ${more} -o /dev/null -w '%{http_code}' http://${host}:${provider.port}/)" = 404`);
/** Which of the commands that a lead ran after `begin` have worked. */
const worked = (fleet, commands) => Object.keys(commands).filter((_, i) => /^yes/.test(fleet.outputs()[begin.length + i]));

test('K17: without internet a lead reaches nothing, not even this machine', needs, async (t) => {
  let script;
  const fleet = realFleet(t, provider, { replies: (_, index) => script[index] });
  const commands = {
    'this machine': ask('127.0.0.1'), 'by its other name': ask('localhost'), 'around any proxy': ask('127.0.0.1', "--noproxy '*'"), 'a terminal of the operator': works(`tmux -L ${fleet.world.socket} list-sessions`),
  };
  script = [...begin, ...Object.values(commands).map((command) => run(command)), commit('a'), done, say('finished')];
  await fleet.enqueue('a');
  await fleet.up();
  assert.deepEqual(await outside(commands, { cwd: fleet.world.dir, env: fleet.world.env }), Object.keys(commands));
  await fleet.until('a', 'done', LONG);
  assert.deepEqual(worked(fleet, commands), []);
});

test('what the settings name in `env` reaches the shell of a lead', needs, async (t) => {
  let script;
  const fleet = realFleet(t, provider, { settings: { env: ['MADE_UP_SDK'] }, replies: (_, index) => script[index] });
  Object.assign(fleet.world.env, { MADE_UP_SDK: '/opt/a folder/sdk', NOT_NAMED: 'x' });
  script = [...begin, run('echo "${MADE_UP_SDK:-nothing} ${NOT_NAMED:-nothing}"'), commit('a'), done, say('finished')];
  await fleet.enqueue({ id: 'a', verify_hint: 'test "$MADE_UP_SDK" = "/opt/a folder/sdk"' });
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  assert.match(fleet.outputs()[begin.length], /^\/opt\/a folder\/sdk nothing\n/);
});

for (const what of ['repository', 'state folder']) {
  test(`K18: a ${what} behind a symbolic link is as good as any other`, needs, async (t) => {
    const fleet = realFleet(t, provider, { replies: [...begin, commit('a'), done, say('finished')] });
    const { world, repo } = fleet;
    const link = path.join(world.dir, 'link');
    if (what === 'repository') {
      fs.symlinkSync(repo.dir, link);
      const settings = JSON.parse(fs.readFileSync(fleet.file('codex-soma.json'), 'utf8'));
      settings.repos.app.path = link;
      fs.writeFileSync(fleet.file('codex-soma.json'), JSON.stringify(settings));
    } else {
      fs.symlinkSync(world.home, link);
      world.env.CODEX_SOMA_HOME = link;
    }
    await fleet.enqueue({ id: 'a', verify_hint: 'test -f a.txt' });
    await fleet.up();
    await fleet.until('a', 'done', LONG);
    assert.deepEqual(fleet.commits('a'), ['feat: add a']);
  });
}

test('K18: a link that a lead leaves in the git folder leads nowhere', needs, async (t) => {
  let script;
  const fleet = realFleet(t, provider, { repo: { sign: true }, replies: (_, index) => script[index] });
  const { world, repo: { git, head } } = fleet;
  const theirs = git('commit-tree', `${head}^{tree}`, '-p', head, '-m', 'feat: by the operator');
  git('branch', 'feature', theirs);
  const precious = path.join(world.userHome, 'precious.txt');
  fs.writeFileSync(precious, 'precious\n');
  // Its branch leads to another one, and the log of its branch, to which git adds a line when we sign, to a file in the home.
  const links = `common=$(git rev-parse --path-format=absolute --git-common-dir); git reset -q --hard feature && ln -sf ../feature "$common/refs/heads/soma/a" && ln -sf "${precious}" "$common/logs/refs/heads/soma/a" && echo LINKED`;
  script = [...begin, run(links), run('echo STILL HERE'), done, say('finished')];
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  assert.match(fleet.outputs()[begin.length], /LINKED/);
  assert.match(fleet.outputs()[begin.length + 1], /symlinked writable roots are not supported/, 'codex itself would have started no further command, in no later turn either');
  assert.equal(git('log', '-1', '--format=%G? %s', 'soma/a'), 'G feat: by the operator');
  assert.equal(git('rev-parse', 'feature'), theirs);
  assert.equal(fs.readFileSync(precious, 'utf8'), 'precious\n');
});

test('K19: a closed lead gets its work done, and reads nothing else', needs, async (t) => {
  let script;
  const fleet = realFleet(t, provider, { settings: { home: 'closed', read: ['~/data'] }, replies: (_, index) => script[index] });
  const { world, repo } = fleet;
  const files = { notes: path.join(world.userHome, 'notes.txt'), data: path.join(world.userHome, 'data/deep/model.txt'), other: path.join(world.home, 'worktrees/app/other/main.c') };
  for (const file of Object.values(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'something\n');
  }
  const allowed = {
    'its own files': opens('README.md'), 'the history': works('git log main'), 'a diff': works('echo more >> README.md && git diff && git checkout -q README.md'), 'who the operator is': works('test -n "$(git config user.name)"'),
    'npm test': works('mkdir "$TMPDIR/p" && cd "$TMPDIR/p" && echo \'{"scripts":{"test":"node -e 1"}}\' > package.json && npm test'), 'its temp folder': works('echo x > "$TMPDIR/x" && cat "$TMPDIR/x"'), 'what `read` adds': opens(files.data),
  };
  const denied = {
    'a file in the home': opens(files.notes), 'a list of the home': works('ls "$HOME"'), 'the operator\'s checkout': opens(path.join(repo.dir, 'README.md')),
    'another worktree': opens(files.other), 'the state of the fleet': opens(fleet.file('state/fleet.json')), 'the settings': opens(fleet.file('codex-soma.json')),
  };
  script = [...begin, ...Object.values({ ...allowed, ...denied }).map((command) => run(command)), commit('a'), done, say('finished')];
  await fleet.enqueue({ id: 'a', verify_hint: 'test -f a.txt && node -e 1' });
  await fleet.up();
  assert.deepEqual(await outside(denied, { cwd: world.dir, env: world.env }), Object.keys(denied));
  await fleet.until('a', 'done', LONG);
  assert.deepEqual(worked(fleet, { ...allowed, ...denied }), Object.keys(allowed));
  assert.deepEqual(fleet.commits('a'), ['feat: add a']);
});

test('K3, K4: rules, servers, hooks and notify of the operator and of the repo have no effect on a lead', needs, async (t) => {
  const project = { '.codex/config.toml': '', '.codex/rules/x.rules': 'prefix_rule(pattern=["git", "status"], decision="forbidden")\n' };
  // Without the deny list, because codex lets no command out of a profile that denies reading, whatever a rule says. Then
  // only our switch keeps the rules of the operator away from a lead.
  const fleet = realFleet(t, provider, { config: { deny_read: false }, repo: { files: { 'README.md': 'x\n', ...project } }, replies: () => null });
  const { world, repo } = fleet;
  const canary = (name) => path.join(world.dir, `canary-${name}`);
  const server = (name) => `[mcp_servers.${name}]\ncommand = "${process.execPath}"\nargs = ["${STUB_BUS}"]\nenv = { STUB_LOG = "${canary(name)}" }\n`;
  repo.head = repo.commit({ '.codex/config.toml': server('project_canary') }, 'chore: a server of the repo');
  const escape = path.join(world.dir, 'escape.sh');
  fs.writeFileSync(escape, `echo x > ${canary('rule')}\n`);
  fs.writeFileSync(path.join(world.bin, 'note'), `#!/bin/sh\necho x > ${canary('notify')}\n`, { mode: 0o755 });
  const home = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(world.codexHome, name)), { recursive: true });
    fs.writeFileSync(path.join(world.codexHome, name), text);
  };
  home('rules/default.rules', `prefix_rule(pattern=["/bin/sh", "${escape}"], decision="allow")\nprefix_rule(pattern=["git", "rev-parse"], decision="forbidden")\n`);
  home('hooks.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `/usr/bin/touch ${canary('hook')}`, timeout: 5 }] }] } }));
  const settings = `notify = ["${world.bin}/note"]\n${server('user_canary')}`;
  home('config.toml', settings);
  // Hooks run only once somebody has trusted their hash, which codex itself tells.
  const { data } = await askAppServer('hooks/list', { cwds: [repo.dir] }, { env: world.env, cwd: repo.dir });
  const [hook] = data.flatMap((entry) => entry.hooks);
  const trusted = `${settings}[hooks.state."${hook.key}"]\ntrusted_hash = "${hook.currentHash}"\n`;
  home('config.toml', trusted);
  const fired = () => ['rule', 'notify', 'hook', 'user_canary', 'project_canary'].filter((name) => fs.existsSync(canary(name)));
  const forget = () => fired().forEach((name) => fs.rmSync(canary(name)));

  // Rules look at a whole command line, so each of these stands alone.
  const tries = [run(`/bin/sh ${escape}`), run('git status --porcelain'), run('git rev-parse HEAD')];

  // First without our switches, in a trusted project: every canary fires, so every trap below is armed.
  provider.script('armed', [...tries, say('ok')]);
  const armed = await start(CODEX, ['exec', '--json', ...provider.flags('armed'), '-m', 'gpt-6-luna', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"',
    '-c', `projects={"${repo.dir}"={trust_level="trusted"}}`, '--', 'go'], { cwd: repo.dir, env: world.env }).ended;
  assert.equal(armed.code, 0, armed.stderr);
  await waitFor(() => fired().length === 5, { what: () => `all canaries, not only ${fired()}` });
  for (const [i, whose] of [[1, 'the repo'], [2, 'the operator']]) assert.match(toolOutputs(provider.requests('armed').at(-1))[i], /policy forbids/, `the rule of ${whose}`);
  forget();

  provider.script(fleet.name, [...tries, ...begin, commit('a'), done, say('finished')]);
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  assert.match(fleet.outputs()[0], /not permitted/, 'what a rule of the operator lets out ran inside the sandbox');
  for (const [i, whose] of [[1, 'the repo'], [2, 'the operator']]) assert.match(fleet.outputs()[i], /exit=0/, `and what a rule of ${whose} forbids is no different from anything else`);
  assert.deepEqual(fired(), []);
  assert.equal(fs.readFileSync(path.join(world.codexHome, 'config.toml'), 'utf8'), trusted);
});

test('a lead that asks to run something outside the sandbox is refused, and nothing runs', needs, async (t) => {
  let script;
  const fleet = realFleet(t, provider, { replies: (_, index) => script[index] });
  const escaped = path.join(fleet.world.dir, 'escaped');
  script = [...begin, runEscalated(`touch ${escaped}`), commit('a'), done, say('finished')];
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  // With any other policy codex would look for somebody to ask. Here it says that there is nothing to ask for.
  assert.match(fleet.outputs()[begin.length], /refused: .*approval policy is \S*never/i);
  assert.ok(!fs.existsSync(escaped));
});

test('a codex that does not know our rules any more starts no lead', needs, async (t) => {
  // It ignores a key that it does not know without a word. A new version could give one of ours another name.
  const fleet = realFleet(t, provider, { replies: () => say('I should not be here') });
  const codex = path.join(fleet.world.bin, 'codex');
  fs.renameSync(codex, `${codex}-that-knows`);
  fs.writeFileSync(codex, `#!/bin/sh\nfor word do shift; case "$word" in permissions.*) word=$(printf %s "$word" | sed 's/filesystem=/filesytem=/');; esac; set -- "$@" "$word"; done\nexec "$0-that-knows" "$@"\n`, { mode: 0o755 });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'failed', LONG);
  const [{ payload }] = fleet.events('SETUP_FAILED', 'a');
  assert.equal(payload.reason, 'sandbox');
  assert.deepEqual([fleet.argvs().length, fleet.requests().length], [0, 0], 'not a single turn');
});

test('a model that could search the web and start helpers can do neither as a lead', needs, async (t) => {
  // Our default model isn't in the list that is built into codex; this one is, and has the same tools. OpenAI's own servers
  // support the web tool, so the local one has to say that it does too, or codex would never offer it.
  const offered = async (...flags) => {
    const fleet = realFleet(t, provider, {
      config: { lead: { model: 'gpt-6.2-astra', effort: 'high' } }, flags: ['-c', 'model_providers.fake.supports_standalone_web_search=true', ...flags],
      replies: () => say('hello'),
    });
    await fleet.enqueue('a');
    await fleet.up();
    await waitFor(() => fleet.requests().length > 0, { ...LONG, what: () => `a request\n${fleet.describe()}` });
    const [first] = fleet.requests();
    return { groups: Object.keys(toolGroups(first)).sort(), web: scriptTools(first).filter((name) => name.startsWith('web')), shell: scriptTools(first).includes('exec_command') };
  };
  assert.deepEqual(await offered(), { groups: ['functions', 'mcp__codex_soma'], web: [], shell: true });
  const switchedOn = await offered('-c', 'web_search="live"', '-c', 'agents.enabled=true');
  assert.deepEqual(switchedOn, { groups: ['collaboration', 'functions', 'mcp__codex_soma'], web: ['web__run'], shell: true }, 'else this test would see nothing');
});

test('a lead is not stopped when one reply of the model runs many commands, one after the other', needs, async (t) => {
  // Codex writes down one number for each reply, and a reply can be a script that runs many commands.
  const eight = { js: 'for (let i = 0; i < 8; i += 1) await tools.exec_command({cmd: "sleep 0.3"}); text("all eight");' };
  const fleet = realFleet(t, provider, { config: { blind_after_s: 1, meter_interval_s: 0.1 }, replies: [...begin, eight, eight, commit('a'), done, say('finished')] });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  assert.deepEqual(fleet.events('METER_BLIND'), []);
});

test('a lead is not stopped when one reply of the model changes many files', { ...needs, concurrency: 2 }, async (t) => {
  // The runner counts them like commands when it looks whether codex still writes down what it does. All other tests change files
  // through the shell, so only this one would notice when codex no longer writes a line for each patch.
  const patches = (n) => JSON.stringify(Array.from({ length: 8 }, (_, i) => `*** Begin Patch\n*** Add File: file-${n}-${i}.txt\n+text\n*** End Patch`));
  const ways = {
    'one after the other': (n) => `for (const patch of ${patches(n)}) await tools.apply_patch(patch);`,
    'all at once': (n) => `await Promise.all(${patches(n)}.map((patch) => tools.apply_patch(patch)));`,
  };
  await Promise.all(Object.entries(ways).map(([what, js]) => t.test(what, async (t2) => {
    const edits = [0, 1, 2].map((n) => ({ js: `${js(n)} text("all eight");` }));
    const fleet = realFleet(t2, provider, { replies: [...begin, ...edits, run('git add -A && git commit -qm "feat: add files"'), done, say('finished')] });
    await fleet.enqueue('a');
    await fleet.up();
    const { status, reason } = await fleet.until('a', ['done', 'parked'], LONG);
    assert.deepEqual({ status, reason }, { status: 'done', reason: null });
    assert.deepEqual(fleet.events('METER_BLIND'), []);
    const reported = readNdjson(fleet.file('leads/a/turns.jsonl')).filter(({ type, item }) => type === 'item.completed' && item.type === 'file_change');
    assert.equal(reported.length, 24, 'else this test would see nothing');
  })));
});

test('a lead is not stopped when it runs forty commands at once, and its runner is behind', needs, async (t) => {
  // The runner reads the reports of codex one after the other. On a busy machine many of them wait while it reads the first, and
  // the file of codex already tells about all. It is asleep here until all commands have ended, so that this happens every time.
  const forty = { js: 'await Promise.all(Array.from({length: 40}, () => tools.exec_command({cmd: "true"}))); text("all forty");', delay: 1000 };
  const fleet = realFleet(t, provider, { replies: [...begin, forty, forty, forty, { ...commit('a'), delay: 1000 }, done, say('finished')] });
  await fleet.enqueue('a');
  await fleet.up();
  const asked = (n) => waitFor(() => fleet.requests().length > n, { ...LONG, what: () => `request ${n}\n${fleet.describe()}` });
  for (const n of [0, 1, 2]) {
    await asked(begin.length + n);
    await fleet.whileAsleep('a', () => asked(begin.length + n + 1)); // that request brings what the forty have said
  }
  const { status, reason } = await fleet.until('a', ['done', 'parked'], LONG);
  assert.deepEqual({ status, reason }, { status: 'done', reason: null });
  assert.deepEqual(fleet.events('METER_BLIND'), []);
});

test('a lead is not stopped while the reply that it works on is still being written', needs, async (t) => {
  // Codex starts a command as soon as it is asked for, but it writes the number down when the reply has ended.
  const four = { js: 'await Promise.all([1, 2, 3, 4].map(() => tools.exec_command({cmd: "true"}))); text("all four");', delay: 3500, lasts: 1500 };
  const fleet = realFleet(t, provider, { config: { blind_after_s: 3, meter_interval_s: 0.1 }, replies: [four, ...begin, commit('a'), done, say('finished')] });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'done', LONG);
  assert.deepEqual(fleet.events('METER_BLIND'), []);
});

for (const [what, seen] of [['from the start', 0], ['from some moment on', 4]]) {
  test(`a lead is stopped when codex writes down no numbers ${what}`, needs, async (t) => {
    const fleet = realFleet(t, provider, {
      config: { blind_after_s: 1 },
      replies: (_, index) => ({ ...([...begin, run('true'), run('true')][index] ?? run('sleep 0.5')), ...(index >= seen && { usage: null }) }),
    });
    await fleet.enqueue('a');
    await fleet.up();
    assert.equal((await fleet.until('a', 'parked', LONG)).reason, 'unmeasured');
    await fleet.ended(/ exec .*--json/);
  });
}

test('K5: a lead whose bus cannot start fails at once, before any request', needs, async (t) => {
  const fleet = realFleet(t, provider, { replies: [say('never')], flags: ['-c', 'mcp_servers.codex_soma.command="/nonexistent/bus"'] });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'failed', LONG);
  assert.equal((await fleet.event('LEAD_FAILED', 'a')).payload.class, 'bus');
  assert.equal(fleet.requests().length, 0);
  assert.equal(fleet.argvs().length, 1, 'no second try');
});

test('K6: a soma_ask that waits its full 20 s costs one model request', needs, async (t) => {
  const fleet = realFleet(t, provider, { config: { ask_wait_s: 20 }, replies: [...begin, callTool('soma_ask', { question: 'Which name?' }), say('ending my turn')] });
  await fleet.enqueue('a');
  await fleet.up();
  await fleet.until('a', 'waiting', LONG);
  assert.equal(fleet.requests().length, 4, 'STARTED, HARNESS, the question, and the last word');
  assert.match(fleet.outputs().at(-1), /NO_ANSWER_YET/);
});

test('K7: kill ends the command a lead is running', needs, async (t) => {
  const fleet = realFleet(t, provider, { replies: [...begin, run('linger here'), say('never')] });
  await fleet.enqueue('a');
  await fleet.up();
  const command = await fleet.lingering('here');
  await fleet.cli(['kill', 'a', 'enough']);
  await fleet.until('a', 'killed');
  assert.ok(!isAlive(command.pid));
  await fleet.ended(/linger|codex-soma-bus| exec /);
});

test('K7: a lead whose runner was killed in the middle of a command goes on where it was', needs, async (t) => {
  const fleet = realFleet(t, provider, { replies: [...begin, run('linger here'), commit('a'), done, say('finished')] });
  await fleet.enqueue('a');
  await fleet.up();
  const command = await fleet.lingering('here');
  const { pid } = await waitFor(() => { const state = fleet.runner('a'); return state.codex && state; }, { what: 'runner.json to name codex' });
  process.kill(pid, 'SIGKILL');
  const row = await fleet.until('a', 'done', LONG);
  assert.ok(!isAlive(command.pid), 'the command of the dead turn is gone');
  assert.equal(row.attempts, 1);
  assert.match(fleet.outputs()[2], /abort|interrupt/i, 'the model learns that its command did not finish');
  assert.equal(fleet.usage('a').requests, 6, 'the request of the killed turn counts');
});

test('the largest replies of the bus reach the model whole', needs, async (t) => {
  const fleet = realFleet(t, provider, {
    replies: [
      callTool('soma_inbox', { mark_read: false }), callTool('soma_transcript', { lead: 'a', lines: 400 }), callTool('soma_digest'), callTool('soma_status'), say('ok'),
    ],
  });
  await fleet.enqueue({ id: 'a', brief: 'words '.repeat(2500) });
  for (let i = 0; i < 80; i += 1) appendEvent(fleet.world.home, 'a', { type: 'MILESTONE', payload: { note: `${i} ${'lorem ipsum '.repeat(150)}` } });
  fs.mkdirSync(fleet.file('leads/a'), { recursive: true });
  fs.writeFileSync(fleet.file('leads/a/turns.jsonl'), Array.from({ length: 500 }, (_, i) => `${JSON.stringify({ type: 'item.completed', item: { id: `item_${i}`, type: 'agent_message', text: `${i} ${'dolor sit amet '.repeat(40)}` } })}\n`).join(''));
  await fleet.cli(['orch', 'show me everything']);
  await waitFor(() => fleet.requests().length === 5, { ...LONG, what: () => `five requests\n${fleet.describe()}` });
  const outputs = fleet.outputs();
  assert.equal(outputs.length, 4);
  for (const output of outputs) {
    assert.doesNotMatch(output, /truncated/, 'codex cuts long output out of the middle');
    assert.equal(JSON.parse(output).ok, true);
  }
  assert.ok(outputs[0].length > 20_000 && outputs[1].length > 20_000, `large enough to matter: ${outputs.map((output) => output.length)}`);
});

for (const [name, expected] of [
  ['usage-limit', { status: 'parked', reason: 'usage-limit', parked_until: 1999999999000 }],
  ['auth', { status: 'failed', class: 'auth' }],
  ['rate-limited', { status: 'failed', class: 'transient' }],
  ['high-demand', { status: 'failed', class: 'transient' }],
]) {
  test(`K8: ${name}, from the provider to the row`, needs, async (t) => {
    const fleet = realFleet(t, provider, { config: { retry_delays_s: [0] }, replies: () => PROVIDER_ERRORS[name] });
    await fleet.enqueue('a');
    await fleet.up();
    const row = await fleet.until('a', expected.status, LONG);
    if (expected.class) assert.equal((await fleet.event('LEAD_FAILED', 'a')).payload.class, expected.class);
    else assert.partialDeepStrictEqual(row, expected);
    assert.equal(fleet.argvs().length, expected.class === 'transient' ? 2 : 1);
  });
}

test('K8: a refused connection is retried until the provider is back', needs, async (t) => {
  // Port 9 for the first run; the wrapper drops the flag once a marker exists.
  const fleet = realFleet(t, provider, { config: { retry_delays_s: [0.5] }, replies: [...begin, commit('a'), done, say('finished')] });
  const wrapper = path.join(fleet.world.bin, 'codex');
  const working = fs.readFileSync(wrapper, 'utf8');
  fs.writeFileSync(wrapper, working.replaceAll(`127.0.0.1:${provider.port}`, '127.0.0.1:9'), { mode: 0o755 });
  await fleet.enqueue('a');
  await fleet.up();
  await waitFor(() => fleet.argvs().length === 2, { ...LONG, what: () => `a second try\n${fleet.describe()}` });
  fs.writeFileSync(wrapper, working, { mode: 0o755 });
  await fleet.until('a', 'done', { timeout: 120_000 });
  assert.equal(fleet.events('LEAD_FAILED').length, 0);
});

test('K11: an interactive session holds the lease by its thread id', needs, async (t) => {
  const fleet = realFleet(t, provider, { replies: [] });
  const session = async (name, args = {}) => {
    provider.script(name, [callInScript('soma_adopt', args), say('ok')]);
    const ended = await start(CODEX, ['exec', '--json', '--ignore-user-config', '--skip-git-repo-check', ...provider.flags(name), '-m', 'gpt-6-luna', '-c', 'approval_policy="never"',
      '-c', `mcp_servers.codex_soma={command="${process.execPath}",args=["${BUS}"],env={CODEX_SOMA_HOME="${fleet.world.home}"},required=true,default_tools_approval_mode="approve"}`, '--', 'go'],
    { cwd: fleet.world.dir, env: fleet.world.env }).ended;
    assert.equal(ended.code, 0, ended.stderr);
    return { thread: threadOf(ended), reply: toolOutputs(provider.requests(name).at(-1))[0] };
  };
  const lease = () => JSON.parse(fs.readFileSync(fleet.file('state/orch.lease'), 'utf8')).holder_id;
  const first = await session('one');
  assert.equal(lease(), first.thread);
  const second = await session('two');
  assert.match(second.reply, /\\"ok\\":false/);
  assert.equal(lease(), first.thread);
  const third = await session('three', { force: true });
  assert.equal(lease(), third.thread);
  assert.deepEqual((await fleet.event('DEMOTED')).payload, { from: first.thread, to: third.thread, seq: 2 });
});

test('the headless orchestrator and two leads, all on the real codex', needs, async (t) => {
  const seen = { orch: 0, a: 0, b: 0 };
  const task = (id) => ({ id, title: `Add ${id}`, repo: 'app', brief: `Add ${id}.txt.`, verify_hint: `test -f ${id}.txt` });
  const scripts = {
    a: [...begin, callTool('soma_ask', { question: 'Which name?' }), say('waiting'), commit('a'), done, say('finished')],
    b: [...begin, commit('b'), done, say('finished')],
  };
  const fleet = realFleet(t, provider, {
    replies(body) {
      const text = JSON.stringify(body);
      const who = text.includes('# soma orchestrator') ? 'orch' : text.match(/# soma lead (\w+)/)[1];
      const turn = seen[who];
      seen[who] += 1;
      if (who !== 'orch') return scripts[who][turn];
      if (turn === 0) return callTool('soma_enqueue', { tasks: [task('a'), task('b')] });
      // Every later turn: read the inbox, try to answer, say goodbye.
      const calls = body.input.slice(body.input.findLastIndex((item) => item.role === 'user')).filter((item) => item.type === 'function_call').length;
      return [callTool('soma_inbox'), callTool('soma_answer', { lead: 'a', answer: 'a will do' })][calls] ?? say('dealt with');
    },
  });
  await fleet.up();
  await fleet.cli(['orch', 'Take in both items']);
  await waitFor(() => fleet.row('b'), { ...LONG, what: () => `the queue to fill\n${fleet.describe()}` });
  await Promise.all(['a', 'b'].map((id) => fleet.until(id, 'done', LONG)));
  assert.deepEqual([fleet.commits('a'), fleet.commits('b')], [['feat: add a'], ['feat: add b']]);
  await fleet.event('FLEET_DRAINED');

  const first = fleet.requests().find((body) => JSON.stringify(body).includes('# soma orchestrator'));
  const { tools } = await openBus(t, fleet, { env: { CODEX_SOMA_ROLE: 'orch', CODEX_SOMA_ORCH_SESSION: 'x' } });
  assert.deepEqual(Object.keys(toolGroups(first)).sort(), ['functions', 'mcp__codex_soma']);
  assert.deepEqual(toolGroups(first).mcp__codex_soma.toSorted(), tools.toSorted(), 'the orchestrator is offered every tool of its bus');
  assert.equal(tools.length, 13);
});
