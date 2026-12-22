// The event log: one append-only stream per lead, written by that lead's bus alone, and one for the fleet.
import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { appendNdjson, readJson, readNdjson, realDeps, withLock, writeJsonAtomic } from './fsutil.mjs';
import { SomaError, isValidId, paths } from './paths.mjs';

// --------------------------------------------------------------------------------------------------------------- table

const type = (by, required, { urgent = false, toast = urgent } = {}) => Object.freeze({ by: Object.freeze([].concat(by)), required: Object.freeze(required), urgent, toast });
const atTheCap = (payload) => payload.pct >= 100;
const givenUp = (payload) => payload.final === true;
const wasStopped = (payload) => payload.stopped === true;

/**
 * Every event there is. `by`: who writes it ("lead" means the lead's own stream, all others write the fleet stream).
 * `required`: payload fields that must be there. `urgent` wakes the orchestrator, `toast` shows a desktop notification;
 * either can depend on the payload, so ask `isUrgent` and `wantsToast` instead of reading them here.
 */
export const EVENT_TYPES = Object.freeze({
  STARTED: type('lead', []),
  HARNESS: type('lead', ['harness_id', 'budget_class'], { urgent: true, toast: false }),
  MILESTONE: type('lead', ['note']),
  NEEDS_INPUT: type('lead', ['question_id', 'question'], { urgent: true }),
  COMPLETED: type('lead', ['summary']),
  ERROR: type('lead', ['message'], { urgent: true }),

  TELL: type('cli', ['text'], { urgent: true, toast: false }),
  SPAWNED: type('watchdog', []),
  SETUP_FAILED: type('runner', ['reason'], { urgent: true }),
  VERIFY: type('watchdog', ['status', 'source']),
  GATE_FAILED: type('watchdog', ['round', 'final', 'reasons'], { urgent: givenUp }),
  WRITEBACK_OK: type('watchdog', [], { toast: true }),
  BUDGET: type(['runner', 'watchdog', 'orch-runner'], ['pct'], { urgent: atTheCap }),
  PARKED: type('runner', ['reason']),
  STALLED: type('runner', ['kind'], { urgent: true }),
  LIMITED: type('watchdog', ['reason', 'resets_at'], { toast: true }),
  LEAD_DEAD: type(['watchdog', 'runner'], ['attempt']),
  REVIVED: type('watchdog', ['attempt']),
  GAVE_UP: type('watchdog', ['attempts'], { urgent: true }),
  LEAD_FAILED: type('runner', ['class', 'message'], { urgent: true }),
  KILLED: type(['cli', 'orch'], ['by']),
  RESUMED: type(['cli', 'orch'], ['by']),
  DEMOTED: type(['orch', 'orch-runner', 'cli'], ['from', 'to', 'seq']),
  METER_BLIND: type(['runner', 'orch-runner'], ['thread_id'], { urgent: wasStopped }),
  WATCHDOG_ERROR: type('watchdog', ['phase', 'error'], { toast: true }),
  FLEET_DRAINED: type('watchdog', ['counts'], { urgent: true }),
});

/** A flag of the table for one event. A type this version does not know is neither: an old log must stay readable. */
function flag(event, name) {
  const value = Object.hasOwn(EVENT_TYPES, event.type) ? EVENT_TYPES[event.type][name] : false;
  return typeof value === 'function' ? value(event.payload ?? {}) : value;
}
export const isUrgent = (event) => flag(event, 'urgent');
export const wantsToast = (event) => flag(event, 'toast');

// -------------------------------------------------------------------------------------------------------------- clamps

const LIMITS = { question: 1000, items: 20, fields: 32, depth: 3 };
const FIELD_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const KEEP_END = new Set(['verify_output', 'tail']); // the result is on the last line
const MAX_BYTES = 8192;
// Tried in turn until the payload fits: [longest string, longest list item, most values]. List items give way first, so a
// long list of options does not cost the question its text. Strings shorter than the limit are never touched.
const LEVELS = [
  [2000, 512, 400], [2000, 256, 400], [2000, 128, 400], [1400, 128, 400], [1000, 96, 300], [700, 96, 300], [500, 64, 300],
  [350, 64, 200], [250, 40, 200], [120, 40, 150], [60, 30, 100], [30, 20, 60], [10, 10, 40],
];

