// The headless orchestrator: one codex thread that gets a turn whenever something happened that needs a decision.
// This process, not the bus of a single turn, holds the lease.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { Agent, BUS, agentDeps, alone } from './agent.mjs';
import { isThreadId, orchArgv } from './codex.mjs';
import { loadConfig } from './config.mjs';
import { LOOK_AT, UNMEASURED } from './digest.mjs';
import { commitCursors, isUrgent, unread } from './events.mjs';
import { readJson, writeJsonAtomic, writeTextAtomic } from './fsutil.mjs';
import { acquire, heartbeat, readLease, release } from './lease.mjs';
import { paths } from './paths.mjs';
import { limitsOf, mustHold, profileOf } from './sandbox.mjs';
import { budgetVerdict } from './usage.mjs';

const TEMPLATE = new URL('../prompts/orchestrator.md', import.meta.url);
const LOOK_MS = 500;
const HEARTBEAT_MS = 30_000;

/** Trouble of the orchestrator itself has no lead. Waking for it would only cause it again. */
const isOwn = ({ type, lead }) => lead === null && ['BUDGET', 'LEAD_FAILED', 'METER_BLIND'].includes(type);

/** Do these events call for a turn? `orch_wake_on` knows one setting so far: "urgent". */
export const shouldWake = (events, _config) => events.some((event) => isUrgent(event) && !isOwn(event));

const quoted = (text) => text.split('\n').map((line) => `> ${line}`.trimEnd()).join('\n');

export function orchPrompt(events) {
  const told = events.filter(({ type }) => type === 'TELL').map(({ payload }) => quoted(payload.text));
  const news = events.filter((event) => event.type !== 'TELL' && isUrgent(event)).map(({ type, lead }) => `- ${lead ?? 'fleet'}: ${type}`);
  return [
    ...(told.length > 0 ? [`The operator says:\n\n${told.join('\n\n')}`] : []),
    ...(news.length > 0 ? [`What happened:\n${news.join('\n')}`] : []),
    'Start with soma_inbox, which has all of it in full. Deal with everything, then end your turn.',
  ].join('\n\n');
}

class Orchestrator extends Agent {
  constructor({ fresh, force, ...agent }) {
    super({ ...agent, files: paths(agent.home).orch });
    this.force = force;
    const before = readJson(this.files.runner, { missing: {} });
    if (fresh) rmSync(this.files.usage, { force: true });
    if (fresh) Object.assign(this, { used: {}, activeMs: 0 });
    this.threadId = !fresh && isThreadId(before.thread_id) ? before.thread_id : null;
    // `owed`: news that a turn was given and did not get to the end of. The inbox may count it as read.
    Object.assign(this.state, { session: before.session ?? `orch-${randomUUID()}`, thread_id: this.threadId, owed: before.owed ?? [] });
  }

  saveThread(thread_id) { this.note({ thread_id }); }

  caps() { return { tokens: this.config.orch.tokens, requests: 0, active_minutes: 0 }; }

  onTrip(verdict, caps) {
    if (this.used.tripped_at === caps.tokens) return;
    this.used.tripped_at = caps.tokens;
    this.event('BUDGET', null, { pct: 100, by: 'tokens', used: this.usedOf('tokens'), caps });
    this.say(`budget spent: ${this.shareText(verdict, caps)}. Raise orch.tokens in codex-soma.json, or start over with "codex-soma orch --new"`);
  }

  get broke() { return budgetVerdict(this.used, 0, this.caps()).state === 'trip'; }

  whyStop() {
    if (this.stopRequested) return 'stop';
    if (this.leaving) return 'shutdown';
    if (!this.keepLease()) return 'demoted';
    return this.broke ? 'budget' : null;
  }

  /** Show now and then that we are still here. False when somebody else has taken the fleet. */
  keepLease() {
    if (this.demoted) return false;
    const lease = readLease(this.home);
    if (lease?.holder_id !== this.state.session) {
      this.say(`handing over: the fleet is now held by ${lease?.holder_id ?? 'nobody'}`);
      this.demoted = true;
      return false;
    }
    if (this.deps.now() - lease.heartbeat_at >= HEARTBEAT_MS) {
      try {
        heartbeat(this.home, this.state.session, this.deps);
      } catch (e) {
        if (e.code !== 'E_NOT_HOLDER') throw e; // taken in this very moment; the next look sees by whom
      }
    }
    return true;
  }

  /** News that needs a decision and that no orchestrator has read yet, or not to the end. */
  news() {
    const inbox = new Set(unread(this.home, 'orch', { limit: Infinity }).events.map(({ id }) => id));
    const { events, cursors } = unread(this.home, 'orch-wake', { limit: Infinity });
    return { events: events.filter((event) => (inbox.has(event.id) || this.state.owed.includes(event.id)) && shouldWake([event], this.config)), cursors };
  }

