// The watchdog: starts leads, revives them, has finished work checked, and tells people. docs/plan.md §6.
//
// A tick only looks at files and processes and starts things. It never waits for one of them, because every other lead
// would wait with it. All it knows between ticks is on disk, so a new watchdog simply goes on.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOnce, stopReason } from './agent.mjs';
import { isAside } from './aside.mjs';
import { plain, processDeps } from './codex.mjs';
import { loadConfig, settingsOf, variablesIn } from './config.mjs';
import { LOOK_AT, UNMEASURED, composeDigest, notSigned, writeDigest } from './digest.mjs';
import { appendEvent, commitCursors, isUrgent, readStream, unread, wantsToast } from './events.mjs';
import { NO_REPO, getRow, holdsSlot, nextQueued, readFleet, transition, tryAcquireSlot, updateFleet, waitsFor } from './fleet.mjs';
import { needDeps, readJson, sameStart, withLock, writeJsonAtomic } from './fsutil.mjs';
import { budgetFor } from './harness.mjs';
import { readLease } from './lease.mjs';
import { endAll, endOfLife, logTo, troubleOf } from './leftovers.mjs';
import { answerTo, pending, post } from './mailbox.mjs';
import { toast, wake } from './notify.mjs';
import { ensureTree, paths } from './paths.mjs';
import { createTmux, serviceEnv } from './tmux.mjs';
import { budgetVerdict, pressure } from './usage.mjs';
import { isAbout } from './verify.mjs';
import { readTree, sharedLock } from './worktree.mjs';

const CLI = fileURLToPath(new URL('../bin/codex-soma.mjs', import.meta.url));
const GATE_ROUNDS = 2;
const PROVEN_MS = 30 * 60_000; // an orchestrator that has lived this long was no failed start
const SLOW = 10; // how many times launch_grace_s a runner may take whose pane is alive
const GATE_TRIES = 3;
const STALE_LOCK_MS = 60_000;
const TAIL_LINES = 12;
const NEEDED = [
  'home', 'env', 'now', 'pid', 'isAlive', 'pidStart', 'sleepSync', 'memory', 'kill', 'tmux', 'launchRunner', 'launchOrch', 'startGate', 'endAll', 'toast', 'wake',
];

const oneLine = (text) => plain(text).replace(/\s+/g, ' ').trim();
const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
const commits = (n) => `${n} commit${n === 1 ? '' : 's'}`;

/** What a notification says about an event: [title, body]. */
function describe({ type, lead, payload }) {
  switch (type) {
    case 'NEEDS_INPUT': return [`${lead} needs an answer`, payload.question];
    case 'ERROR': return [`${lead} can't finish`, payload.message];
    case 'SETUP_FAILED': return [`${lead} could not start`, `${payload.reason}: ${payload.message ?? payload.files?.join(', ') ?? ''}`];
    case 'GATE_FAILED': return [`${lead} failed its checks`, payload.reasons[0]];
    case 'BUDGET': return [`${lead ?? 'the orchestrator'} is out of budget`, `cap reached: ${payload.by}`];
    case 'STALLED': if (payload.kind === NO_REPO) return [`${lead} can't be checked`, `its repository "${payload.repo}" is no longer in the settings`];
      return [`${lead} is stalled`, payload.kind === 'quiet' ? `no output for ${payload.minutes} minutes` : `${payload.nudges} turns without a report`];
    case 'METER_BLIND': return [`${lead ?? 'the orchestrator'} was stopped`, `${UNMEASURED}. ${LOOK_AT}`];
    case 'LIMITED': return ['usage limit', `no new leads until ${clock(payload.resets_at)}`];
    case 'GAVE_UP': return [`${lead} was given up`, payload.reason];
    case 'LEAD_FAILED': return [`${lead ?? 'the orchestrator'} failed`, payload.message];
    case 'WATCHDOG_ERROR': return ['trouble in the watchdog', `${payload.phase}${lead ? ` (${lead})` : ''}: ${payload.error}`];
    case 'FLEET_DRAINED': return ['nothing left to run', Object.entries(payload.counts).map(([status, n]) => `${n} ${status}`).join(', ')];
    default: return [`${lead ?? 'fleet'}: ${type}`, ''];
  }
}

