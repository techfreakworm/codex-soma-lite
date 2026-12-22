// From `enqueue` to `done`: one task, one lead, one commit, checked and written up. docs/plan.md §3 to §6.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BUS, PACKAGE_ROOT, needsTmux, sleep, waitFor } from '../helpers.mjs';
import { ask, change, completed, createFleet, goodTurn, harness, readNdjson, report, started } from './support.mjs';

const LOG = 'git log -1 "--format=%G? %an %ae %at %ct %T %B"';

test('a task goes from the queue to a checked branch', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    repo: { sign: true },
    leads: { 'add-a': [[started, harness(), { tool: 'soma_task' }, report('MILESTONE', { note: 'file written' }), change('a'), { tool: 'soma_checkpoint', args: { note: 'committed' } }, completed({ paths: ['a.txt'] }), { sh: LOG }]] },
  });
  await fleet.enqueue({ id: 'add-a', title: 'Add a.txt', brief: 'Create a.txt. Done when `test -f a.txt` passes.', verify_hint: 'test -f a.txt' });
  assert.equal(fleet.row('add-a').status, 'queued');
  await fleet.up();
  const row = await fleet.until('add-a', 'done');
  await fleet.event('FLEET_DRAINED');

  await t.test('the branch holds the work, and nothing else moved', () => {
    assert.deepEqual(fleet.commits('add-a'), ['feat: add a']);
    assert.equal(fleet.repo.git('show', 'soma/add-a:a.txt'), 'a');
    assert.deepEqual(fleet.repo.git('for-each-ref', '--format=%(refname)', 'refs/heads').split('\n'), ['refs/heads/main', 'refs/heads/soma/add-a']);
    assert.equal(row.branch, 'soma/add-a');
    assert.equal(row.base_sha, fleet.repo.head);
  });

  await t.test('the events tell the whole story, once', () => {
    const types = fleet.events(null, 'add-a').map((event) => event.type);
    assert.deepEqual(types, ['SPAWNED', 'STARTED', 'HARNESS', 'MILESTONE', 'MILESTONE', 'COMPLETED', 'VERIFY', 'WRITEBACK_OK']);
    const [checkpoint] = fleet.events('MILESTONE').filter((event) => event.payload.checkpoint);
    assert.equal(checkpoint.payload.note, 'committed');
    assert.equal(fleet.events('FLEET_DRAINED').length, 1);
    const [verify] = fleet.events('VERIFY');
    assert.partialDeepStrictEqual(verify.payload, { status: 'pass', source: 'task', exit_code: 0 });
  });

  await t.test('WRITEBACK_OK says what was delivered', () => {
    const [{ payload }] = fleet.events('WRITEBACK_OK');
    assert.partialDeepStrictEqual(payload, {
      target: 'branch', ref: 'soma/add-a', head: fleet.repo.git('rev-parse', 'soma/add-a'), ahead: 1, signed: true, verify: 'pass', verify_source: 'task',
    });
  });

  await t.test('the operator\'s git signed the commit after the checks, and changed nothing else about it', () => {
    const [before] = fleet.codex.log('shell').filter((entry) => entry.command === LOG);
    const after = fleet.repo.git('log', '-1', LOG.match(/"(.*)"/)[1], 'soma/add-a');
    assert.deepEqual([before.output.slice(0, 1), after.slice(0, 1)], ['N', 'G']);
    assert.equal(after.slice(1).trim(), before.output.slice(1).trim(), 'same people, times, files and message');
  });

  await t.test('only the lead\'s own bus writes the lead\'s stream', () => {
    const own = readNdjson(fleet.file('events/add-a.ndjson')).map((event) => event.type);
    assert.deepEqual(own, ['STARTED', 'HARNESS', 'MILESTONE', 'MILESTONE', 'COMPLETED']);
  });

  await t.test('soma_task gives the lead its task', () => {
    const [{ reply }] = fleet.codex.toolCalls('add-a', 'soma_task');
    assert.partialDeepStrictEqual(reply, {
      ok: true, id: 'add-a', title: 'Add a.txt', repo: 'app', branch: 'soma/add-a', base_branch: 'main', base_sha: fleet.repo.head,
      worktree: fleet.worktree('add-a'), verify_hint: 'test -f a.txt', messages: [],
    });
    assert.match(reply.brief, /Create a\.txt/);
    assert.equal(reply.budget.class, 'standard');
    assert.equal(reply.budget.tokens, 4_000_000);
  });

  await t.test('usage.json follows the formula of the plan', () => {
    // Nine model requests of 1000 input tokens, 900 of them cached, and 10 output tokens.
    const usage = fleet.usage('add-a');
    assert.equal(usage.requests, 9);
    assert.equal(usage.est_tokens, 9 * (100 + 10 + 90));
  });

  await t.test('status, digest and the notification agree', async () => {
    const status = await fleet.status();
    const [lead] = status.leads;
    assert.deepEqual([lead.id, lead.status], ['add-a', 'done']);
    assert.equal(status.watchdog_alive, true);
    const [digest] = await waitFor(() => fs.readdirSync(fleet.file('digests')), { what: 'the digest file' });
    const text = fs.readFileSync(fleet.file('digests', digest), 'utf8');
    for (const part of ['add-a', 'soma/add-a']) assert.ok(text.includes(part), `the digest names ${part}`);
    assert.match(await fleet.toast(/add-a/), /1 commit/);
  });

  await t.test('no runner, codex or bus is left', async () => {
    await waitFor(() => !fleet.sessions().includes('lead-add-a'), { what: 'the lead session to end' });
    assert.deepEqual(fleet.sessions(), ['watchdog']);
    assert.deepEqual(fleet.processes(/ (exec|sandbox) |codex-soma-bus|codex-soma\.mjs (runner|gate)/), []);
  });

  await t.test('an idle watchdog has nothing more to say', async () => {
    const before = fleet.events().length;
    await sleep(1000); // ten ticks
    assert.equal(fleet.events().length, before);
  });
});