  async turn(events) {
    const turn = String(this.deps.now());
    const { model, effort } = this.config.orch;
    const instructions = readFileSync(TEMPLATE, 'utf8');
    writeTextAtomic(this.files.instructions, instructions);
    let limits;
    try {
      limits = await limitsOf(this.home, this.config, undefined, { env: this.env });
      await mustHold(limits, { dir: this.home, tmp: this.files.tmp, env: this.env, readOnly: true });
    } catch (e) {
      return { failure: { class: 'config', message: e.message } };
    }
    const profile = profileOf(limits, { readOnly: true });
    this.note({ owed: events.map(({ id }) => id) });
    this.say(`turn: ${events.map(({ type, lead }) => (lead ? `${lead} ${type}` : type)).join(', ')}`);
    return this.codexTurn({
      turn, cwd: this.home,
      argv: orchArgv({
        threadId: this.threadId, prompt: orchPrompt(events), model, effort, instructions, profile, shell: limits.shell,
        bus: { node: process.execPath, script: BUS, env: { CODEX_SOMA_HOME: this.home, CODEX_SOMA_ROLE: 'orch', CODEX_SOMA_ORCH_SESSION: this.state.session, CODEX_SOMA_TURN: turn } },
      }),
    });
  }

  /** How long to wait before the same news is tried again, or null when trying again is pointless. */
  delayAfter({ class: name, until }, retries) {
    const delays = this.config.retry_delays_s;
    if (name === 'usage-limit') return Math.max(0, until - this.deps.now());
    return ['auth', 'bus', 'config'].includes(name) ? null : delays[Math.min(retries, delays.length - 1)] * 1000;
  }

  async live() {
    await this.cleanUp();
    rmSync(this.files.stop, { force: true });
    this.note({ phase: 'idle' });
    const taken = acquire(this.home, { holder_id: this.state.session, kind: 'headless', pid: this.deps.pid }, { force: this.force, deps: this.deps, staleMs: this.config.lease_stale_s * 1000 });
    if (!taken.ok) {
      this.say(`the fleet is held by ${taken.holder.holder_id} (${taken.holder.kind}). Take it over with "codex-soma orch --force"`);
      return 'refused';
    }
    this.say('orchestrator ready');
    const why = await this.serve(); // if this throws, the lease stays, and tells the watchdog that nobody meant to end it
    await this.tidy();
    this.note({ phase: 'stopped' });
    if (!this.demoted) release(this.home, this.state.session, this.deps);
    return why;
  }

  /** Take in changed settings. A mistake in them must not end the orchestrator, so the old ones hold until it is gone. */
  reload() {
    try {
      this.config = loadConfig(this.home).config;
      this.mistake = null;
    } catch (e) {
      if (this.mistake !== e.message) this.say(`${e.message}. The old settings stay in force`);
      this.mistake = e.message;
    }
  }

  async serve() {
    let since = null;
    let retries = 0;
    for (;;) {
      this.reload();
      if (this.stopRequested || this.leaving) {
        rmSync(this.files.stop, { force: true });
        return 'stopped';
      }
      if (!this.keepLease()) return 'demoted';
      const { events, cursors } = this.news();
      const resting = this.used.unmeasured ? 'unmeasured' : this.broke ? 'out-of-budget' : null;
      if (events.length > 0 && resting) {
        if (this.state.phase !== resting) this.note({ phase: resting });
      } else if (events.length > 0) {
        since ??= this.deps.now();
        if (this.deps.now() - since >= this.config.orch_coalesce_s * 1000) {
          since = null;
          const { stopped, failure, completed } = await this.turn(events);
          this.note({ phase: 'idle' });
          if (stopped === 'blind') this.restForGood();
          if (completed) {
            commitCursors(this.home, 'orch-wake', cursors);
            this.note({ owed: [] });
            retries = 0;
          } else if (failure) {
            if (failure.class === 'thread') { // its memory is lost; the state of the fleet is not
              this.note({ thread_id: this.threadId = null });
              this.tail = null; // or the meter would go on reading the old thread
            }
            const delay = this.delayAfter(failure, retries);
            if (delay === null) {
              this.event('LEAD_FAILED', null, { class: failure.class, message: failure.message });
              return 'failed';
            }
            retries += 1;
            this.say(`${failure.class}: ${failure.message}. Trying again in ${Math.round(delay / 1000)} s`);
            await this.patience(delay);
          }
          continue;
        }
      }
      await this.rest(LOOK_MS, LOOK_MS);
    }
  }

  /** No more turns until a person has looked at it, whoever starts this again: "codex-soma orch" takes the mark away. */
  restForGood() {
    this.used.unmeasured = true;
    writeJsonAtomic(this.files.usage, this.used);
    this.say(`${UNMEASURED}, so there are no more turns. ${LOOK_AT}, then: codex-soma orch --stop, and codex-soma orch`);
  }

  /** Wait without letting go of the lease. */
  async patience(ms) {
    const until = this.deps.now() + ms;
    while (this.deps.now() < until && this.keepLease()) if (await this.rest(Math.min(1000, until - this.deps.now()))) return;
  }
}

/**
 * Run the headless orchestrator until it is stopped (`codex-soma orch-runner`). `fresh` starts a new thread with an unused
 * budget, `force` takes the fleet from whoever holds it. Resolves with why it ended.
 */
export async function runOrch({ home, env = process.env, deps = agentDeps, fresh = false, force = false }) {
  const files = paths(home).orch;
  mkdirSync(files.tmp, { recursive: true });
  return alone(() => new Orchestrator({ home, env, deps, fresh, force }), { files, deps });
}