class Tick {
  constructor(deps) {
    this.deps = deps;
    this.home = deps.home;
    this.paths = paths(deps.home);
    this.now = deps.now();
    this.actions = [];
    this.errors = [];
  }

  event(type, lead, payload) {
    this.actions.push(`${lead ? `${lead} ` : ''}${type}`);
    return appendEvent(this.home, 'fleet', { type, lead, payload }, this.deps);
  }

  /** Run one step. Its failure is reported and stays its own. The same failure is written to the log only once. */
  async guard(phase, lead, step) {
    const said = (this.deps.memory.said ??= new Map());
    const key = `${phase}/${lead ?? ''}`;
    try {
      const result = await step();
      said.delete(key);
      return result;
    } catch (e) {
      const error = e.message;
      this.errors.push({ phase, lead, error });
      if (said.get(key) !== error) {
        said.set(key, error);
        appendEvent(this.home, 'fleet', { type: 'WATCHDOG_ERROR', lead, payload: { phase, error } }, this.deps);
      }
      return undefined;
    }
  }

  async each(phase, statuses, step) {
    for (const row of this.fleet.tasks.filter(({ status }) => statuses.includes(status))) await this.guard(phase, row.id, () => step(row));
  }

  /** Change a row, unless a runner or the operator has moved it on since this tick read it. */
  change(row, edit) {
    return updateFleet(this.home, (fleet) => {
      const current = getRow(fleet, row.id);
      if (current?.status !== row.status) return null;
      edit(current);
      return structuredClone(current);
    }).result;
  }

  /** The row as it is now, or null when somebody has moved it on since this tick read the fleet. */
  still(row) {
    const now = getRow(readFleet(this.home), row.id);
    return now?.status === row.status ? now : null;
  }

  move(row, status, { reason = null, patch } = {}) {
    const moved = this.change(row, (current) => transition(current, status, { reason, now: this.now, patch }));
    if (moved) this.actions.push(`${row.id} → ${status}`);
    return moved;
  }

  /** Is this recorded process still there? When that can't be found out, assume so: a second runner does more harm. */
  runs({ pid, start } = {}) {
    if (!pid || !this.deps.isAlive(pid)) return false;
    try {
      const now = this.deps.pidStart(pid);
      return now !== null && sameStart(now, start);
    } catch {
      return true;
    }
  }

  async launch(id) {
    this.state.last_launch_at = this.deps.now();
    await this.deps.launchRunner(id);
  }

  // ---- phases

  async census() {
    await this.guard('config', null, () => { this.deps.memory.config = loadConfig(this.home).config; });
    this.config = this.deps.memory.config;
    if (this.config) this.checkVariables();
    this.state = readJson(this.paths.watchdog, { missing: {} });
    if (!this.config) return false;
    return Boolean(await this.guard('fleet', null, () => {
      this.reload();
      return true;
    }));
  }

  reload() { this.fleet = readFleet(this.home); }

  /**
   * The values of what `env` names come from the shell in which the fleet was started, so a name that is added later has none. That
   * is said once. About those that had none from the start, `codex-soma up` has said so.
   */
  checkVariables() {
    const { memory, env } = this.deps;
    const missing = variablesIn(this.config).filter((name) => !env[name]);
    memory.told ??= new Set(missing);
    const fresh = missing.filter((name) => !memory.told.has(name));
    if (fresh.length === 0) return;
    for (const name of fresh) memory.told.add(name);
    const error = `nobody gets ${fresh.join(', ')}: named in "env", but not in the shell in which the fleet was started. Set it there, then: codex-soma down, and codex-soma up`;
    this.event('WATCHDOG_ERROR', null, { phase: 'settings', error });
  }

