// Is fake-codex a faithful stand-in? Every scenario here runs twice, once on the real binary with a scripted model and
// once on the fake with the same steps, and the two must agree. When Codex changes, this file says what to fix in
// test/fixtures/fake-codex.mjs, and so which integration tests rest on something that is no longer true.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, createWorld, installFakeCodex, isAlive, sleep, waitFor } from '../helpers.mjs';
import { EXEC_OPTIONS, FEATURES, RESUME_OPTIONS, SANDBOX_OPTIONS } from '../fixtures/fake-codex.mjs';
import { DEFAULT_RATE, PROVIDER_ERRORS, callInScript, callTool, offeredTools, run as shell, say, startProvider } from '../fixtures/fake-provider.mjs';
import { CODEX, STUB_BUS, needsCodex, pgrep, readLog, rollout, seen, start, threadOf, withFlags } from './support.mjs';

const provider = await startProvider();
test.after(() => provider.close());
const parity = { ...needsCodex, concurrency: true };

let count = 0;
/** Two equal worlds. `play(kind)` starts codex there; both kinds get the same argv apart from the provider's flags. */
function twins(t, { replies = [], turns = [] }) {
  count += 1;
  const id = `s${count}`;
  const sides = {};
  for (const kind of ['real', 'fake']) {
    const world = createWorld({ t, label: `${id}-${kind}` });
    const repo = createRepo(world);
    const stubLog = path.join(world.dir, 'stub.log');
    const side = { world, repo, name: `${id}-${kind}`, bin: CODEX, stub: () => readLog(stubLog) };
    if (kind === 'fake') {
      // Without a bus nothing names the lead, and the fake takes the script of `orch`.
      const script = turns.map((steps) => [{ rate: DEFAULT_RATE }, ...steps]);
      side.codex = installFakeCodex(world, { leads: { [id]: script, orch: script } });
      side.bin = path.join(world.bin, 'codex');
    }
    side.flags = kind === 'real' ? provider.flags(side.name) : [];
    side.bus = (extra = ',required=true,default_tools_approval_mode="approve"', command = process.execPath, args = [STUB_BUS]) => [
      '-c', `mcp_servers.codex_soma={command="${command}",args=${JSON.stringify(args)},env={STUB_LOG="${stubLog}",CODEX_SOMA_LEAD_ID="${id}"}${extra}}`,
    ];
    side.start = (argv, options = {}) => start(side.bin, withFlags(argv, side.flags), {
      cwd: repo.dir, env: { ...world.env, FOO_BAR: '1', TMUX_PANE: '%7' }, ...options,
    });
    sides[kind] = side;
  }
  let turn = 0;
  return {
    ...sides,
    /** Runs the next turn on both sides and returns [real, fake]. `argv` and `during` get the side. */
    async next(argv, during, options) {
      provider.script(sides.real.name, replies[turn] ?? []);
      turn += 1;
      return Promise.all([sides.real, sides.fake].map(async (side) => {
        const run = side.start(argv(side), options);
        await during?.(run, side);
        await run.ended;
        side.thread ??= threadOf(run);
        return run;
      }));
    },
  };
}

const BASE = ['--json', '-m', 'gpt-6-luna', '--ignore-user-config', '--ignore-rules', '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"', '-c', 'allow_login_shell=false'];

