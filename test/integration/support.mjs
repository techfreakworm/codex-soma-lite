// Support for the integration tests: a whole fleet in a throwaway world. The real CLI, watchdog, runner and bus run as
// processes, in tmux, with fake-codex as `codex`. The tests act through the CLI and the bus, and read the files that
// docs/plan.md §3 names.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  BUS, CLI, assertSafeEnv, createRepo, createWorld, installFakeCodex, isAlive, processesOf, tmux, waitFor,
} from '../helpers.mjs';

/**
 * Every wait of docs/plan.md §3, shrunk. A test that is about one of them sets it itself. `launch_grace_s` stays long
 * enough for a busy machine to start a runner: too short, and the watchdog kills runners that were only slow.
 */
export const FAST = {
  tick_ms: 200, admission_stagger_s: 0, launch_grace_s: 5, meter_interval_s: 0.4, stop_grace_s: 2, mailbox_poll_ms: 100,
  ask_wait_s: 0.3, retry_delays_s: [0.2, 0.2, 0.2], usage_limit_fallback_s: 2, orch_coalesce_s: 0.2, toast_batch_s: 0.2,
  wake_debounce_s: 0.2, revive: { max: 3, cooldown_s: [0.3, 0.3, 0.3] }, setup_timeout_s: 20, verify_timeout_s: 20,
};

// ------------------------------------------------------------------------------------------------------ steps of a lead

export const report = (type, payload = {}) => ({ tool: 'soma_report', args: { type, payload } });
export const started = report('STARTED', { note: 'read the brief' });
export const harness = (payload = {}) => report('HARNESS', {
  harness_id: 'H1', budget_class: 'standard', autonomy: 'decide-within-ticket', plan_summary: 'one change, one commit', ...payload,
});
export const completed = (payload = {}) => report('COMPLETED', { summary: 'the change is committed', ...payload });
export const ask = (question, more = {}) => ({ tool: 'soma_ask', args: { question, ...more } });
export const change = (name, message = `feat: add ${name}`) => ({ commit: message, files: { [`${name}.txt`]: `${name}\n` } });
/** A shell command that leaves `linger <name>` behind, in a session of its own, as test servers and daemons like to do. */
export const detached = (name) => `node -e 'require("child_process").spawn("linger", ["${name}"], { detached: true, stdio: "ignore" }).unref()'`;
/** A lead that does everything right in one turn. */
export const goodTurn = (name = 'work') => [started, harness(), change(name), completed()];

// --------------------------------------------------------------------------------------------------------------- fleet

export const readNdjson = (file) => (fs.existsSync(file)
  ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);

/**
 * A fleet with one repo, `app`, and an `origin` that must never receive anything.
 *   leads    fake-codex scripts by lead id        config   laid over FAST
 *   repo     options for createRepo               settings what the config says about the repo, such as `setup`
 *   install  puts something else on PATH as `codex`; the contract tests use the real one
 *   trouble  true when the test is about a watchdog in trouble; otherwise a WATCHDOG_ERROR fails it
 */