  async revive(seen) {
    const files = this.paths.lead(seen.id);
    const last = readJson(files.runner, { missing: {} });
    const alive = this.runs(last);
    // A runner moves its row and exits. Read the row after looking for the runner, or a finished lead passes for a dead one.
    const row = this.still(seen);
    if (!row) return;
    const launched = row.launched_at ?? 0;
    if (alive) {
      // It was slower than we were patient, so that was no death.
      if (row.not_before !== null) this.change(row, (current) => Object.assign(current, { attempts: row.attempts - 1, not_before: null }));
      return;
    }
    const starting = this.sessions.some(({ session, dead }) => session === `lead-${row.id}` && !dead);
    if (this.now - launched < this.config.launch_grace_s * 1000 * (starting ? SLOW : 1)) return;
    if (existsSync(files.stop)) {
      await this.endAll(row);
      this.stop(row, files.stop);
      return;
    }
    const cooldown = this.config.revive.cooldown_s;
    const shutDown = last.phase === 'stopped' && last.beat > launched;
    if (row.status === 'waiting' || shutDown) {
      if (!shutDown && this.now - launched < cooldown[0] * 1000) return;
      if (this.change(row, (current) => { current.launched_at = this.now; })) {
        this.event('REVIVED', row.id, { attempt: row.attempts });
        await this.launch(row.id);
      }
      return;
    }
    if (row.not_before === null) {
      const tail = await this.deps.tmux.capture(`lead-${row.id}`, TAIL_LINES) ?? '';
      const said = last.phase === 'died' && last.beat > launched; // it could still say so itself
      if (!said) this.event('LEAD_DEAD', row.id, { attempt: row.attempts + 1, tail: plain(tail).trimEnd().split('\n').slice(-TAIL_LINES).join('\n') });
      if (row.attempts >= this.config.revive.max) {
        await this.endAll(row); // no other runner comes to do it
        this.event('GAVE_UP', row.id, { attempts: row.attempts, reason: `the runner died ${row.attempts + 1} times` });
        this.move(row, 'failed', { reason: 'given up after repeated deaths' });
      } else {
        const wait = cooldown[Math.min(row.attempts, cooldown.length - 1)] * 1000;
        this.change(row, (current) => Object.assign(current, { attempts: row.attempts + 1, not_before: this.now + wait }));
      }
    } else if (this.now >= row.not_before && this.change(row, (current) => Object.assign(current, { launched_at: this.now, not_before: null }))) {
      this.event('REVIVED', row.id, { attempt: row.attempts });
      await this.launch(row.id);
    }
  }

  /**
   * A headless orchestrator that ends in good order gives its lease back. One that has not is started again. Each start can
   * cost a turn, so the pauses grow. They are counted in memory: when nothing can be written, this must not start one every tick.
   */
  async reviveOrch() {
    const lease = readLease(this.home);
    const { memory } = this.deps;
    if (lease?.kind !== 'headless') return;
    if (this.runs({ pid: lease.pid, start: lease.pid_start })) {
      if (memory.orch && this.now - memory.orch.at > PROVEN_MS) memory.orch = null;
      return;
    }
    const { at, times } = memory.orch ?? { at: 0, times: 0 };
    const waits = [this.config.launch_grace_s, ...this.config.revive.cooldown_s];
    if (this.now - at < Math.max(waits[0], waits[Math.min(times, waits.length - 1)]) * 1000) return;
    memory.orch = { at: this.now, times: times + 1 };
    this.event('REVIVED', null, { attempt: times + 1 });
    await this.deps.launchOrch();
  }

  verdict(row) {
    const used = readJson(this.paths.lead(row.id).usage, { missing: null });
    return used && budgetVerdict(used, used.active_minutes ?? 0, budgetFor(row, this.config));
  }

