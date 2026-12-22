import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError } from '../../lib/paths.mjs';
import { budgetVerdict, createTail, createWatch, currentLimits, estTokens, findRollout, parseRolloutLine, pressure } from '../../lib/usage.mjs';

const THREAD = '019a0000-000a-7000-8000-00000000000a';
const OTHER = '019a0001-000d-7000-8000-00000000000b';
const AT = '2026-12-22T09:40:29.123Z';
const NOW = Date.parse(AT);

// Synthetic rollout lines, in the shapes Codex 0.174 writes (docs/research/codex-cli-0.174.md, Q9).
const tokens = (input, cached, output) => ({ input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 1, total_tokens: input + output });
const usageLine = (input, cached, output) => JSON.stringify({
  ordinal: 7, timestamp: AT, type: 'token_usage_record',
  payload: { thread_id: THREAD, turn_id: 't', response_id: 'r', model: 'm', usage: tokens(1, 1, 1), turn_token_usage: tokens(2, 2, 2), thread_token_usage: tokens(input, cached, output) },
});
const window = (used, resets_at, window_minutes = 300) => ({ used_percent: used, window_minutes, resets_at });
const rateLine = (primary, secondary, timestamp = AT) => JSON.stringify({
  ordinal: 8, timestamp, type: 'event_msg',
  payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'codex', primary, secondary, plan_type: 'x' } },
});
const chatter = JSON.stringify({ timestamp: AT, type: 'response_item', payload: { type: 'message', content: [{ text: 'a tool printed "token_usage_record" and "token_count"' }] } });

const newFile = (...lines) => {
  const file = join(mkdtempSync(join(world.tmp, 'usage-')), 'rollout.jsonl');
  writeFileSync(file, lines.map((l) => `${l}\n`).join(''));
  return file;
};

// ------------------------------------------------------------------------------------------------------------- one line

test('a usage record gives the thread\'s running total, not the last request', () => {
  assert.deepEqual(parseRolloutLine(usageLine(1000, 900, 50)), { type: 'usage', usage: { input: 1000, cached: 900, output: 50 } });
});

test('a token_count event gives both rate-limit windows, also when the request itself failed', () => {
  assert.deepEqual(parseRolloutLine(rateLine(window(10.5, 1797900000), window(16, 1798400000, 10080))), {
    type: 'rate',
    rate: {
      at: NOW,
      primary: { used_percent: 10.5, window_minutes: 300, resets_at_s: 1797900000 },
      secondary: { used_percent: 16, window_minutes: 10080, resets_at_s: 1798400000 },
    },
  });
  assert.equal(parseRolloutLine(rateLine(null, window(1, 2))).rate.primary, null);
});

test('every other line, and every damaged one, is ignored', () => {
  const noLimits = JSON.stringify({ timestamp: AT, type: 'event_msg', payload: { type: 'token_count', info: {}, rate_limits: null } });
  for (const line of [chatter, noLimits, rateLine(null, null), '', 'garbage', '{"type":"token_usage_record"', 'null', '[]', '{"type":"token_usage_record"}', '{"type":"token_usage_record","payload":{"thread_token_usage":{"input_tokens":"many"}}}']) {
    assert.equal(parseRolloutLine(line), null, line.slice(0, 60));
  }
});

/** The beginnings of lines as codex 0.174 writes them; what follows can be megabytes. */
const line = (type, payload) => JSON.stringify({ timestamp: AT, ordinal: 1, type, payload });
const call = line('response_item', { type: 'custom_tool_call', id: 'ctc_1', status: 'completed', name: 'exec', input: 'await tools.exec_command({cmd: "ls"})' });
const output = line('response_item', { type: 'custom_tool_call_output', id: 'ctco_1', output: 'x'.repeat(5000) });
const finished = line('event_msg', { type: 'item_completed', item: { type: 'command_execution' } });