export function createFleet(t, { leads = {}, script = {}, config = {}, repo: repoOptions = {}, settings = {}, install, trouble = false } = {}) {
  const world = createWorld({ label: t.name });
  const repo = createRepo(world, repoOptions);
  const origin = path.join(world.dir, 'origin.git');
  repo.git('clone', '--quiet', '--bare', repo.dir, origin);
  repo.git('remote', 'add', 'origin', origin);
  const codex = install ? install(world) : installFakeCodex(world, { leads, ...script });
  const file = (...parts) => path.join(world.home, ...parts);

  const fleet = {
    world, repo, codex, file, socket: world.socket,

    /** Replaces the config file; the watchdog reads it again on every tick. */
    configure(more) {
      const all = { ...FAST, ...config, ...more, repos: { app: { path: repo.dir, base_branch: repo.branch, ...settings } } };
      fs.writeFileSync(file('codex-soma.json.new'), JSON.stringify(all, null, 2));
      fs.renameSync(file('codex-soma.json.new'), file('codex-soma.json'));
    },

    /** Runs `codex-soma <args>` to the end: {code, stdout, stderr}. Fails the test on any exit code but `expect`. */
    async cli(args, { expect = 0, env = world.env, timeout = 30_000, node = process.execPath } = {}) {
      const child = spawn(node, [CLI, ...args], { cwd: world.dir, env: assertSafeEnv(env), stdio: ['ignore', 'pipe', 'pipe'], timeout });
      const out = { stdout: '', stderr: '' };
      child.stdout.on('data', (chunk) => { out.stdout += chunk; });
      child.stderr.on('data', (chunk) => { out.stderr += chunk; });
      const [code, signal] = await new Promise((resolve) => { child.once('close', (...end) => resolve(end)); });
      if (expect !== null && code !== expect) {
        throw new Error(`codex-soma ${args.join(' ')} exited ${code ?? signal}, not ${expect}\n${out.stdout}${out.stderr}`);
      }
      return { code, signal, ...out };
    },

    /** Queues tasks through the CLI. A string is the id of a task with everything else filled in. */
    async enqueue(...tasks) {
      const full = tasks.map((task) => ({
        title: 'A small change', repo: 'app', brief: 'Add one file and commit it.', verify_hint: 'true', ...(typeof task === 'string' ? { id: task } : task),
      }));
      const list = path.join(world.dir, `tasks-${full.map((task) => task.id).join('-')}.json`.slice(0, 80));
      fs.writeFileSync(list, JSON.stringify(full));
      return fleet.cli(['enqueue', '--file', list]);
    },

    up: () => fleet.cli(['up']),

    /** What `codex-soma status --json` says. */
    status: async () => JSON.parse((await fleet.cli(['status', '--json'])).stdout),

    /** The row of a task, straight from the checkpoint: a poll must not cost a process. */
    row(id) {
      return JSON.parse(fs.readFileSync(file('state/fleet.json'), 'utf8')).tasks.find((row) => row.id === id) ?? null;
    },

    /** Events of every stream in the order they were written, or only those of one type (and lead). */
    events(type, lead) {
      const all = fs.readdirSync(file('events')).filter((name) => name.endsWith('.ndjson'))
        .flatMap((name) => readNdjson(file('events', name))).sort((a, b) => (a.id < b.id ? -1 : 1));
      return all.filter((event) => (!type || event.type === type) && (!lead || event.lead === lead));
    },

    /** Waits until a task has one of these statuses, and returns its row. Stops at once if it ended some other way. */
    async until(id, statuses, options = {}) {
      const wanted = [statuses].flat();
      let ended = null;
      const row = await waitFor(() => {
        const now = fleet.row(id);
        if (wanted.includes(now?.status)) return now;
        if (['done', 'failed', 'killed'].includes(now?.status)) ended = now;
        return ended;
      }, { timeout: 30_000, what: () => `${id} to be ${wanted.join(' or ')}\n${fleet.describe()}`, ...options });
      if (ended) throw new Error(`${id} ended as ${ended.status}, not ${wanted.join(' or ')}\n${fleet.describe()}`);
      return row;
    },

    /** Waits for the n-th event of a type, and returns it. */
    async event(type, lead, { nth = 1, ...options } = {}) {
      return waitFor(() => fleet.events(type, lead)[nth - 1], { timeout: 30_000, what: () => `${type} number ${nth} of ${lead ?? 'the fleet'}\n${fleet.describe()}`, ...options });
    },

    /** Waits for a desktop notification that matches. */
    toast: (pattern) => waitFor(() => world.toasts().map((words) => words.join(' ')).find((text) => pattern.test(text)), {
      timeout: 15_000, what: () => `a notification matching ${pattern}, not ${JSON.stringify(world.toasts())}\n${fleet.describe()}`,
    }),

    /** Waits until no process of this fleet matches. */
    ended: (pattern) => waitFor(() => fleet.processes(pattern).length === 0, { timeout: 15_000, what: () => `these to end: ${JSON.stringify(fleet.processes(pattern).map(({ command }) => command.slice(0, 160)))}` }),

    /** Waits until a lead has the replies of its first `n` bus calls. */
    called: (id, n) => waitFor(() => codex.toolCalls(id).length >= n, { timeout: 30_000, what: () => `${n} bus calls of ${id}\n${fleet.describe()}` }),

    runner: (id) => JSON.parse(fs.readFileSync(file('leads', id, 'runner.json'), 'utf8')),
    usage: (id) => JSON.parse(fs.readFileSync(file('leads', id, 'usage.json'), 'utf8')),
    worktree: (id) => file('worktrees/app', id),
    /** The commits of a task, oldest first, as "subject". */
    commits: (id) => repo.git('log', '--reverse', '--format=%s', `${repo.head}..soma/${id}`).split('\n').filter(Boolean),

    /**
     * Let the runner of a lead sleep for as long as `meanwhile` takes. Then it finds everything at once, as on a busy machine.
     * tmux wakes up whatever has been stopped in one of its panes, so the server of this test has to sleep as well.
     */
    async whileAsleep(id, meanwhile) {
      const pids = [Number(tmux(world.socket, 'display-message', '-p', '#{pid}').stdout), fleet.runner(id).pid];
      if (!pids.every((pid) => pid > 1)) throw new Error(`no server or no runner: ${pids}`);
      for (const pid of pids) process.kill(pid, 'SIGSTOP');
      try {
        await meanwhile();
      } finally {
        for (const pid of pids.reverse()) process.kill(pid, 'SIGCONT');
      }
    },

    /** Names of the live tmux sessions, dead panes left out. */
    sessions() {
      const { stdout } = tmux(world.socket, 'list-panes', '-a', '-F', '#{session_name} #{pane_dead}');
      return stdout.split('\n').filter((line) => line.endsWith(' 0')).map((line) => line.split(' ')[0]).sort();
    },

    /**
     * What ran in `codex sandbox`: the verify commands, our own looks at the worktree with git, and the trials of whether
     * denied files are really closed, which get the names of the files as arguments.
     */
    checks: () => codex.invocations({ command: 'sandbox' }).filter(({ run }) => run[0] === '/bin/sh' && run.length === 3),
    looks: () => codex.invocations({ command: 'sandbox' }).filter(({ run }) => run[0] === 'git'),
    trials: () => codex.invocations({ command: 'sandbox' }).filter(({ run }) => run[0] === '/bin/sh' && run.length > 3),

    /**
     * Processes of this fleet whose command line matches, the commands of a lead included if they are ours or node's.
     * Not the tmux server: its command line is that of the first session it was asked to start.
     */
    processes: (pattern) => processesOf(world.dir).filter(({ command }) => pattern.test(command) && !/^\S*tmux /.test(command)),

    /** Waits until `linger <name>` runs, and returns its process. A command line may also mention it, as part of a task. */
    lingering: (name) => waitFor(() => fleet.processes(new RegExp(`^\\S*node \\S*/linger ${name}( |$)`))[0], { timeout: 60_000, what: () => `\`linger ${name}\` to run\n${fleet.describe()}` }),

    /** Everything worth knowing when a test gets stuck. */
    describe() {
      let rows = [];
      try { rows = JSON.parse(fs.readFileSync(file('state/fleet.json'), 'utf8')).tasks; } catch { /* not there yet, or damaged on purpose */ }
      const tail = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').split('\n').slice(-12).join('\n') : '(none)');
      return [
        ...rows.map((row) => `row ${row.id}: ${row.status} ${row.reason ?? ''}`),
        `events: ${fs.existsSync(file('events')) ? fleet.events().map((event) => `${event.lead ?? '-'}:${event.type}${event.payload?.reason ? `(${event.payload.reason})` : ''}`).join(' ') : '(none)'}`,
        `codex: ${codex.log().filter((entry) => ['invocation', 'unscripted', 'crash', 'end'].includes(entry.type)).map((entry) => `${entry.lead ?? ''}/${entry.command ?? entry.type}${entry.failed ? ` failed: ${entry.failed}` : ''}`).join(' ')}`,
        ...[...rows.map((row) => `logs/${row.id}.log`), 'logs/watchdog.log'].map((name) => `--- ${name}\n${tail(name)}`),
      ].join('\n');
    },
  };

  fleet.configure();
  const refs = () => repo.git('--git-dir', origin, 'for-each-ref');
  const before = refs();
  // Whatever a test was about, these hold at its end.
  t.after(() => {
    try {
      codex.assertClean();
      const errors = fs.existsSync(file('events')) ? fleet.events('WATCHDOG_ERROR') : [];
      if (errors.length > 0 && !trouble) throw new Error(`the watchdog was in trouble: ${JSON.stringify(errors.map((event) => event.payload))}`);
      if (refs() !== before) throw new Error('something was pushed to origin');
      if (repo.git('rev-parse', repo.branch) !== repo.head) throw new Error(`something moved ${repo.branch}`);
    } finally {
      world.cleanup();
    }
  });
  return fleet;
}