  /** The runner enforces the budget. This is for one that no longer does. */
  budget(row) {
    const verdict = this.verdict(row);
    if (verdict?.state !== 'trip') return;
    const flag = this.paths.lead(row.id).budgetTripped;
    if (!existsSync(flag) && createOnce(flag, { at: this.now, by: verdict.by, pct: verdict.pct })) {
      this.event('BUDGET', row.id, { pct: 100, by: verdict.by, caps: budgetFor(row, this.config) });
    }
  }

  /**
   * Ask a worker to stop, once, and give it a moment: it has moved files of the lead, and puts them back. True while there is
   * hope that it does.
   */
  asked(row, gate) {
    if (!['starting', 'running'].includes(gate.state) || !this.runs(gate)) return false;
    const asked = (this.deps.memory.asked ??= new Map());
    const key = `${row.id} ${gate.pid}`;
    if (!asked.has(key)) {
      asked.set(key, this.now);
      this.deps.kill(gate.pid, 'SIGTERM');
    }
    return this.now - asked.get(key) < (this.config.stop_grace_s + 5) * 1000;
  }

  /**
   * A check that was killed can't put back the files of the lead that it had moved aside. A worker does that before the task is
   * said to be over. True while it is at it. When it fails for good, somebody has to know where they are.
   */
  async putsBack(row) {
    const files = this.paths.lead(row.id);
    const workers = (this.deps.memory.workers ??= new Map());
    const { tries, ...worker } = workers.get(row.id) ?? { tries: 0 };
    if (isAside(files) && this.runs(worker)) return true;
    if (isAside(files) && tries < GATE_TRIES) {
      workers.set(row.id, { ...await this.deps.startGate(row.id, { onlyPutBack: true }), tries: tries + 1 });
      return true;
    }
    workers.delete(row.id);
    if (isAside(files)) {
      const error = `files of this lead that were moved aside for a check could not be put back. They are in ${join(files.aside, 'files')}`;
      this.event('WATCHDOG_ERROR', row.id, { phase: 'gate', error });
    }
    return false;
  }

  async gate(row) {
    const files = this.paths.lead(row.id);
    const round = row.gate_rounds + 1;
    const found = readJson(files.gate, { missing: {} });
    const gate = isAbout(row, found) ? found : { tries: 0, verify_files: found.verify_files };
    if (existsSync(files.stop)) {
      if (this.asked(row, gate)) return;
      await this.endAll(row);
      if (!await this.putsBack(row)) this.stop(row, files.stop);
      return;
    }
    if (gate.state === 'done') {
      await this.judge(row, gate);
      return;
    }
    if (gate.state === 'running' && this.runs(gate)) return;
    if (gate.state === 'starting' && this.now - gate.at < this.config.launch_grace_s * 1000 * (this.runs(gate) ? SLOW : 1)) return;
    if (gate.state === 'running' || gate.state === 'starting') await this.endAll(row); // its sandbox lives on, and the command in it
    if (!Object.hasOwn(this.config.repos, row.repo)) {
      if (row.reason !== NO_REPO && this.change(row, (current) => { current.reason = NO_REPO; })) this.event('STALLED', row.id, { kind: NO_REPO, repo: row.repo });
      return;
    }
    if (row.reason === NO_REPO) {
      this.change(row, (current) => { current.reason = null; });
      gate.tries = 0;
    }
    if (gate.tries >= GATE_TRIES) {
      if (await this.putsBack(row)) return;
      const why = `The checks could not be run: ${gate.message ?? 'the process that runs them died'}`;
      this.event('GATE_FAILED', row.id, { round, final: true, reasons: [why] });
      this.move(row, 'failed', { reason: 'the checks could not be run' });
      return;
    }
    if (gate.state === 'error') { // something of ours was in the way; it may take a moment to pass
      const delays = this.config.retry_delays_s;
      if (this.now - gate.at < (delays[Math.min(gate.tries, delays.length) - 1] ?? 0) * 1000) return;
    }
    const starting = { state: 'starting', round, launched_at: row.launched_at, tries: gate.tries + 1, at: this.now, verify_files: gate.verify_files ?? [] };
    writeJsonAtomic(files.gate, starting);
    const worker = await this.deps.startGate(row.id);
    if (worker && readJson(files.gate).state === 'starting') writeJsonAtomic(files.gate, { ...starting, ...worker }); // it has not said anything itself yet
    this.actions.push(`${row.id} checks started`);
  }

