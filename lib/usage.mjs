// What a Codex thread has used, read from its rollout file, and what that means for its budget and for the fleet.
import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SomaError } from './paths.mjs';

// ------------------------------------------------------------------------------------------------------------- one line

const isCount = (v) => Number.isInteger(v) && v >= 0;

function windowOf(w) {
  if (!w || typeof w.used_percent !== 'number' || typeof w.resets_at !== 'number') return null;
  return { used_percent: w.used_percent, window_minutes: w.window_minutes ?? null, resets_at_s: w.resets_at };
}

/**
 * What one line of a rollout says about usage: `{type: 'usage', usage: {input, cached, output}}` with the thread's running
 * total, `{type: 'rate', rate}` with the account's rate-limit windows, or null for every other line.
 */
export function parseRolloutLine(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  const payload = record?.payload;
  if (record?.type === 'token_usage_record') {
    const total = payload?.thread_token_usage;
    const usage = { input: total?.input_tokens, cached: total?.cached_input_tokens, output: total?.output_tokens };
    return Object.values(usage).every(isCount) ? { type: 'usage', usage } : null;
  }
  if (record?.type === 'event_msg' && payload?.type === 'token_count') {
    const primary = windowOf(payload.rate_limits?.primary);
    const secondary = windowOf(payload.rate_limits?.secondary);
    return primary || secondary ? { type: 'rate', rate: { at: Date.parse(record.timestamp), primary, secondary } } : null;
  }
  return null;
}

/** Tokens as the budgets count them. Cached input is re-sent with every request and costs a fraction, so it counts a tenth. */
export const estTokens = ({ input, cached, output }) => Math.round(input - cached + output + cached / 10);

// ----------------------------------------------------------------------------------------------------------------- tail