test('the tail counts lines, and replies of the model for which there is no number', () => {
  const file = newFile(call, usageLine(1000, 0, 0), finished, finished);
  const tail = createTail(file);
  const seen = (...more) => { appendFileSync(file, more.map((l) => `${l}\n`).join('')); const { usage, lines, unpaid } = tail.poll(); return [usage?.requests, lines, unpaid]; };
  assert.deepEqual(seen(), [1, 4, 0]);
  assert.deepEqual(seen(output, call), [1, 6, 1], 'its number comes a moment later');
  assert.deepEqual(seen(usageLine(2000, 0, 0)), [2, 7, 0]);
  assert.deepEqual(seen(output, call, call, call), [2, 11, 1], 'three calls in one reply');
  assert.deepEqual(seen(output, output, output, call, finished), [2, 16, 2], 'and another reply without one');
});

test('spending can be measured while there are numbers, however many commands a reply runs', () => {
  const tail = (requests, lines, unpaid = 0) => ({ usage: requests === null ? null : { requests }, lines, unpaid });
  const play = (...looks) => { const watch = createWatch(30_000); return [looks.map(([seen, commands, seconds = 1]) => watch.isBlind(seen, commands, seconds * 1000)), watch.moved]; };
  assert.deepEqual(play([tail(null, 5), 0], [tail(null, 9), 2, 60], [tail(null, 9), 3, 61], [tail(null, 9), 3, 90], [tail(null, 9), 3, 91]), [[false, false, false, false, true], false], 'never a number: three commands, and half a minute after the third');
  assert.deepEqual(play([tail(null, 5), 0], [tail(null, 9), 4, 50], [tail(1, 10), 4, 55], [tail(1, 10), 4, 600]), [[false, false, false, false], true], 'the first reply ends long after its commands, and its number comes then');
  assert.deepEqual(play([tail(7, 90), 0], [tail(7, 98), 6, 10], [tail(7, 98), 9, 39], [tail(7, 98), 9, 40]), [[false, false, false, true], false], 'a thread that had some goes on without: the lines at the start of a turn say nothing');

  // From here on this turn has had a number.
  const before = [[tail(6, 80), 0], [tail(7, 90), 1]];
  const after = (...looks) => { const [blind, moved] = play(...before, ...looks); assert.ok(moved); return blind.slice(before.length); };
  assert.deepEqual(after([tail(7, 98), 9, 600]), [false], 'one script with eight commands: codex writes a line for each');
  assert.deepEqual(after([tail(7, 90), 5, 600], [tail(7, 90), 6]), [false, true], 'five commands, and codex does not write here any more');
  assert.deepEqual(after([tail(7, 92), 7], [tail(7, 92), 8]), [false, true], 'the last lines that it wrote belong to two of them');
  assert.deepEqual(after([tail(7, 99, 1), 10], [tail(7, 99, 2), 5], [tail(7, 99, 2), 6]), [false, false, true], 'it writes, but no numbers for two replies');
  assert.deepEqual(after([tail(8, 95), 5], [tail(9, 99), 9], [tail(9, 99), 13], [tail(9, 99), 14]), [false, false, false, true], 'counted from the last new number');
});

test('estTokens counts cached input at a tenth', () => {
  assert.equal(estTokens({ input: 1000, cached: 900, output: 50 }), 100 + 50 + 90);
  assert.equal(estTokens({ input: 5, cached: 5, output: 0 }), 1, 'whole numbers');
});

// ----------------------------------------------------------------------------------------------------------------- tail

test('the tail reports nothing before the first record, then the latest total and the number of requests', () => {
  const file = newFile(chatter);
  const tail = createTail(file);
  assert.deepEqual(tail.poll(), { usage: null, rate: null, lines: 1, unpaid: 0 }, 'unknown is not zero');
  appendFileSync(file, `${usageLine(1000, 900, 50)}\n${rateLine(window(10, 1797900000), null)}\n`);
  assert.deepEqual(tail.poll().usage, { input: 1000, cached: 900, output: 50, requests: 1, est_tokens: 240 });
  appendFileSync(file, `${chatter}\n${usageLine(3000, 2000, 60)}\n${usageLine(5000, 4000, 100)}\n`);
  const last = tail.poll();
  assert.deepEqual(last.usage, { input: 5000, cached: 4000, output: 100, requests: 3, est_tokens: 1500 });
  assert.equal(last.rate.primary.used_percent, 10);
  assert.deepEqual(tail.poll(), last, 'polling again changes nothing');
});