  async judge(row, { round, pass, reasons, verify, facts, verify_files, at }) {
    if (!this.still(row)) return;
    const patch = { gate_result: { round, pass, reasons, verify, facts, verify_files, at } };
    this.event('VERIFY', row.id, { status: verify.status, source: verify.source, exit_code: verify.exit_code, secs: verify.secs, round, ...(verify.setup_changed && { setup_changed: verify.setup_changed }) });
    if (pass && pending(this.home, row.id).some(({ kind }) => kind !== 'budget')) { // an order that came while the checks ran
      if (this.move(row, 'running', { reason: 'new orders', patch: { launched_at: this.now } })) await this.launch(row.id);
      return;
    }
    if (pass) {
      const { head, ahead, signed, wants_signature, sign_error } = facts;
      this.event('WRITEBACK_OK', row.id, {
        target: 'branch', ref: row.branch, head, ahead, signed, verify: verify.status, verify_source: verify.source, ...(wants_signature && !signed && { wants_signature, sign_error }),
      });
      this.move(row, 'done', { patch });
      return;
    }
    const final = round >= GATE_ROUNDS;
    this.event('GATE_FAILED', row.id, { round, final, reasons });
    if (final) {
      this.move(row, 'failed', { reason: 'checks failed twice', patch: { ...patch, gate_rounds: round } });
      return;
    }
    post(this.home, row.id, {
      kind: 'gate', from: 'watchdog',
      text: `You filed COMPLETED, but the task is not done yet:\n\n${reasons.map((reason) => `- ${reason}`).join('\n')}\n\nFix all of it, commit, and file COMPLETED again. This is the only second chance.`,
    }, this.deps);
    rmSync(this.paths.lead(row.id).budgetTripped, { force: true }); // if it is still spent, that has to be said again
    if (this.move(row, 'running', { reason: 'fix round', patch: { ...patch, gate_rounds: round, launched_at: this.now } })) await this.launch(row.id);
  }

  /**
   * End what is left of a lead whose runner or check is gone, and say in its log what that was. What could not be ended is for a
   * person: the fleet goes on, and `kill` also works for a task that is over.
   */
  async endAll(row) {
    const { id } = row;
    const files = this.paths.lead(id);
    const trouble = troubleOf(id, await this.deps.endAll(files, { until: endOfLife(files, row, this.deps), say: logTo(this.paths.log(id)) }));
    if (trouble.length > 0) this.event('WATCHDOG_ERROR', id, { phase: 'clean-up', error: trouble.join('; ') });
  }

  /** Obey a request to stop, once no process of the lead is left. */
  stop(row, file) {
    this.move(row, 'killed', { reason: stopReason(file) });
    rmSync(file, { force: true });
  }

  unpark(row) {
    const files = this.paths.lead(row.id);
    if (existsSync(files.stop)) { // its runner had looked for it a moment before it came
      this.stop(row, files.stop);
      return;
    }
    const waiting = () => pending(this.home, row.id).some(({ kind }) => kind !== 'budget');
    const cleared = {
      'needs-input': () => waiting() || (row.question && answerTo(this.home, row.id, row.question.id) !== null),
      budget: () => this.verdict(row)?.state !== 'trip',
      'usage-limit': () => this.now >= (row.parked_until ?? 0),
      stalled: waiting,
    }[row.reason];
    if (!cleared?.()) return;
    rmSync(files.budgetTripped, { force: true });
    this.move(row, 'queued');
  }