const PIECE = 1 << 20;
const MARKERS = [Buffer.from('"token_usage_record"'), Buffer.from('"token_count"')];
/** What the model asks for, and what it gets back. Only the beginning of a line is looked at, as an output can be megabytes. */
const HEAD = 200;
const REPLY = /"type":"response_item","payload":\{"type":"\w+_call(_output)?"/;

/**
 * Follow a rollout file. `poll()` reads what is new and returns the latest `{usage, rate}`; either is null until the file
 * has said something about it, because "unknown" must not pass for "nothing used". Also `lines`, how many there are, and
 * `unpaid`: how often the model has answered since the last number, once it had what it had asked for before.
 */
export function createTail(path) {
  let offset;
  let inode;
  let rest;
  let usage;
  let requests;
  let rate;
  let lines;
  let unpaid;
  let answered; // it has got what it asked for, so its next request is a new one
  const restart = () => {
    offset = 0;
    rest = [];
    usage = null;
    requests = 0;
    rate = null;
    lines = 0;
    unpaid = 0;
    answered = false;
  };
  restart();

  const take = (line) => {
    lines += 1;
    const reply = line.toString('latin1', 0, HEAD).match(REPLY);
    if (reply?.[1]) answered = true;
    else if (reply && answered) {
      unpaid += 1;
      answered = false;
    }
    // Lines carry whole tool outputs, so only those that can matter are parsed.
    if (!MARKERS.some((marker) => line.includes(marker))) return;
    const seen = parseRolloutLine(line.toString('utf8'));
    if (seen?.type === 'usage') {
      usage = seen.usage;
      requests += 1;
      unpaid = 0;
      answered = false;
    } else if (seen?.type === 'rate') {
      rate = seen.rate;
    }
  };

  function read(fd) {
    const { size, ino } = fstatSync(fd);
    if (size < offset || (inode !== undefined && ino !== inode)) restart();
    inode = ino;
    const piece = Buffer.alloc(Math.min(PIECE, Math.max(size - offset, 0)));
    while (offset < size) {
      const n = readSync(fd, piece, 0, Math.min(piece.length, size - offset), offset);
      if (n === 0) return;
      offset += n;
      let from = 0;
      for (let end = piece.indexOf(0x0a); end !== -1 && end < n; end = piece.indexOf(0x0a, from)) {
        take(Buffer.concat([...rest, piece.subarray(from, end)]));
        rest = [];
        from = end + 1;
      }
      if (from < n) rest.push(Buffer.from(piece.subarray(from, n)));
    }
  }

  return {
    poll() {
      let fd;
      try {
        fd = openSync(path, 'r');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (fd !== undefined) {
        try {
          read(fd);
        } finally {
          closeSync(fd);
        }
      }
      return { usage: usage && { ...usage, requests, est_tokens: estTokens(usage) }, rate, lines, unpaid };
    },
  };
}

// -------------------------------------------------------------------------------------------------------- find the file

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function foldersIn(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

/** The rollout of a thread, or null. It lies in the folder of the day the thread began, so the newest days come first. */
export function findRollout(codexHome, threadId) {
  if (typeof threadId !== 'string' || !UUID.test(threadId)) return null;
  const root = join(codexHome, 'sessions');
  for (const year of foldersIn(root)) {
    for (const month of foldersIn(join(root, year))) {
      for (const day of foldersIn(join(root, year, month))) {
        const dir = join(root, year, month, day);
        const name = readdirSync(dir).find((n) => n.startsWith('rollout-') && n.endsWith(`-${threadId}.jsonl`));
        if (name) return join(dir, name);
      }
    }
  }
  return null;
}

// ------------------------------------------------------------------------------------------------- can it be measured?

const FIRST = 3; // commands have finished in this turn, and there was no number yet
const NEXT = 5; // more have since the last one

/**
 * Watch the numbers of one turn. Without them no budget holds, so a turn that can't be measured has to be stopped.
 *
 * Codex writes a number for each reply of the model, when the reply has ended, and a line for every command that has finished,
 * before it reports it. A reply can be a script that runs many commands, and codex starts them while the reply is still being
 * written. So commands without a new number prove nothing by themselves. The numbers are missing
 *
 *   in a turn that has brought none yet, also on a thread that had some: a while after a few commands have finished
 *   later: when codex no longer writes into this file, so that there are more finished commands than new lines, or when it
 *   writes replies without them
 *
 * `isBlind()` takes what the tail says, how many commands have finished in this turn and for how long it has been running. Ask it
 * each time a command has finished, and now and then.
 */
export function createWatch(blindAfterMs) {
  let mark = null; // when there was a new number for the last time
  let moved = false;
  let due = null; // the first number should have come before this
  return {
    /** Has there been a new number in this turn? */
    get moved() { return moved; },
    isBlind({ usage, lines, unpaid }, commands, runningMs) {
      const requests = usage?.requests ?? null;
      if (requests !== mark?.requests) {
        moved ||= mark !== null;
        mark = { requests, lines, commands };
      }
      if (!moved) {
        if (commands >= FIRST) due ??= runningMs + blindAfterMs;
        return due !== null && runningMs >= due;
      }
      const finished = commands - mark.commands;
      return finished - (lines - mark.lines) >= NEXT || (finished >= NEXT && unpaid >= 2);
    },
  };
}

// ------------------------------------------------------------------------------------------------------------- verdicts

const WARN_AT = 0.8;

/**
 * How full a budget is: `{state, by, pct}` for the fullest cap, `pct` being a fraction. A cap of 0 is off. Without a token
 * reading (`usage` null) the time cap still holds.
 */
export function budgetVerdict(usage, activeMin, budget) {
  const used = { tokens: usage?.est_tokens ?? 0, requests: usage?.requests ?? 0, active_minutes: activeMin };
  const shares = Object.entries(used).filter(([cap]) => budget[cap] > 0).map(([cap, value]) => ({ by: cap, pct: value / budget[cap] }));
  if (shares.length === 0) throw new SomaError('E_BAD_ARGUMENT', 'this budget has no cap, so nothing would ever stop its lead');
  const { by, pct } = shares.reduce((most, share) => (share.pct > most.pct ? share : most));
  return { state: pct >= 1 ? 'trip' : pct >= WARN_AT ? 'warn' : 'ok', by, pct };
}

/** The newest of some rate-limit records, or null. All leads share one account, so only the last reading counts. */
const newest = (rates) => rates.filter(Boolean).reduce((best, rate) => (best === null || rate.at > best.at ? rate : best), null);

/** How full the usage limits are, by the newest numbers: {at, primary, secondary}. A window that has reset since is null. */
export function currentLimits(rates, now) {
  const last = newest(rates);
  const open = (window) => (window && window.resets_at_s * 1000 > now
    ? { used_percent: window.used_percent, window_minutes: window.window_minutes, resets_at: window.resets_at_s * 1000 } : null);
  return last && { at: last.at, primary: open(last.primary), secondary: open(last.secondary) };
}

/**
 * Whether the account's limits call for holding back new leads: `{freeze, until, window, used_percent}`. All leads share
 * one account, so the newest reading counts for all. Of two full windows the one that resets later decides.
 */
export function pressure(rates, { freezeAt, now }) {
  const last = newest(rates);
  const full = ['primary', 'secondary']
    .map((window) => ({ window, ...last?.[window] }))
    .filter((w) => w.used_percent >= freezeAt && w.resets_at_s * 1000 > now)
    .sort((a, b) => b.resets_at_s - a.resets_at_s);
  if (full.length === 0) return { freeze: false, until: null, window: null, used_percent: null };
  const [{ window, used_percent, resets_at_s }] = full;
  return { freeze: true, until: resets_at_s * 1000, window, used_percent };
}