test('a line that is still being written is read once it is complete', () => {
  const file = newFile();
  const tail = createTail(file);
  const line = usageLine(1000, 900, 50).replace('"m"', '"ü😀"');
  const bytes = Buffer.from(`${line}\n`);
  const cut = bytes.indexOf(Buffer.from('😀')) + 2;
  appendFileSync(file, bytes.subarray(0, cut));
  assert.equal(tail.poll().usage, null);
  appendFileSync(file, bytes.subarray(cut));
  assert.equal(tail.poll().usage.requests, 1);
});

test('a missing file is unknown, and is picked up when it appears', () => {
  const file = newFile();
  renameSync(file, `${file}.away`);
  const tail = createTail(file);
  assert.deepEqual(tail.poll(), { usage: null, rate: null, lines: 0, unpaid: 0 });
  writeFileSync(file, `${usageLine(10, 0, 1)}\n`);
  assert.equal(tail.poll().usage.requests, 1);
});

test('a file that shrank or was replaced is read again from the start', () => {
  const file = newFile(usageLine(1000, 900, 50), usageLine(2000, 900, 50));
  const tail = createTail(file);
  assert.equal(tail.poll().usage.requests, 2);
  truncateSync(file, 0);
  appendFileSync(file, `${usageLine(7, 0, 0)}\n`);
  assert.deepEqual(tail.poll().usage, { input: 7, cached: 0, output: 0, requests: 1, est_tokens: 7 });
  const long = JSON.stringify({ type: 'response_item', payload: 'x'.repeat(5000) }); // the old offset lands inside it
  const replacement = newFile(long, usageLine(1, 0, 0), usageLine(2, 0, 0), usageLine(3, 0, 0));
  renameSync(replacement, file);
  assert.equal(tail.poll().usage.requests, 3);
});

test('lines that cross the edge of a piece are neither lost, nor damaged, nor counted twice', () => {
  const lines = Array.from({ length: 6000 }, (_, i) => usageLine(i + 1, 0, 0)); // several megabytes of short lines
  assert.deepEqual(createTail(newFile(...lines)).poll().usage, { input: 6000, cached: 0, output: 0, requests: 6000, est_tokens: 6000 });
});

test('large files are read in pieces', () => {
  const big = JSON.stringify({ type: 'response_item', payload: { output: 'x'.repeat(3_000_000) } });
  const file = newFile(usageLine(1, 0, 0), big, usageLine(2, 0, 0), big, usageLine(3, 0, 0));
  assert.deepEqual(createTail(file).poll().usage, { input: 3, cached: 0, output: 0, requests: 3, est_tokens: 3 });
});

// -------------------------------------------------------------------------------------------------------- find the file

test('findRollout finds a thread\'s file by its id, on whatever day the thread began', () => {
  const home = mkdtempSync(join(world.tmp, 'codex-'));
  const put = (day, id) => {
    const dir = join(home, 'sessions', ...day.split('-'));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `rollout-${day}T15-10-29-${id}.jsonl`);
    writeFileSync(file, '');
    return file;
  };
  assert.equal(findRollout(home, THREAD), null, 'no sessions folder yet');
  const old = put('2025-01-31', THREAD);
  put('2026-12-22', OTHER);
  writeFileSync(join(home, 'sessions', 'notes.txt'), '');
  writeFileSync(join(home, 'sessions', '2026', '12', '22', `rollout-x-${THREAD}.jsonl.bak`), '');
  assert.equal(findRollout(home, THREAD), old);
  assert.equal(findRollout(home, '019a0000-000c-7000-8000-00000000000a'), null);
  for (const bad of ['', '*', '../x', '00000000000a', null, undefined]) assert.equal(findRollout(home, bad), null, String(bad));
});

// -------------------------------------------------------------------------------------------------------------- budgets

const budget = { tokens: 1000, requests: 10, active_minutes: 100 };
const spent = (est_tokens, requests) => ({ input: 0, cached: 0, output: 0, est_tokens, requests });