  limits() {
    const rate = (file) => readJson(file, { missing: {} }).rate;
    const rates = [...this.fleet.tasks.map(({ id }) => rate(this.paths.lead(id).usage)), rate(this.paths.orch.usage)];
    const full = pressure(rates, { freezeAt: this.config.freeze_at_percent, now: this.now });
    let reason = 'threshold';
    let { until } = full;
    for (const row of this.fleet.tasks) {
      if (row.status === 'parked' && row.reason === 'usage-limit' && row.parked_until > (until ?? this.now)) {
        until = row.parked_until;
        reason = 'usage-limit';
      }
    }
    const before = readJson(this.paths.backpressure, { missing: { active: false } });
    this.frozen = until !== null && until > this.now;
    if (this.frozen && !before.active) {
      const { window, used_percent } = full;
      writeJsonAtomic(this.paths.backpressure, { active: true, reason, window, used_percent, until, since: this.now });
      this.event('LIMITED', null, { reason, window, used_percent, resets_at: until });
    } else if (this.frozen && before.until !== until) {
      writeJsonAtomic(this.paths.backpressure, { ...before, until });
    } else if (!this.frozen && before.active) {
      writeJsonAtomic(this.paths.backpressure, { active: false, until: null, since: this.now });
      this.actions.push('admission open again');
    }
  }

  async admit() {
    if (existsSync(this.paths.queuePaused) || this.frozen) return;
    if (this.deps.now() - (this.state.last_launch_at ?? 0) < this.config.admission_stagger_s * 1000) return;
    const { result: row } = updateFleet(this.home, (fleet) => {
      if (existsSync(this.paths.queuePaused)) return null; // a runner may pause the queue just before it frees its slot
      const next = nextQueued(fleet);
      if (!next) return null;
      // Whatever asked this lead to stop did so before it was queued again. From here on `kill` counts, so this is still
      // under the lock that it takes as well.
      rmSync(this.paths.lead(next.id).stop, { force: true });
      const { resume } = next;
      const started = tryAcquireSlot(fleet, next.id, this.config, { now: this.now, patch: { launched_at: this.now, not_before: null } });
      return started ? { ...next, resume } : null;
    });
    if (!row) return;
    this.event('SPAWNED', row.id, { attempt: row.attempts, resume: row.resume });
    await this.launch(row.id);
  }

  /**
   * A lead's git that was killed can leave the lock on the packed refs behind, and then the operator's git could not delete a
   * branch or tidy up any more. Git holds it for milliseconds. So when the same one is still there after a minute, it is
   * nobody's. Only time between two ticks counts: while the machine sleeps, so does whoever holds it.
   */
  freeLocks() {
    const { memory } = this.deps;
    const before = memory.locks ?? new Map();
    memory.locks = new Map();
    const step = Math.min(this.now - (memory.looked ?? this.now), 2 * (this.config?.tick_ms ?? 5000));
    memory.looked = this.now;
    const leads = new Map(this.fleet.tasks.filter(({ worktree }) => worktree).map(({ id, repo }) => [repo, id])); // one for each repository
    const lockFor = (id) => { try { return sharedLock(readTree(this.home, id)); } catch { return null; } }; // no record, no lead
    for (const lock of new Set([...leads.values()].map(lockFor).filter(Boolean))) {
      const seen = lstatSync(lock, { throwIfNoEntry: false });
      if (!seen) continue;
      const mark = `${seen.ino} ${seen.birthtimeMs}`;
      const age = before.get(lock)?.mark === mark ? before.get(lock).age + step : 0;
      if (age < STALE_LOCK_MS) {
        memory.locks.set(lock, { mark, age });
      } else {
        rmSync(lock, { force: true });
        this.actions.push(`removed ${lock}, which a git that was killed had left there`);
      }
    }
  }