function cut(text, max, keepEnd) {
  if (text.length <= max) return text;
  const part = keepEnd ? text.slice(text.length - max + 1) : text.slice(0, max - 1);
  // A cut through a character leaves half of it at the edge.
  const whole = keepEnd ? part.replace(/^[\udc00-\udfff]/, ' ') : part.replace(/[\ud800-\udbff]$/, ' ');
  return keepEnd ? `…${whole}` : `${whole}…`;
}

function clampTo([longest, longestItem, most], payload) {
  let left = most;
  let clamped = false;
  const drop = () => { clamped = true; };
  const walk = (value, max, depth, keepEnd) => {
    if (value === undefined) return undefined;
    if (left <= 0) return drop();
    left -= 1;
    if (typeof value === 'string') {
      const text = cut(value, max, keepEnd);
      if (text !== value) clamped = true;
      return text;
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'object' || depth > LIMITS.depth) return drop();
    if (Array.isArray(value)) {
      if (value.length > LIMITS.items) clamped = true;
      return value.slice(0, LIMITS.items).map((item) => walk(item, longestItem, depth + 1, false)).filter((item) => item !== undefined);
    }
    const out = {};
    const entries = Object.entries(value);
    if (entries.length > LIMITS.fields) clamped = true;
    for (const [key, item] of entries.slice(0, LIMITS.fields)) {
      if (!FIELD_NAME.test(key) || key === '__proto__') { drop(); continue; }
      const kept = walk(item, key === 'question' ? Math.min(LIMITS.question, longest) : longest, depth + 1, KEEP_END.has(key));
      if (kept !== undefined) out[key] = kept;
    }
    return out;
  };
  const out = walk(payload, 0, 0, false);
  return { payload: out, clamped };
}

/**
 * A copy of `payload` that is safe to store as one line: every string and list bounded, at most 8 KiB in total.
 * `clamped` says whether anything was cut or dropped.
 */
export function clampPayload(_type, payload) {
  for (const [i, level] of LEVELS.entries()) {
    const result = clampTo(level, payload);
    if (Buffer.byteLength(JSON.stringify(result.payload)) <= MAX_BYTES) return i === 0 ? result : { ...result, clamped: true };
  }
  throw new SomaError('E_EVENT_PAYLOAD', 'the payload cannot be brought under 8 KiB');
}

// ------------------------------------------------------------------------------------------------------- append and read

const ID = /^(\d{13})-(\d{4})-[0-9a-z]+$/;

/**
 * The id after `last`: `<13-digit ms>-<4-digit seq>-<pid in base 36>`. It sorts as text after `last` even when the clock
 * went back, so "everything after this id" never misses one.
 */
export function nextId(last, { now, pid }) {
  let ts = now();
  let seq = 0;
  const previous = typeof last === 'string' && last.match(ID);
  if (previous && Number(previous[1]) >= ts) {
    ts = Number(previous[1]);
    seq = Number(previous[2]) + 1;
    if (seq > 9999) { ts += 1; seq = 0; }
  }
  return `${String(ts).padStart(13, '0')}-${String(seq).padStart(4, '0')}-${pid.toString(36)}`;
}

/** The time an id was made. */
export const timeOf = (id) => Number(id.slice(0, 13));

/** Has this parsed line an id we made? */
export const isRecord = (r) => r !== null && typeof r === 'object' && typeof r.id === 'string' && ID.test(r.id);

/** The id of a stream's last readable record, or null. Reads the end of the file, and all of it only when it must. */
export function lastId(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    const { size } = fstatSync(fd);
    const tail = Buffer.alloc(Math.min(size, 65536));
    readSync(fd, tail, 0, tail.length, size - tail.length);
    for (const line of tail.toString('utf8').split('\n').reverse()) {
      try {
        const record = JSON.parse(line);
        if (isRecord(record)) return record.id;
      } catch { /* torn or damaged; an older line will do */ }
    }
    if (size === tail.length) return null;
  } finally {
    closeSync(fd);
  }
  return readNdjson(file).records.filter(isRecord).at(-1)?.id ?? null;
}

const isMissing = (value) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