/** Events without what differs on every run: ids, ports, clock times. */
const normal = (run) => JSON.parse(JSON.stringify(run.events)
  .replaceAll(threadOf(run) ?? '-', 'THREAD')
  .replaceAll(/http:\/\/127\.0\.0\.1:\d+\/[^"\s)]*/g, 'URL')
  .replaceAll(/try again at [^"]*?[AP]M/g, 'try again at TIME'));

/** The token and rate-limit records of a thread, in order. */
const meter = (side) => rollout(side.world.codexHome, side.thread).flatMap(({ type, payload }) => {
  if (type === 'token_usage_record') return [{ request: payload.usage, turn: payload.turn_token_usage, thread: payload.thread_token_usage }];
  if (payload.type !== 'token_count') return [];
  const { primary, secondary } = payload.rate_limits;
  return [{ total: payload.info?.total_token_usage ?? null, last: payload.info?.last_token_usage ?? null, primary, secondary }];
});

const outcome = (run) => ({ code: run.code, signal: run.signal, events: normal(run) });
/** What a person would read on stderr: no log lines, no warnings, no usage text. */
const complaint = (run) => run.stderr.split('\n').find((line) => /^(error|Error|Not )/.test(line)) ?? '';

test('a turn and its resume: events, exit codes, token totals and rate limits', parity, async (t) => {
  const usage = { input: 5000, cached: 4000, output: 250 };
  const both = twins(t, {
    replies: [
      [callInScript('echo', { a: 1 }), shell('echo hello'), shell('exit 3'), { ...say('done'), usage }],
      [{ ...say('again'), rate: { primary: { used_percent: 97, window_minutes: 300, resets_at: 1999999999 }, secondary: { used_percent: 12, window_minutes: 10080, resets_at: 1999999000 } } }],
    ],
    turns: [
      [{ tool: 'echo', args: { a: 1 } }, { sh: 'echo hello' }, { sh: 'exit 3' }, { say: 'done', usage }],
      [{ rate: { primary: { used_percent: 97, window_minutes: 300, resets_at: 1999999999 }, secondary: { used_percent: 12, window_minutes: 10080, resets_at: 1999999000 } } }, { say: 'again' }],
    ],
  });
  let [real, fake] = await both.next((side) => ['exec', ...BASE, ...side.bus(), '--', '- starts with a dash']);
  assert.equal(real.code, 0, real.stderr);
  assert.deepEqual(outcome(fake), outcome(real));
  [real, fake] = await both.next((side) => ['exec', 'resume', side.thread, ...BASE, ...side.bus(), '--', '--more']);
  assert.equal(real.code, 0, real.stderr);
  assert.equal(threadOf(fake), both.fake.thread);
  assert.deepEqual(outcome(fake), outcome(real));
  assert.deepEqual(meter(both.fake), meter(both.real));
  assert.equal(meter(both.real).filter((entry) => entry.request).length, 5);
  for (const side of [both.real, both.fake]) {
    const [file] = fs.globSync('sessions/*/*/*/*', { cwd: side.world.codexHome });
    assert.match(file, new RegExp(`^sessions/(\\d{4})/(\\d\\d)/(\\d\\d)/rollout-\\1-\\2-\\3T\\d\\d-\\d\\d-\\d\\d-${side.thread}\\.jsonl$`));
  }
});

test('bus tools offered directly: the model sees them at once, and the events stay the same', parity, async (t) => {
  const both = twins(t, { replies: [[callTool('echo', { a: 1 }), callTool('break', { how: 'result' }), say('done')]], turns: [[{ tool: 'echo', args: { a: 1 } }, { tool: 'break', args: { how: 'result' } }, { say: 'done' }]] });
  const [real, fake] = await both.next((side) => ['exec', ...BASE, '-c', 'features.code_mode.direct_only_tool_namespaces=["mcp__codex_soma"]', '--disable', 'sleep_tool', ...side.bus(), '--', 'go']);
  assert.equal(real.code, 0, real.stderr);
  assert.deepEqual(outcome(fake), outcome(real));
  assert.deepEqual(meter(both.fake), meter(both.real));
  assert.deepEqual(offeredTools(provider.requests(both.real.name)[0]), ['ask', 'break', 'echo']);
});

test('the bus gets the same handshake, environment, call metadata and ending', parity, async (t) => {
  const both = twins(t, { replies: [[callInScript('echo', { a: 1 }), say('done')]], turns: [[{ tool: 'echo', args: { a: 1 } }]] });
  const [real] = await both.next((side) => ['exec', ...BASE, ...side.bus(',env_vars=["FOO_BAR","NOT_SET"],required=true,default_tools_approval_mode="approve"'), '--', 'go']);
  assert.equal(real.code, 0, real.stderr);
  const [a, b] = [both.real, both.fake].map((side) => {
    const log = side.stub();
    const call = log.find((entry) => entry.method === 'tools/call').params;
    const { 'x-codex-turn-metadata': turn, ...meta } = call._meta;
    assert.equal(turn.thread_id, side.thread);
    return {
      order: log.map((entry) => entry.method ?? entry.event), env: log[0].env, cwd: log[0].cwd === side.repo.dir,
      call: { name: call.name, arguments: call.arguments }, meta: Object.keys(meta).sort(), ids: meta.threadId === side.thread && meta.sessionId === side.thread,
      turn: { model: turn.model, sandbox_mode: turn.sandbox_mode, trigger: turn.turn_trigger },
    };
  });
  assert.deepEqual({ ...b, meta: b.meta.filter((key) => a.meta.includes(key)) }, { ...a, meta: a.meta.filter((key) => b.meta.includes(key)) });
  assert.deepEqual(b.meta.filter((key) => !a.meta.includes(key)), [], 'the fake sends no metadata that Codex does not');
  assert.equal(a.order.at(-1), 'SIGTERM');
});

for (const [kind, seconds] of [['usage-limit'], ['rate-limited'], ['auth', 6], ['high-demand', 24], ['network', 24]]) {
  test(`provider failure ${kind}${seconds ? ` (about ${seconds} s)` : ''}`, parity, async (t) => {
    const reply = PROVIDER_ERRORS[kind];
    const limits = [{ rate: reply?.rate ?? null }];
    const both = twins(t, {
      replies: [() => reply],
      turns: [[...limits, { fail: kind }]],
    });
    if (kind === 'network') both.real.flags = provider.flags(both.real.name, { to: 9 });
    const [real, fake] = await both.next(() => ['exec', ...BASE, '--disable', 'unbounded_connection_retries', '--', 'go']);
    assert.equal(real.code, 1);
    assert.equal(real.events.at(-1).type, 'turn.failed');
    assert.deepEqual(outcome(fake), outcome(real));
    assert.deepEqual(meter(both.fake), meter(both.real));
  });
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL']) {
  test(`${signal} while a command runs, then resume`, parity, async (t) => {
    const mark = { real: `7${count}1${signal.length}`, fake: `7${count}2${signal.length}` };
    const both = twins(t, { replies: [[shell('echo one'), {}], [say('back')]], turns: [[{ sh: 'echo one' }, { sh: `sleep ${mark.fake}` }], [{ say: 'back' }]] });
    let real;
    let fake;
    const orphans = {};
    provider.script(both.real.name, []);
    [real, fake] = await Promise.all(['real', 'fake'].map(async (kind) => {
      const side = both[kind];
      if (kind === 'real') provider.script(side.name, [shell('echo one'), shell(`sleep ${mark.real}`)]);
      const run = side.start(['exec', ...BASE, ...side.bus(), '--', 'go']);
      const pattern = `^sleep ${mark[kind]}$`;
      await seen(t, pattern);
      await sleep(300);
      run.child.kill(signal);
      await run.ended;
      side.thread = threadOf(run);
      await sleep(500);
      orphans[kind] = pgrep(pattern).length;
      for (const pid of pgrep(pattern)) process.kill(pid, 'SIGKILL');
      return run;
    }));
    const blank = (events, kind) => JSON.parse(JSON.stringify(events).replaceAll(mark[kind], 'N'));
    assert.deepEqual({ ...outcome(fake), events: blank(normal(fake), 'fake') }, { ...outcome(real), events: blank(normal(real), 'real') });
    assert.deepEqual(orphans, signal === 'SIGINT' ? { real: 0, fake: 0 } : { real: 1, fake: 1 });
    await waitFor(() => [both.real, both.fake].every((side) => side.stub().every((entry) => !isAlive(entry.pid))), { what: 'both buses to exit' });

    provider.script(both.real.name, [say('back')]);
    [real, fake] = await Promise.all([both.real, both.fake].map((side) => side.start(['exec', 'resume', side.thread, ...BASE, ...side.bus(), '--', 'go on']).ended));
    assert.equal(real.code, 0, real.stderr);
    assert.deepEqual(outcome(fake), outcome(real));
    assert.deepEqual(meter(both.fake), meter(both.real), 'the per-request record and the running total part ways after a hard kill');
  });
}

test('codex panics at its next event once nobody reads its stdout', parity, async (t) => {
  const both = twins(t, {
    replies: [[shell('sleep 1; echo x > first.txt'), shell('echo y > second.txt'), say('done')]],
    turns: [[{ sh: 'sleep 1; echo x > first.txt' }, { sh: 'echo y > second.txt' }, { say: 'done' }]],
  });
  const runs = await both.next((side) => ['exec', ...BASE, '--', 'go'], async (run) => {
    await waitFor(() => run.events.some((event) => event.item), { what: 'the first command' });
    run.child.stdout.destroy();
  });
  const seenBy = ([run, side]) => ({ code: run.code, signal: run.signal, first: fs.existsSync(path.join(side.repo.dir, 'first.txt')), second: fs.existsSync(path.join(side.repo.dir, 'second.txt')) });
  const [a, b] = [[runs[0], both.real], [runs[1], both.fake]].map(seenBy);
  // On a busy machine the real one has started the next command by the time it notices.
  assert.partialDeepStrictEqual(a, { code: 101, signal: null, first: true });
  assert.deepEqual(b, { code: 101, signal: null, first: true, second: false });
});

test('threads that are unknown, misnamed or busy', parity, async (t) => {
  const both = twins(t, {
    replies: [[say('one')], [say('two')], [], [shell('sleep 3'), say('three')]],
    turns: [[{ say: 'one' }], [{ say: 'two' }], [{ sh: 'sleep 3' }, { say: 'three' }]],
  });
  await both.next(() => ['exec', ...BASE, '--', 'go']);
  const missing = '019a0003-0000-7000-8000-00000000000c';

  // A name that is no thread id starts a new thread, without a word.
  let [real, fake] = await both.next(() => ['exec', 'resume', 'not-a-thread-id', ...BASE, '--', 'go']);
  for (const [run, side] of [[real, both.real], [fake, both.fake]]) {
    assert.equal(run.code, 0, run.stderr);
    assert.notEqual(threadOf(run), side.thread);
  }
  assert.deepEqual(outcome(fake), outcome(real));

  [real, fake] = await both.next(() => ['exec', 'resume', missing, ...BASE, '--', 'go']);
  assert.deepEqual([real.code, real.events], [1, []]);
  assert.deepEqual(outcome(fake), outcome(real));
  assert.equal(complaint(fake), complaint(real));

  const busy = {};
  [real, fake] = await both.next((side) => ['exec', 'resume', side.thread, ...BASE, '--', 'go'], async (run, side) => {
    await waitFor(() => run.events.some((event) => event.item), { what: 'the command that keeps the thread busy' });
    busy[side.name] = await side.start(['exec', 'resume', side.thread, ...BASE, '--', 'me too']).ended;
  });
  const [second, other] = [busy[both.real.name], busy[both.fake.name]];
  assert.deepEqual([second.code, second.events], [1, []]);
  assert.match(second.stderr, /already has an active writer/);
  assert.deepEqual(outcome(other), outcome(second));
  assert.equal(complaint(other).replace(both.fake.thread, 'T'), complaint(second).replace(both.real.thread, 'T'));
  assert.equal(real.code, 0, 'the first process is not disturbed');
  assert.deepEqual(outcome(fake), outcome(real));
});

test('wrong command lines and places', parity, async (t) => {
  const both = twins(t, {});
  const outside = path.join(both.real.world.dir, 'no-repo');
  fs.mkdirSync(outside);
  for (const [argv, code, options] of [
    [['exec', '--bogus-flag', 'x'], 2],
    [['exec', 'resume', '-C', '/tmp', 'id', 'x'], 2],
    [['exec', 'resume', '-s', 'read-only', 'id', 'x'], 2],
    [['exec', 'resume', '--add-dir', '/tmp', 'id', 'x'], 2],
    [['exec', 'one', 'two'], 2],
    [['exec', '-m'], 2],
    [['exec', '-s', 'bogus', 'x'], 2],
    [['exec', '--json=1', 'x'], 2],
    [['exec', '--json', '--json', 'x'], 2],
    [['exec', '-m', 'a', '-m', 'b', 'x'], 2],
    [['exec', '--disable', 'nonsense', 'x'], 1],
    [['exec', '-c', 'nonsense', 'x'], 1],
    [['exec', '--json', 'x'], 1, { cwd: outside }],
    [['sandbox', '-P', 'undefined-profile', '--', '/usr/bin/true'], 1],
    [['--version'], 0],
    [['login', 'status'], 0],
  ]) {
    const runs = [];
    for (const side of [both.real, both.fake]) {
      // Without the provider's flags: none of these gets as far as a model.
      const env = argv[0] === 'login' && side === both.real ? { ...side.world.env, CODEX_HOME: side.world.codexHome } : side.world.env;
      runs.push(await start(side.bin, argv, { cwd: side.repo.dir, env, ...options }).ended);
    }
    const [real, fake] = runs;
    if (argv[0] === 'login') {
      // The scratch CODEX_HOME has no login, and the fake claims one, so only the channel and the shape can agree.
      assert.deepEqual([real.code, real.stdout, real.stderr.trim()], [1, '', 'Not logged in']);
      assert.deepEqual([fake.code, fake.stdout, fake.stderr.trim()], [0, '', 'Logged in using ChatGPT']);
      continue;
    }
    assert.equal(real.code, code, `${argv.join(' ')}: ${real.stderr}`);
    assert.deepEqual([fake.code, fake.stdout], [real.code, real.stdout], argv.join(' '));
    assert.equal(complaint(fake), complaint(real).replace(/ <\w+>/, ''), argv.join(' '));
  }
});

test('a bus that is broken or slow, required or not', parity, async (t) => {
  for (const [name, bus, expected] of [
    ['missing and required', (side) => side.bus(',required=true', '/nonexistent/bus', []), { code: 1, tools: null }],
    ['missing and optional', (side) => side.bus('', '/nonexistent/bus', []), { code: 0, tools: false }],
    ['dies at once and required', (side) => side.bus(',required=true', '/usr/bin/false', []), { code: 1, tools: null }],
    ['slow and required', (side) => side.bus(',required=true,startup_timeout_sec=20', process.execPath, [STUB_BUS, '2000']), { code: 0, tools: true }],
    ['too slow and required', (side) => side.bus(',required=true,startup_timeout_sec=1', process.execPath, [STUB_BUS, '4000']), { code: 1, tools: null }],
  ]) {
    const both = twins(t, { replies: [[say('ok')]], turns: [[{ say: 'ok' }]] });
    const [real, fake] = await both.next((side) => ['exec', ...BASE, ...bus(side), '--', 'go']);
    assert.equal(real.code, expected.code, `${name}: ${real.stderr}`);
    assert.deepEqual(outcome(fake), outcome(real), name);
    const failed = /required MCP servers failed to initialize: codex_soma/;
    assert.deepEqual([failed.test(real.stderr), failed.test(fake.stderr)], [expected.code === 1, expected.code === 1], name);
    const [request] = provider.requests(both.real.name);
    // Codex names only the namespace up front; the model looks up the tools in it when it needs them.
    assert.equal(request ? JSON.stringify(request).includes('mcp__codex_soma') : null, expected.tools, `${name}: bus in the first request`);
    if (expected.tools !== null) assert.equal(both.fake.codex.invocations()[0].tools.includes('echo'), expected.tools, name);
  }
});

test('tool calls that are refused, fail, time out or hit a dead bus', parity, async (t) => {
  for (const [name, extra, calls] of [
    ['not approved', ',required=true', [['echo', { a: 1 }]]],
    ['timeout', ',default_tools_approval_mode="approve",tool_timeout_sec=2', [['ask', { ms: 4000 }]]],
    ['protocol error', ',default_tools_approval_mode="approve"', [['break', { how: 'rpc' }]]],
    ['error result', ',default_tools_approval_mode="approve"', [['break', { how: 'result' }]]],
    ['bus dies', ',default_tools_approval_mode="approve"', [['break', { how: 'exit' }], ['echo', {}]]],
    ['unknown tool', ',default_tools_approval_mode="approve"', [['nope', {}]]],
  ]) {
    const both = twins(t, {
      replies: [[...calls.map(([tool, args]) => callInScript(tool, args)), say('done')]],
      turns: [[...calls.map(([tool, args]) => ({ tool, args })), { say: 'done' }]],
    });
    const [real, fake] = await both.next((side) => ['exec', ...BASE, ...side.bus(extra), '--', 'go']);
    assert.equal(real.code, 0, `${name}: ${real.stderr}`);
    assert.deepEqual(outcome(fake), outcome(real), name);
  }
});

test('codex sandbox: exit codes, environment, and the command it leaves behind when killed', parity, async (t) => {
  const both = twins(t, {});
  const flags = (side) => ['sandbox', '-P', 'somaverify', '-c', 'permissions.somaverify={extends=":workspace",filesystem={":slash_tmp"="read"}}', '-C', side.repo.dir, '--'];
  const run = (side, command, options) => start(side.bin, [...flags(side), ...command], { cwd: side.world.dir, env: side.world.env, ...options });
  for (const command of [
    ['/bin/sh', '-c', 'echo out; echo err >&2; exit 7'], ['/bin/sh', '-c', 'kill -9 $$'], ['no-such-program'],
    ['/bin/sh', '-c', 'echo $CODEX_SANDBOX $CODEX_SANDBOX_NETWORK_DISABLED; basename "$PWD"'],
  ]) {
    const [real, fake] = await Promise.all([both.real, both.fake].map((side) => run(side, command).ended));
    assert.deepEqual([fake.code, fake.signal, fake.stdout, fake.stderr], [real.code, real.signal, real.stdout, real.stderr], command.join(' '));
  }
  // What a profile denies stays unreadable: the runner relies on that before it starts a lead.
  const secrets = ['.keys/id', '.keys/sub/deeper', '.tool-a', '.tool-b/login', 'work/app/.env.local', 'work/.env'];
  const others = ['.keys-of-somebody-else', 'work/app/readme', '.fleet/tree/.env', 'work/app/environment', '.keys/allowed/list'];
  const rules = { '~/.keys': 'deny', '~/.keys/allowed': 'read', '~/.tool*': 'deny', '~/.tool*/**': 'deny', '~/[!.]*/**/.env*': 'deny' };
  const answers = await Promise.all([both.real, both.fake].map(async (side) => {
    for (const name of [...secrets, ...others]) {
      const file = path.join(side.world.userHome, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'made up\n');
    }
    const table = Object.entries(rules).map(([name, access]) => `"${name}"="${access}"`).join(',');
    const { stdout } = await start(side.bin, ['sandbox', '-P', 'p', '-c', `permissions.p={extends=":workspace",filesystem={${table}}}`, '-C', side.repo.dir, '--', '/bin/sh', '-c',
      'for f in "$@"; do ( exec 3< "$HOME/$f" ) 2>/dev/null && echo "$f"; done; ls "$HOME/.keys" >/dev/null 2>&1 && echo listed; true', 'sh', ...secrets, ...others], { cwd: side.world.dir, env: side.world.env }).ended;
    return stdout.trim().split('\n');
  }));
  assert.deepEqual(answers, [others, others]);

  for (const [side, mark] of [[both.real, 8101], [both.fake, 8102]]) {
    const pattern = `^sleep ${mark}$`;
    const alone = run(side, ['/bin/sh', '-c', `sleep ${mark}; true`]);
    await seen(t, pattern);
    alone.child.kill('SIGKILL');
    await alone.ended;
    await sleep(200);
    assert.equal(pgrep(pattern).length, 1, `${side.name}: killing codex sandbox alone leaves the command running`);
    for (const pid of pgrep(pattern)) process.kill(pid, 'SIGKILL');

    const group = run(side, ['/bin/sh', '-c', `sleep ${mark}; true`], { detached: true });
    await seen(t, pattern);
    process.kill(-group.pid, 'SIGKILL');
    await group.ended;
    await waitFor(() => pgrep(pattern).length === 0, { what: `${side.name}: killing its process group to end the command` });
  }
});

test('the fake knows exactly the options and features the real one has', needsCodex, () => {
  const help = (...argv) => {
    const { stdout } = spawnSync(CODEX, [...argv, '--help'], { encoding: 'utf8' });
    return [...stdout.matchAll(/^ {2,6}(-\w, )?(--[\w-]+)( <)?/gm)].map(([, short, long, value]) => [short?.slice(0, 2), long, value && '=']
      .filter(Boolean).join(' ')).sort();
  };
  const table = (text) => text.trim().split('\n').map((line) => line.trim().replace('*', '')).sort();
  assert.deepEqual(table(EXEC_OPTIONS), help('exec'));
  assert.deepEqual(table(RESUME_OPTIONS), help('exec', 'resume'));
  assert.deepEqual(table(SANDBOX_OPTIONS), help('sandbox'));
  const features = spawnSync(CODEX, ['features', 'list'], { encoding: 'utf8' }).stdout.split('\n').map((line) => line.split(/\s/)[0]);
  assert.deepEqual(FEATURES.filter((name) => !features.includes(name)), []);
});