/** Settings for git, as environment variables. */
const gitSettings = (settings) => Object.fromEntries([
  ['GIT_CONFIG_COUNT', String(Object.keys(settings).length)],
  ...Object.entries(settings).flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]),
]);

/** What a lead may write and what it can't read. The effect on the real codex is in test/contract. */
function checkProfile({ soma, ...others }, { gitdir, common, fleet }) {
  assert.deepEqual(others, {});
  const { filesystem, ...profile } = soma;
  assert.deepEqual(profile, { extends: ':workspace' }, 'and no word about a network');
  const names = (access) => Object.keys(filesystem).filter((name) => filesystem[name] === access);
  // Single files, because whoever can write the folder can tell git to take its settings from elsewhere.
  const inGitdir = [
    'index', 'index.lock', 'HEAD.lock', 'logs/HEAD', 'COMMIT_EDITMSG', 'ORIG_HEAD', 'ORIG_HEAD.lock', 'AUTO_MERGE', 'AUTO_MERGE.lock', 'MERGE_HEAD', 'MERGE_MODE',
    'MERGE_MSG', 'MERGE_MSG.lock', 'SQUASH_MSG', 'CHERRY_PICK_HEAD', 'CHERRY_PICK_HEAD.lock', 'REVERT_HEAD', 'REVERT_HEAD.lock',
  ];
  assert.deepEqual(names('write').sort(), [
    ...inGitdir.map((name) => `${gitdir}/${name}`), `${common}/objects`, `${common}/refs/heads/soma/a`, `${common}/refs/heads/soma/a.lock`, `${common}/logs/refs/heads/soma/a`,
    `${common}/packed-refs.lock`, // git takes it to end a cherry-pick; the packed refs themselves stay closed
  ].sort());
  const denied = names('deny');
  for (const keys of ['~/.ssh', '~/.aws', '~/.config', '~/.codex', '~/.claude*', '~/.netrc', '~/.npmrc', '~/.gnupg', '~/Library/Keychains']) assert.ok(denied.includes(keys), keys);
  assert.ok(denied.some((name) => name.startsWith(fleet.world.home)), 'the marker with which every lead\'s sandbox is tried');
  assert.deepEqual(names('read').sort(), [
    ':slash_tmp',
    '~/.config/git', '~/.gitconfig', `${fleet.world.userHome}/.gitconfig`, // git ends when it can't read its settings
    ...['commondir', 'config.worktree', 'gitdir'].map((name) => `${gitdir}/${name}`), // where git looks for them, locked by name as well
    `${common}/objects/pack`, `${common}/objects/info`, // the history of the repository, once git has packed it
  ].sort());
}