/** Store one event and return it. `stream` is a lead's id or "fleet"; a lead's stream holds that lead's reports only. */
export function appendEvent(home, stream, { type: name, lead = null, payload = {} }, deps = realDeps) {
  const p = paths(home);
  const file = p.stream(stream);
  if (!Object.hasOwn(EVENT_TYPES, name)) throw new SomaError('E_EVENT_TYPE', `${JSON.stringify(name)} is not an event type`);
  const spec = EVENT_TYPES[name];
  if (spec.by.includes('lead') === (stream === 'fleet')) {
    throw new SomaError('E_EVENT_TYPE', `${name} is written by ${spec.by.join(' or ')}, so it does not belong in the "${stream}" stream`);
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new SomaError('E_EVENT_PAYLOAD', `${name}: the payload must be an object`);
  const missing = spec.required.filter((field) => isMissing(payload[field]));
  if (missing.length > 0) throw new SomaError('E_EVENT_PAYLOAD', `${name} needs ${missing.join(', ')}`);
  const { payload: bounded } = clampPayload(name, payload);
  return withLock(p.streamLock(stream), () => {
    const id = nextId(lastId(file), deps);
    const event = { id, ts: timeOf(id), type: name, lead: stream === 'fleet' ? lead : stream, payload: bounded };
    appendNdjson(file, event);
    return event;
  }, { deps });
}

/** The events of one stream in order, or only those after `sinceId`. Damaged lines are skipped. */
export function readStream(home, stream, { sinceId = null } = {}) {
  return readNdjson(paths(home).stream(stream)).records.filter((r) => isRecord(r) && (sinceId === null || r.id > sinceId));
}

// -------------------------------------------------------------------------------------------------------------- cursors
//
// A cursor is the last event a reader has seen, kept per reader *and* per stream. One cursor for all streams would skip
// an event that reaches a quiet stream a moment late.

function streams(home) {
  let names;
  try {
    names = readdirSync(paths(home).eventsDir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return names.flatMap((name) => {
    const stream = name.endsWith('.ndjson') ? name.slice(0, -7) : '';
    return stream === 'fleet' || isValidId(stream) ? [stream] : [];
  });
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Every event of every stream, oldest first, each with its `stream`: an id is only unique in there. */
export const allEvents = (home) => streams(home).flatMap((stream) => readStream(home, stream).map((event) => ({ ...event, stream }))).sort(byId);

/**
 * What `consumer` has not seen yet, oldest first, across all streams. Reading moves nothing: pass `cursors` to
 * `commitCursors` once the events are handled. `remaining` counts what did not fit into `limit`.
 */
export function unread(home, consumer, { limit = 50 } = {}) {
  const seen = readJson(paths(home).cursors, { missing: {} })[consumer] ?? {};
  const waiting = streams(home).flatMap((stream) => readStream(home, stream, { sinceId: seen[stream] ?? null }).map((event) => ({ stream, event })));
  waiting.sort((a, b) => byId(a.event, b.event));
  const taken = waiting.slice(0, limit);
  const cursors = {};
  for (const { stream, event } of taken) cursors[stream] = event.id;
  return { events: taken.map(({ event }) => event), cursors, remaining: waiting.length - taken.length };
}

/** Move a reader's cursors forward. An older id than the stored one is ignored. */
export function commitCursors(home, consumer, cursors) {
  const p = paths(home);
  withLock(p.cursorsLock, () => {
    const all = readJson(p.cursors, { missing: {} });
    const mine = { ...all[consumer] };
    let moved = false;
    for (const [stream, id] of Object.entries(cursors)) {
      if (mine[stream] === undefined || id > mine[stream]) {
        mine[stream] = id;
        moved = true;
      }
    }
    if (moved) writeJsonAtomic(p.cursors, { ...all, [consumer]: mine });
  });
}

// ------------------------------------------------------------------------------------------------------- open question

/**
 * The question a lead is waiting on, from its own stream: the last one asked, unless it finished since. A new question
 * replaces the one before. Whether it has been answered is the mailbox's to say.
 */
export function openQuestion(events) {
  let open = null;
  for (const event of events) {
    if (event.type === 'NEEDS_INPUT') {
      const { question_id: id, question: text, options = null, recommendation = null } = event.payload;
      open = { id, text, asked_at: event.ts, options, recommendation };
    } else if (event.type === 'COMPLETED' || event.type === 'ERROR') {
      open = null;
    }
  }
  return open;
}