  settle() {
    const { tasks } = readFleet(this.home);
    const fleet = { tasks };
    const busy = (row) => (row.status === 'queued' && !waitsFor(fleet, row)) || holdsSlot(row) || (row.status === 'parked' && row.reason === 'usage-limit');
    if (tasks.some(busy)) this.state.drained = null;
    if (tasks.length === 0 || tasks.some(busy)) return;
    const now = tasks.map(({ id, status }) => `${id}:${status}`).join(' ');
    if (this.state.drained === now) return;
    this.state.drained = now;
    const counts = {};
    for (const { status } of tasks) counts[status] = (counts[status] ?? 0) + 1;
    const reports = tasks.flatMap(({ id }) => readStream(this.home, id));
    writeDigest(this.home, composeDigest({ fleet: { tasks }, events: reports, now: this.now }), this.now);
    this.event('FLEET_DRAINED', null, { counts });
  }

  async notify() {
    const { events, cursors } = unread(this.home, 'toast', { limit: 500 });
    const done = (this.deps.memory.done ??= []);
    const shown = (this.deps.memory.shown ??= new Set()); // for as long as it can't be written down
    for (const event of events) {
      if (shown.has(event.id)) continue;
      shown.add(event.id);
      if (event.type === 'WRITEBACK_OK') done.push({ event, at: this.now });
      else if (wantsToast(event)) {
        const [title, body] = describe(event);
        await this.deps.toast({ title: `codex-soma: ${title}`, body: oneLine(body) });
      }
    }
    commitCursors(this.home, 'toast', cursors);
    shown.clear();
    if (done.length > 0 && this.now - done[0].at >= (this.config?.toast_batch_s ?? 0) * 1000) {
      const lines = done.map(({ event: { lead, payload } }) => `${lead}: ${payload.ref}, ${commits(payload.ahead)}, ${[payload.verify === 'none' ? 'not verified' : `checks ${payload.verify}`, notSigned(payload)].filter(Boolean).join(', ')}`);
      done.length = 0;
      await this.deps.toast({ title: `codex-soma: ${lines.length} task${lines.length === 1 ? '' : 's'} done`, body: lines.join(' · ') });
    }
  }

  /** An interactive orchestrator can't be handed its mail, only told that there is some. */
  async callOrchestrator() {
    const lease = readLease(this.home);
    if (lease?.kind !== 'session' || !lease.wake) return;
    const last = this.state.last_wake ?? { id: '', at: 0 };
    if (this.now - last.at < (this.config?.wake_debounce_s ?? 30) * 1000) return;
    const news = unread(this.home, 'orch', { limit: 1000 }).events.filter((event) => isUrgent(event) && event.id > last.id);
    if (news.length === 0) return;
    const { id, type, lead } = news.at(-1);
    const what = `${lead ?? 'fleet'} ${type}`;
    const text = `[codex-soma] ${news.length === 1 ? what : `${news.length} urgent events, the last: ${what}`}. Call soma_inbox.`;
    const { delivered } = await this.deps.wake({ lease, text });
    this.state.last_wake = { id: delivered ? id : last.id, at: this.now };
  }

  async run() {
    if (await this.census()) {
      this.sessions = await this.guard('tmux', null, () => this.deps.tmux.list());
      if (this.sessions) await this.each('revive', ['running', 'waiting'], (row) => this.revive(row));
      if (this.sessions) await this.guard('orchestrator', null, () => this.reviveOrch());
      await this.each('budget', ['running'], (row) => this.budget(row));
      await this.each('gate', ['completing'], (row) => this.gate(row));
      await this.each('unpark', ['parked'], (row) => this.unpark(row));
      await this.guard('fleet', null, () => this.reload());
      await this.guard('limits', null, () => this.limits());
      await this.guard('admit', null, () => this.admit());
      await this.guard('settle', null, () => this.settle());
      await this.guard('locks', null, () => this.freeLocks());
    }
    await this.guard('notify', null, () => this.notify());
    await this.guard('wake', null, () => this.callOrchestrator());
    this.deps.memory.start ??= this.deps.pidStart(this.deps.pid);
    writeJsonAtomic(this.paths.watchdog, { ...this.state, pid: this.deps.pid, start: this.deps.memory.start, beat: this.now });
    return { actions: this.actions, errors: this.errors };
  }
}

