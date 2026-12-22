// state/fleet.json: one row per task, and the rules for how a row may change.
import { readJson, withLock, writeJsonAtomic } from './fsutil.mjs';
import { SomaError, isValidId, paths } from './paths.mjs';

const VERSION = 1;
const MAX_BRIEF_BYTES = 16384; // it becomes one argument of a command line
const MAX_TITLE = 200;
const MAX_COMMAND = 2000;
const MAX_SOURCE = 2000;

// ---------------------------------------------------------------------------------------------------------------- rows

const NEW_ROW = Object.freeze({
  id: null, title: null, repo: null, brief: null, verify_hint: null, base_branch: null, source: null, budget_class: null, caps: null,
  status: 'queued', reason: null, resume: false, parked_until: null, harness: null, verify_command: null, thread_id: null,
  worktree: null, branch: null, base_sha: null, setup_done: false, attempts: 0, not_before: null, nudges: 0, launched_at: null,
  question: null, gate_rounds: 0, gate_result: null, base_over: false, created: null, updated: null, started_at: null, finished_at: null,
});

const TASK_FIELDS = new Set(['id', 'title', 'repo', 'brief', 'verify_hint', 'base_branch', 'source', 'budget_class']);
const isText = (v) => typeof v === 'string' && v.trim() !== '';
const isBranchName = (v) => typeof v === 'string' && /^[^\s\-~^:?*[\\][^\s~^:?*[\\]*$/.test(v);

/** Check one task and turn it into a row: `{ok: true, row}`, or `{ok: false, reason}` with a reason for the caller. */
export function validateTask(input, config) {
  const no = (reason) => ({ ok: false, reason });
  const task = input ?? {};
  if (!isValidId(task.id)) return no('invalid-id');
  const unknown = Object.keys(task).find((key) => !TASK_FIELDS.has(key));
  if (unknown !== undefined) return no(`unknown-field ${unknown}`);
  if (!isText(task.title)) return no('missing-title');
  if (!isText(task.brief)) return no('missing-brief');
  if (Buffer.byteLength(task.brief) > MAX_BRIEF_BYTES) return no('brief-too-long');
  if (typeof task.repo !== 'string' || !Object.hasOwn(config.repos, task.repo)) return no('unknown-repo');
  const base = task.base_branch ?? config.repos[task.repo].base_branch;
  if (!isBranchName(base)) return no('bad-base-branch');
  const verify = task.verify_hint ?? '';
  if (typeof verify !== 'string' || /[\r\n]/.test(verify.trim()) || verify.length > MAX_COMMAND) return no('bad-verify-hint');
  const budgetClass = task.budget_class ?? null;
  if (budgetClass !== null && !Object.hasOwn(config.budgets, budgetClass)) return no('bad-budget-class');
  const source = task.source ?? null;
  if (source !== null && JSON.stringify(source).length > MAX_SOURCE) return no('source-too-long');
  return {
    ok: true,
    row: {
      ...NEW_ROW,
      id: task.id,
      title: task.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE),
      repo: task.repo,
      brief: task.brief,
      verify_hint: verify.trim() || null,
      base_branch: base,
      source,
      budget_class: budgetClass,
    },
  };
}

/** Add every valid task to the fleet. An id is taken for good, also by a task that failed or was killed. */
export function enqueue(fleet, inputs, config, now) {
  const added = [];
  const skipped = [];
  for (const input of inputs) {
    const checked = validateTask(input, config);
    if (!checked.ok) {
      skipped.push({ id: input?.id ?? null, reason: checked.reason });
    } else if (getRow(fleet, checked.row.id)) {
      skipped.push({ id: checked.row.id, reason: 'duplicate' });
    } else {
      const base = branchOwner(fleet, checked.row);
      fleet.tasks.push({ ...checked.row, base_over: ['failed', 'killed'].includes(base?.status), created: now, updated: now });
      added.push(checked.row.id);
    }
  }
  return { added, skipped };
}

export const getRow = (fleet, id) => fleet.tasks.find((row) => row.id === id) ?? null;

// ------------------------------------------------------------------------------------------------------------ the file

/** Without the list nobody knows what there is to do, so whoever reads this has to know what still works and what to do. */
const damaged = (file, why) => new SomaError('E_CORRUPT', `the list of tasks is damaged: ${why}. ${file} was not changed. Until it is repaired, no lead is started, checked or brought back. `
  + '"codex-soma down --all" still works. Repair the file, or put back an older copy. Or move it away: then the fleet forgets its tasks, but their branches and worktrees stay');

export function readFleet(home) {
  const file = paths(home).fleet;
  let fleet;
  try {
    fleet = readJson(file, { missing: { version: VERSION, tasks: [] } });
  } catch (e) {
    throw e.code === 'E_CORRUPT' ? damaged(file, e.why) : e;
  }
  if (fleet?.version !== VERSION || !Array.isArray(fleet.tasks)) throw damaged(file, `it is not a list of version ${VERSION}`);
  return fleet;
}

/**
 * Change the fleet under its lock: `fn` gets the current fleet and edits it in place. Returns `{fleet, result}` with
 * what `fn` returned. The file is left alone when `fn` throws or changes nothing.
 */
export function updateFleet(home, fn) {
  const p = paths(home);
  return withLock(p.fleetLock, () => {
    const fleet = readFleet(home);
    const before = JSON.stringify(fleet);
    const result = fn(fleet);
    if (typeof result?.then === 'function') {
      result.then(null, () => {});
      throw new SomaError('E_BAD_ARGUMENT', 'updateFleet needs a synchronous function: an async one would go on after the lock is gone');
    }
    if (JSON.stringify(fleet) !== before) writeJsonAtomic(p.fleet, fleet);
    return { fleet, result };
  });
}

// --------------------------------------------------------------------------------------------------------- transitions

const EDGES = {
  queued: ['running', 'killed'],
  running: ['waiting', 'parked', 'completing', 'failed', 'killed'],
  waiting: ['running', 'parked', 'failed', 'killed'],
  parked: ['queued', 'killed'],
  completing: ['running', 'done', 'failed', 'killed'],
  failed: ['queued'],
  killed: ['queued'],
  done: [],
};
export const STATUSES = new Set(Object.keys(EDGES));
export const FINISHED = new Set(['done', 'failed', 'killed']);

/**
 * Move a row to another status, in place. It also does the bookkeeping that belongs to the move:
 * - to `running`: sets `started_at` the first time, clears `resume`;
 * - to `queued`: sets `resume`, clears `parked_until` and the nudges. After `failed` or `killed` the lead starts over with
 *   its revivals and its gate rounds, or the next setback would end it at once;
 * - to `completing` or a finished status: closes an open question.
 * `patch` is applied last and may set any other field of the row.
 */
export function transition(row, to, { reason = null, now, patch = {} } = {}) {
  if (!STATUSES.has(to) || !EDGES[row.status]?.includes(to)) throw new SomaError('E_TRANSITION', `${row.id}: ${row.status} → ${to} is not a legal move`);
  if (typeof now !== 'number') throw new SomaError('E_DEPS', 'transition needs `now`');
  const bad = Object.keys(patch).find((key) => !Object.hasOwn(NEW_ROW, key) || ['id', 'status', 'created'].includes(key));
  if (bad !== undefined) throw new SomaError('E_BAD_ARGUMENT', `a transition cannot set "${bad}"`);

  const from = row.status;
  Object.assign(row, { status: to, reason, updated: now });
  if (to === 'running') {
    row.started_at ??= now;
    row.resume = false;
  }
  if (to === 'queued') {
    Object.assign(row, { resume: true, parked_until: null, nudges: 0, finished_at: null });
    if (from !== 'parked') Object.assign(row, { attempts: 0, not_before: null, gate_rounds: 0, gate_result: null });
  }
  if (FINISHED.has(to)) row.finished_at = now;
  if (FINISHED.has(to) || to === 'completing') row.question = null;
  return Object.assign(row, patch);
}

// --------------------------------------------------------------------------------------------------------------- slots

/** Why finished work can't be checked: its repository was taken out of the settings, and they say what a check may read. */
export const NO_REPO = 'unknown-repo';

const SLOT_HOLDERS = new Set(['running', 'waiting', 'completing']);
/** A task that waits for a person to change the settings must not keep the others waiting as well. */
export const holdsSlot = (row) => SLOT_HOLDERS.has(row.status) && row.reason !== NO_REPO;
export const slotsUsed = (fleet) => fleet.tasks.filter(holdsSlot).length;

/**
 * Start a queued row if there is room: it becomes `running`, and that is what holds the slot. False means no room. Call it
 * inside `updateFleet`, so that two processes cannot both take the last one.
 */
export function tryAcquireSlot(fleet, id, config, { now = Date.now(), patch } = {}) {
  const row = getRow(fleet, id);
  if (!row) throw new SomaError('E_UNKNOWN_LEAD', `there is no task "${id}"`);
  if (holdsSlot(row)) return true;
  if (row.status !== 'queued') throw new SomaError('E_TRANSITION', `${id} is ${row.status}; only a queued row can start`);
  if (slotsUsed(fleet) >= config.max_leads) return false;
  transition(row, 'running', { now, patch });
  return true;
}

/** The task of this fleet whose branch a row is to be cut from. */
const branchOwner = (fleet, row) => fleet.tasks.find(({ id, repo }) => repo === row.repo && `soma/${id}` === row.base_branch) ?? null;

/**
 * The unfinished one that a row has to wait for. A row that has begun has its commits already. And whoever queued it when the
 * other one had already failed or was killed (`base_over`) knew what it builds on.
 */
function baseOf(fleet, row) {
  if (row.status !== 'queued' || row.worktree || row.base_over) return null;
  const base = branchOwner(fleet, row);
  return base?.status === 'done' ? null : base;
}

/**
 * What a queued row waits for, as {id, status, stuck}, or null. Half of another task's work is no base to build on, and its
 * commits are only signed at the end. `stuck` means that waiting is not enough: that task, or one that it waits for itself,
 * has failed or was killed, or they wait for each other.
 */
export function waitsFor(fleet, row) {
  const first = baseOf(fleet, row);
  if (!first) return null;
  const line = [row];
  let last = first;
  while (last && !line.includes(last)) {
    line.push(last);
    last = baseOf(fleet, last);
  }
  const { status } = line.at(-1);
  return { id: first.id, status: first.status, stuck: Boolean(last) || status === 'failed' || status === 'killed' };
}

/** The row to start next: resumed ones first, in the order they came back, then the oldest. None that waits for another one. */
export function nextQueued(fleet) {
  const queued = fleet.tasks.filter((row) => row.status === 'queued' && !waitsFor(fleet, row));
  const first = (rows, key) => rows.reduce((best, row) => (best === null || row[key] < best[key] ? row : best), null);
  return first(queued.filter((row) => row.resume), 'updated') ?? first(queued, 'created');
}