test('codex is started exactly as docs/plan.md §4.1 and §4.5 say', needsTmux, async (t) => {
  const fleet = createFleet(t, {
    config: { lead: { model: 'gpt-6-luna', effort: 'low' } },
    leads: { a: [[started, harness(), ask('Which name?')], goodTurn('a').slice(2)] },
  });
  const brief = 'Say "hi" to C:\\dir and to Zoë — on two lines:\n- `one`\n- $(two) \'three\'';
  await fleet.enqueue({ id: 'a', brief, verify_hint: 'test -f "a.txt" && echo \'it is there\'' });
  await fleet.up();
  await fleet.until('a', 'waiting');
  await fleet.cli(['answer', 'a', 'call it a']);
  await fleet.until('a', 'done');

  const worktree = fleet.worktree('a');
  const tmp = fleet.file('leads/a/tmp');
  const gitdir = fleet.repo.git('-C', worktree, 'rev-parse', '--absolute-git-dir');
  const common = path.join(fleet.repo.dir, '.git');
  const [start, resume, ...more] = fleet.codex.invocations({ lead: 'a' });
  assert.deepEqual(more, []);
  assert.deepEqual([start.command, resume.command, resume.session], ['exec', 'resume', start.thread]);

  await t.test('flags and configuration, the same for start and resume', () => {
    // The order may differ; codex doesn't care.
    const flags = (argv) => {
      const words = argv.slice(0, argv.indexOf('--')).filter((word, i, all) => word !== '-c' && all[i - 1] !== '-c');
      return words.filter((word) => !['exec', 'resume', start.thread].includes(word)).join(' ').split(/ (?=-)/).sort();
    };
    for (const run of [start, resume]) {
      assert.deepEqual(flags(run.argv), [
        '--disable apps', '--disable goals', '--disable image_generation', '--disable plugins', '--disable sleep_tool', '--disable unbounded_connection_retries',
        '--ignore-rules', '--ignore-user-config', '--json', '-m gpt-6-luna',
      ]);
      const { developer_instructions: _, features, permissions, ...config } = run.config;
      assert.deepEqual(features.code_mode, { direct_only_tool_namespaces: ['mcp__codex_soma'] });
      checkProfile(permissions, { gitdir, common, fleet });
      assert.deepEqual(config, {
        model_reasoning_effort: 'low', approval_policy: 'never', default_permissions: 'soma',
        shell_environment_policy: {
          set: {
            TMPPREFIX: `${tmp}/zsh`, HF_TOKEN_PATH: `${tmp}/no-huggingface-login`, ...gitSettings({ 'gc.auto': '0', 'maintenance.auto': 'false', 'core.fsmonitor': 'false', 'commit.gpgsign': 'false', 'tag.gpgsign': 'false' }),
          },
        },
        allow_login_shell: false, agents: { enabled: false }, web_search: 'disabled', skills: { include_instructions: false },
        tools: { experimental_request_user_input: { enabled: false } },
        mcp_servers: {
          codex_soma: {
            command: process.execPath, args: [BUS],
            env: { ...config.mcp_servers.codex_soma.env, CODEX_SOMA_HOME: fleet.world.home, CODEX_SOMA_ROLE: 'lead', CODEX_SOMA_LEAD_ID: 'a' },
            required: true, startup_timeout_sec: 20, tool_timeout_sec: 120, default_tools_approval_mode: 'approve',
          },
        },
      });
    }
  });

  await t.test('place and environment', () => {
    const allowed = ['CODEX_HOME', 'HF_TOKEN_PATH', 'HOME', 'LANG', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER'];
    for (const run of [start, resume]) {
      assert.equal(run.cwd, worktree);
      // macOS adds the last one to every process.
      assert.deepEqual(run.env.filter((name) => !allowed.includes(name)), ['__CF_USER_TEXT_ENCODING'].filter((name) => run.env.includes(name)));
      assert.equal(run.tmpdir, tmp);
    }
    assert.ok(fs.statSync(tmp).isDirectory());
  });

  await t.test('the contract is lead.md with every placeholder filled, sent on every turn', () => {
    const template = fs.readFileSync(path.join(PACKAGE_ROOT, 'prompts/lead.md'), 'utf8');
    const contract = start.config.developer_instructions;
    assert.equal(resume.config.developer_instructions, contract);
    assert.doesNotMatch(contract, /\{\{/);
    for (const [name, value] of Object.entries({
      ID: 'a', REPO: 'app', BRANCH: 'soma/a', BASE_BRANCH: 'main', BASE_SHA: fleet.repo.head, WORKTREE: worktree,
      VERIFY: 'test -f "a.txt" && echo \'it is there\'', MODEL: 'gpt-6-luna', EFFORT: 'low',
    })) {
      const line = template.split('\n').find((each) => each.includes(`{{${name}}}`));
      const [before] = line.split(`{{${name}}}`)[0].split('}}').slice(-1);
      assert.ok(contract.includes(`${before}${value}`), `${name} is filled in with ${value}`);
    }
  });

  await t.test('the brief arrives byte for byte, quoted as data, and the resume carries the answer', () => {
    assert.ok(start.prompt.includes(brief.replaceAll(/^/gm, '> ')), start.prompt);
    const [{ payload }] = fleet.events('NEEDS_INPUT');
    assert.match(resume.prompt, new RegExp(`ANSWER to question ${payload.question_id}: call it a`));
  });

  await t.test('verify runs in the sandbox profile of the plan, and so does git status once a lead has worked', () => {
    const [verify, ...others] = fleet.checks();
    assert.deepEqual(others, []);
    assert.ok(fleet.looks().length > 0 && fleet.looks().every(({ run }) => run.includes('status')));
    const trial = fleet.trials()[0];
    assert.ok(trial.at < start.at && trial.run.includes('~/.ssh'), 'before the first turn, the runner tries whether the keys are really out of reach');
    assert.deepEqual([verify.profile, verify.cwd, verify.run.slice(0, 2)], ['soma', worktree, ['/bin/sh', '-c']]);
    const [lead, own] = [start.config.permissions.soma.filesystem, verify.config.permissions.soma.filesystem];
    assert.deepEqual(own, Object.fromEntries(Object.entries(lead).filter(([name]) => !name.startsWith(common))), 'it reads what the lead reads, and writes only in the worktree');
    assert.ok(verify.argv.at(-1).endsWith('test -f "a.txt" && echo \'it is there\''), verify.argv.at(-1));
    assert.equal(verify.tmpdir, tmp);
  });
});