/** One round over the whole fleet: {actions, errors}, both for the log. */
export async function tick(deps) {
  needDeps(deps, NEEDED, 'tick');
  return new Tick(deps).run();
}

/** Tick until told to stop. Only one watchdog can run per state root. */
export async function loop(deps) {
  const p = ensureTree(deps.home);
  return withLock(p.watchdogLock, async () => {
    const stop = new AbortController();
    const quit = () => stop.abort();
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, quit);
    const say = (text) => deps.print(`[${new Date(deps.now()).toTimeString().slice(0, 8)}] ${plain(text)}`);
    say(`watching ${deps.home}`);
    try {
      while (!stop.signal.aborted) {
        // One round that fails, on a full disk for example, must not leave the leads without a watchdog.
        const { actions, errors } = await tick(deps).catch((e) => ({ actions: [], errors: [{ phase: 'tick', error: e.message }] }));
        for (const action of actions) say(action);
        for (const { phase, lead, error } of errors) say(`!! ${phase}${lead ? ` (${lead})` : ''}: ${error}`);
        await deps.sleep(deps.memory.config?.tick_ms ?? 5000, { signal: stop.signal }).catch(() => {});
      }
    } finally {
      for (const signal of signals) process.off(signal, quit);
    }
    say('stopped; running leads go on unwatched');
  }, { timeoutMs: 1000, deps });
}

/** What a real watchdog works with. */
export function defaultDeps({ home, env = process.env }) {
  const p = paths(home);
  const socket = env.CODEX_SOMA_TMUX_SOCKET || 'codex_soma';
  const tmux = createTmux({ socket });
  const own = serviceEnv(env, { home, socket, names: variablesIn(settingsOf(home)) });
  return {
    ...processDeps, home, env, tmux, toast, wake, endAll, memory: {},
    print: (line) => console.log(line),
    async launchRunner(id) {
      await tmux.kill(`lead-${id}`); // its runner is dead, but the pane with its last words still has the name
      return tmux.newSession({ name: `lead-${id}`, cwd: home, env: own, argv: [process.execPath, CLI, 'runner', id], log: p.log(id) });
    },
    async launchOrch() {
      await tmux.kill('orch');
      try {
        return await tmux.newSession({ name: 'orch', cwd: home, env: own, argv: [process.execPath, CLI, 'orch-runner'], log: p.log('orch') });
      } catch (e) {
        await processDeps.sleep(1000);
        const theirs = (await tmux.list())?.find(({ session, dead }) => session === 'orch' && !dead);
        if (!theirs) throw e;
        return theirs.pid; // the operator has started it in the same moment, and that took the place of ours
      }
    },
    async startGate(id, { onlyPutBack = false } = {}) {
      const { dir, stderr } = p.lead(id);
      mkdirSync(dir, { recursive: true });
      const log = openSync(stderr, 'a', 0o600);
      try {
        const worker = processDeps.spawn(process.execPath, [CLI, 'gate', id, ...(onlyPutBack ? ['--put-back'] : [])], { cwd: home, env: own, detached: true, stdio: ['ignore', log, log] });
        worker.on('error', () => {}); // a later tick finds no verdict and tries again
        worker.unref();
        return worker.pid ? { pid: worker.pid, start: processDeps.pidStart(worker.pid) } : null;
      } finally {
        closeSync(log);
      }
    },
  };
}