test('the verdict follows the fullest cap: fine below 80 %, a warning from there, a trip at 100 %', () => {
  assert.deepEqual(budgetVerdict(spent(799, 1), 1, budget), { state: 'ok', by: 'tokens', pct: 0.799 });
  assert.deepEqual(budgetVerdict(spent(800, 1), 1, budget), { state: 'warn', by: 'tokens', pct: 0.8 });
  assert.deepEqual(budgetVerdict(spent(1, 9), 1, budget), { state: 'warn', by: 'requests', pct: 0.9 });
  assert.deepEqual(budgetVerdict(spent(1, 1), 100, budget), { state: 'trip', by: 'active_minutes', pct: 1 });
  assert.equal(budgetVerdict(spent(5000, 1), 1, budget).pct, 5);
});

test('a cap of 0 or none at all is off; with no cap left there is no verdict to give', () => {
  assert.equal(budgetVerdict(spent(1, 999), 999, { tokens: 1000, requests: 0, active_minutes: 0 }).state, 'ok');
  assert.equal(budgetVerdict(spent(1000, 999), 999, { tokens: 1000 }).state, 'trip');
  assert.throws(() => budgetVerdict(spent(1, 1), 1, { tokens: 0, requests: 0, active_minutes: 0 }), (e) => e instanceof SomaError && e.code === 'E_BAD_ARGUMENT');
});

test('without a token reading the time cap still holds', () => {
  assert.equal(budgetVerdict(null, 100, budget).state, 'trip');
  assert.equal(budgetVerdict(null, 1, budget).state, 'ok');
});

// --------------------------------------------------------------------------------------------------------- rate limits

const S = NOW / 1000;
const rate = (at, primary, secondary) => ({ at, primary: primary && { window_minutes: 300, ...primary }, secondary: secondary && { window_minutes: 10080, ...secondary } });

test('a window at the threshold freezes admission until it resets; the later reset wins', () => {
  const opts = { freezeAt: 95, now: NOW };
  assert.deepEqual(pressure([], opts), { freeze: false, until: null, window: null, used_percent: null });
  assert.equal(pressure([rate(NOW, { used_percent: 94.9, resets_at_s: S + 60 }, null)], opts).freeze, false);
  assert.deepEqual(pressure([rate(NOW, { used_percent: 95, resets_at_s: S + 60 }, null)], opts), { freeze: true, until: (S + 60) * 1000, window: 'primary', used_percent: 95 });
  assert.deepEqual(pressure([rate(NOW, { used_percent: 99, resets_at_s: S + 60 }, { used_percent: 97, resets_at_s: S + 9000 })], opts), { freeze: true, until: (S + 9000) * 1000, window: 'secondary', used_percent: 97 });
});

test('a window that has already reset does not freeze, and only the newest reading counts', () => {
  const opts = { freezeAt: 95, now: NOW };
  assert.equal(pressure([rate(NOW - 9e6, { used_percent: 100, resets_at_s: S - 1 }, null)], opts).freeze, false);
  const full = rate(NOW - 5000, { used_percent: 100, resets_at_s: S + 60 }, null);
  const fresh = rate(NOW - 1000, { used_percent: 2, resets_at_s: S + 9000 }, null);
  assert.equal(pressure([full, fresh, null], opts).freeze, false, 'all leads share one account, so the newest reading is the truth');
  assert.equal(pressure([fresh, { ...full, at: NOW }], opts).freeze, true);
});

test('the limits are those of the newest record; a window that has reset since says nothing any more', () => {
  const now = 2_000_000;
  const at = (time, five, week) => ({ at: time, primary: five && { used_percent: five, window_minutes: 300, resets_at_s: 2100 }, secondary: week && { used_percent: week, window_minutes: 10080, resets_at_s: 1900 } });
  assert.equal(currentLimits([], now), null);
  assert.equal(currentLimits([undefined, null], now), null);
  assert.deepEqual(currentLimits([at(5, 50, 60), undefined, at(9, 70, 80), at(7, 1, 2)], now), { at: 9, primary: { used_percent: 70, window_minutes: 300, resets_at: 2_100_000 }, secondary: null });
  assert.deepEqual(currentLimits([at(5, null, null)], now), { at: 5, primary: null, secondary: null });
});
