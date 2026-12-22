// What a lead's runner and the orchestrator's have in common: one codex thread, run turn by turn, watched and metered.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyFailure, familyOf, leadEnv, plain, processDeps, renderEvent, runCodex } from './codex.mjs';
import { loadConfig } from './config.mjs';
import { appendEvent } from './events.mjs';
import { readJson, sameStart, withLock, writeJsonAtomic } from './fsutil.mjs';
import { BEAT_MS, endAll, endOfLife, lineAbout } from './leftovers.mjs';
import { paths } from './paths.mjs';
import { budgetVerdict, createTail, estTokens, findRollout } from './usage.mjs';

export const BUS = fileURLToPath(new URL('../bin/codex-soma-bus.mjs', import.meta.url));
export const agentDeps = Object.freeze({ ...processDeps, print: (line) => console.log(line) });

const CHECK_MS = 1000;
/** Two looks at a turn are never further apart than this, unless the machine slept. Then nobody worked. */
const LONGEST_GAP_MS = 60_000;

/** Create a file nobody has created yet. False when it exists. */
export function createOnce(file, value) {
  try {
    writeFileSync(file, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
}

/** Why somebody wants this lead to stop, in their words. The file counts whatever is in it. */
export function stopReason(file) {
  try {
    return readJson(file).reason ?? 'stopped on request';
  } catch {
    return 'stopped on request';
  }
}

/**
 * Subclasses say what is special about them: `saveThread(id)`, `caps()`, `whyStop()`, and, if they care, `look()` before
 * each metering, `onWarn(verdict, caps)`, `onTrip(verdict, caps)`, `onQuiet(minutes)` and `onBlind()`.
 */
export class Agent {
  constructor({ home, env, deps, files }) {
    Object.assign(this, { home, env, deps, files, paths: paths(home), threadId: null, shutdown: false });
    this.config = loadConfig(home).config;
    const start = deps.pidStart(deps.pid);
    // `since`: processes of this lead that were started after it may still be around.
    this.state = { pid: deps.pid, start, since: start, phase: 'starting', codex: null, children: [], turn: null, last_event_at: null };
    this.used = readJson(files.usage, { missing: {} });
    this.activeMs = (this.used.active_minutes ?? 0) * 60_000;
  }

  look() {}
  onWarn() {}
  onTrip() {}
  onQuiet() {}
  onBlind() {}

  /** For the pane and the log. What a lead has reported or named can be in it, so it is made harmless here. */
  say(text) { this.deps.print(`[${new Date(this.deps.now()).toTimeString().slice(0, 8)}] ${plain(text)}`); }

  /** Update runner.json, where the watchdog and the CLI see what this process is doing. */
  note(changes) {
    Object.assign(this.state, changes);
    this.beatAt = this.deps.now();
    writeJsonAtomic(this.files.runner, { ...this.state, beat: this.beatAt });
  }

  /** The same in a long wait. Whoever has to tidy up after us one day goes by our last sign of life. */
  beat() {
    if (this.deps.now() - this.beatAt < BEAT_MS) return;
    try { this.note({}); } catch { /* it is tried again, and nothing depends on a single one */ }
  }

  event(type, lead, payload) { return appendEvent(this.home, 'fleet', { type, lead, payload }, this.deps); }

  get stopRequested() { return existsSync(this.files.stop); }

  /** Does the whole fleet stop? A process that is just being started can't hear a signal yet, so there is also a note. */
  get leaving() { return this.shutdown || existsSync(this.paths.halt); }

  /** Do something long that can be interrupted: `work` gets a signal for when somebody wants us to stop. */
  async interruptible(work) {
    const controller = new AbortController();
    const watch = setInterval(() => {
      this.beat();
      if (this.leaving || this.stopRequested) controller.abort();
    }, 100);
    try {
      return await work(controller.signal);
    } finally {
      clearInterval(watch);
    }
  }

  /**
   * Show that we live, then end what a dead predecessor left: codex, or one of its commands. Until all are gone, our own record
   * names them, in case we die too. What was started long after its last sign of life may be the operator's.
   */
  async cleanUp() {
    const old = readJson(this.files.runner, { missing: null });
    if (!old || (old.pid === this.deps.pid && sameStart(old.start ?? 0, this.state.start))) {
      this.note({});
      return;
    }
    this.note({ codex: old.codex ?? null, children: old.children ?? [], since: old.since ?? old.start });
    await this.endAll({ until: endOfLife(this.files, null, this.deps, { runner: old }) });
    this.note({ codex: null, children: [], since: this.state.start });
  }

  endAll({ until = endOfLife(this.files, null, this.deps) } = {}) { return endAll(this.files, { until, say: (line) => this.say(line) }, this.deps); }

  /** Codex ends what a turn left in the background, but not a program that has detached itself. Nobody would ever end that. */
  async tidy() {
    await this.endAll();
    this.note({ children: [], phase: 'ended' });
  }

  /** Sleep in small steps. True when a stop or shutdown came in meanwhile. */
  async rest(ms, stepMs = CHECK_MS) {
    const until = this.deps.now() + ms;
    for (;;) {
      this.beat();
      if (this.leaving || this.stopRequested) return true;
      const left = until - this.deps.now();
      if (left <= 0) return false;
      await this.deps.sleep(Math.min(stepMs, left));
    }
  }

  // ---- the meter

  readUsage() {
    if (!this.tail && this.threadId) {
      const rollout = findRollout(this.env.CODEX_HOME || join(this.env.HOME ?? '', '.codex'), this.threadId);
      if (rollout) this.tail = createTail(rollout);
    }
    const seen = this.tail?.poll() ?? { usage: null, rate: null };
    if (seen.usage || !this.reported) return seen;
    // No rollout to read. Codex's own total at the end of a turn is late, but it is not nothing.
    const { input_tokens: input = 0, cached_input_tokens: cached = 0, output_tokens: output = 0 } = this.reported;
    if (!this.used.blind) this.onBlind();
    this.used.blind = true;
    return { usage: { input, cached, output, requests: this.used.requests ?? 0, est_tokens: estTokens({ input, cached, output }) }, rate: seen.rate };
  }

  /** Count the time since the last call as time the turn was running. */
  passTime() {
    const now = this.deps.now();
    const passed = Math.min(now - this.lookedAt, LONGEST_GAP_MS);
    this.lookedAt = now;
    this.activeMs += passed;
    this.quietMs += passed;
  }

  /** Bring usage.json up to date and act on a budget that is nearly or completely spent. */
  meter() {
    const now = this.deps.now();
    const { usage, rate } = this.readUsage();
    const active_minutes = this.activeMs / 60_000;
    this.look();
    const caps = this.caps();
    const verdict = budgetVerdict(usage ?? this.used, active_minutes, caps);
    this.used = {
      ...this.used, ...usage, rate: rate ?? this.used.rate ?? null, thread_id: this.threadId, active_minutes, budget: caps,
      by: verdict.by, pct: verdict.pct, at: now,
    };
    if (verdict.state === 'warn') {
      const level = `${caps.tokens}/${caps.requests}/${caps.active_minutes}`;
      if (this.used.warned_at !== level) this.onWarn(verdict, caps);
      this.used.warned_at = level;
    }
    writeJsonAtomic(this.files.usage, this.used);
    if (verdict.state === 'trip') this.onTrip(verdict, caps);
  }

  usedOf(cap) { return cap === 'tokens' ? this.used.est_tokens : Math.round(this.used[cap] ?? 0); }

  shareText({ by, pct }, caps) { return `${Math.floor(pct * 100)} % of the ${by.replace('_', ' ')} (${this.usedOf(by)} of ${caps[by]})`; }

  // ---- one turn

  /** Keep a list of all that codex has started, for as long as it is there. Whoever is on it ends with this agent. */
  async noteFamily(pid) { this.note({ children: await familyOf(pid, this.state.children, this.deps).catch(() => this.state.children) }); }

  onEvent(event, run) {
    this.state.last_event_at = this.deps.now();
    this.quietMs = 0;
    const line = renderEvent(event);
    if (line) this.deps.print(line);
    if (event.kind === 'thread') {
      this.sawThread = true;
      if (!this.threadId) {
        this.threadId = event.threadId;
        this.saveThread(event.threadId);
      } else if (event.threadId !== this.threadId) {
        // Codex started an empty thread instead of resuming ours. Everything we know is in the other one.
        this.wrongThread = event.threadId;
        void run.stop('thread');
      }
    } else if (event.kind === 'completed') {
      this.reported = event.usage;
      this.turnCompleted = true;
    } else if (event.kind === 'failed') {
      this.failedMessage = event.message;
    }
  }

  /** Run codex once and watch it: {stopped, failure, completed}. */
  async codexTurn({ turn, argv, cwd }) {
    Object.assign(this, { failedMessage: null, turnCompleted: false, sawThread: false, wrongThread: null, reported: null, lookedAt: this.deps.now(), quietMs: 0 });
    let run;
    run = runCodex({
      argv, cwd, env: leadEnv(this.env, { tmp: this.files.tmp }), turnsFile: this.files.turns, stderrFile: this.files.stderr,
      onEvent: (event) => this.onEvent(event, run), onEnded: (ended) => { for (const one of ended) this.say(lineAbout(one)); }, graceMs: this.config.stop_grace_s * 1000, deps: this.deps,
    });
    this.note({ phase: 'turn', turn, codex: run.pid ? { pid: run.pid, start: this.deps.pidStart(run.pid) } : null, last_event_at: this.deps.now() });
    let ended = null;
    const done = run.done.then((result) => { ended = result; });
    const meterMs = this.config.meter_interval_s * 1000;
    let meterAt = 0;
    let quietReported = false;
    try {
      while (!ended) {
        this.passTime();
        const why = this.whyStop();
        if (why) void run.stop(why);
        if (this.deps.now() >= meterAt) {
          this.meter();
          await this.noteFamily(run.pid);
          meterAt = this.deps.now() + meterMs;
        }
        if (this.quietMs >= this.config.stall_minutes * 60_000 && !quietReported) {
          quietReported = true;
          this.onQuiet(Math.round(this.quietMs / 60_000));
        }
        const pause = new AbortController();
        await Promise.race([done, this.deps.sleep(Math.min(CHECK_MS, meterMs), { signal: pause.signal }).catch(() => {})]);
        pause.abort();
      }
    } catch (e) {
      await run.stop('trouble'); // or codex would go on, and nobody would count what it uses
      throw e;
    }
    if (ended.stopped) await run.stop(); // it also ends what codex left running
    if (ended.trouble) throw ended.trouble;
    this.passTime();
    this.meter();
    this.note({ phase: 'deciding', codex: null });
    await this.noteFamily(null); // codex has ended the rest
    return { stopped: ended.stopped, failure: this.failureOf(ended), completed: this.turnCompleted };
  }

  failureOf(ended) {
    if (this.wrongThread) {
      return { class: 'thread', message: `codex started thread ${this.wrongThread} instead of resuming ${this.threadId}, so it was stopped. The history is in the old thread.` };
    }
    if (ended.stopped) return null;
    return classifyFailure({
      exitCode: ended.exitCode, signal: ended.signal, failedMessage: this.failedMessage, stderr: ended.stderr, sawThread: this.sawThread,
      rate: this.used.rate, now: this.deps.now(), fallbackMs: this.config.usage_limit_fallback_s * 1000,
    });
  }
}

/** Run `live()` of an agent as the only one of its kind, and let a signal end it in good order. */
export function alone(make, { files, deps }) {
  return withLock(files.runnerLock, async () => {
    const agent = make();
    const quit = () => { agent.shutdown = true; };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, quit);
    try {
      return await agent.live();
    } finally {
      for (const signal of signals) process.off(signal, quit);
    }
  }, { timeoutMs: 2000, deps });
}