/** Waits until none of these processes is left. */
export const gone = (pids, what = 'the processes') => waitFor(() => [pids].flat().every((pid) => !isAlive(pid)), { what: `${what} to end` });

// ----------------------------------------------------------------------------------------------------------------- bus

/**
 * Starts the real bus the way Codex does and speaks to it like Codex. `thread` is the caller's thread id, sent along
 * with every call; null stands for a host that sends none. Returns {tools, call(tool, args), request(method, params), close()}.
 */
export async function openBus(t, fleet, { env = {}, thread = null } = {}) {
  const { HOME, PATH, LANG, TERM, TMPDIR, SHELL, USER, LOGNAME, CODEX_SOMA_HOME } = fleet.world.env;
  const child = spawn(process.execPath, [BUS], {
    cwd: fleet.world.dir, stdio: ['pipe', 'pipe', 'pipe'],
    env: { HOME, PATH, LANG, TERM, TMPDIR, SHELL, USER, LOGNAME, CODEX_SOMA_HOME, ...env },
  });
  const waiting = new Map();
  let id = -1;
  let buffer = '';
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const ended = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal, stderr })); });
  ended.then(() => { for (const answer of waiting.values()) answer({ error: { code: 0, message: `the bus exited: ${stderr}` } }); });
  t.after(() => child.kill('SIGKILL'));

  const request = (method, params) => new Promise((resolve) => {
    id += 1;
    waiting.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const discover = await request('server/discover', { _meta: {} });
  if (discover.error?.code !== -32601) throw new Error(`server/discover got ${JSON.stringify(discover)}, not error -32601`);
  const hello = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.174.0' } });
  if (hello.result?.protocolVersion !== '2025-06-18') throw new Error(`initialize got ${JSON.stringify(hello)}`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const { result: { tools } } = await request('tools/list', {});
  return {
    pid: child.pid, child, ended, request, tools: tools.map((tool) => tool.name), definitions: tools,
    async call(tool, args = {}) {
      const _meta = thread ? { threadId: thread, 'x-codex-turn-metadata': { thread_id: thread, session_id: thread } } : { progressToken: 1 };
      const reply = await request('tools/call', { _meta, name: tool, arguments: args });
      if (reply.error) throw new Error(`${tool} got protocol error ${reply.error.code}: ${reply.error.message}`);
      return JSON.parse(reply.result.content[0].text);
    },
    close() {
      child.stdin.end();
      return ended;
    },
  };
}
