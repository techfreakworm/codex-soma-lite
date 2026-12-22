// Messages to a lead. They reach it with the next bus reply, or as the prompt that resumes it.
//
// Delivery is at least once. Whoever delivers a message claims it for the turn that carries it; when that turn completes
// the claim is confirmed, and when it dies the message is pending again. So a message can arrive twice, never not at all,
// and its id lets the lead recognise a repeat.
import { appendNdjson, readJson, readNdjson, realDeps, withLock, writeJsonAtomic } from './fsutil.mjs';
import { isRecord, lastId, nextId, timeOf } from './events.mjs';
import { SomaError, paths } from './paths.mjs';

const KINDS = new Set(['answer', 'message', 'budget', 'gate']);
const MAX_BYTES = 16000; // it has to fit into one bus reply, and may become one argument of a command line

const messages = (files) => readNdjson(files.mailbox).records.filter(isRecord);
// {message id: {turn, by, at, confirmed_at?}}; a message without an entry is pending
const claims = (files) => readJson(files.delivered, { missing: {} });
const filesOf = (home, lead) => paths(home).lead(lead);

/** Store a message for `lead` and return it with its id. */
export function post(home, lead, { kind, text, question_id = null, from = null }, deps = realDeps) {
  const files = filesOf(home, lead);
  if (!KINDS.has(kind)) throw new SomaError('E_BAD_ARGUMENT', `${JSON.stringify(kind)} is not a kind of message`);
  if (typeof text !== 'string' || text.trim() === '') throw new SomaError('E_BAD_ARGUMENT', 'a message needs some text');
  const size = Buffer.byteLength(text);
  if (size > MAX_BYTES) throw new SomaError('E_BAD_ARGUMENT', `a message may have at most ${MAX_BYTES} bytes, this one has ${size}`);
  if (kind === 'answer' && !question_id) throw new SomaError('E_BAD_ARGUMENT', 'an answer needs the id of its question');
  return withLock(files.mailboxLock, () => {
    const id = nextId(lastId(files.mailbox), deps);
    const message = { id, ts: timeOf(id), kind, text, question_id, from };
    appendNdjson(files.mailbox, message);
    return message;
  }, { deps });
}

/** The messages nobody has claimed, in order. */
export function pending(home, lead) {
  const files = filesOf(home, lead);
  const all = messages(files); // read before the claims: a message claimed in between is then left out, not reported twice
  const taken = claims(files);
  return all.filter((m) => !Object.hasOwn(taken, m.id));
}

/**
 * Take the pending messages for `turn`. The caller must deliver them in that turn. `fit(messages)` may return only the
 * first few of them; the others stay pending.
 */
export function claim(home, lead, { turn, by, fit = (all) => all }, deps = realDeps) {
  if (turn === undefined || turn === null) throw new SomaError('E_BAD_ARGUMENT', 'a claim needs the turn that will carry the messages');
  const files = filesOf(home, lead);
  return withLock(files.mailboxLock, () => {
    const taken = claims(files);
    const mine = fit(messages(files).filter((m) => !Object.hasOwn(taken, m.id)));
    if (mine.length > 0) {
      for (const { id } of mine) taken[id] = { turn, by, at: deps.now() };
      writeJsonAtomic(files.delivered, taken);
    }
    return mine;
  }, { deps });
}

function changeClaims(home, lead, deps, change) {
  const files = filesOf(home, lead);
  withLock(files.mailboxLock, () => {
    const taken = claims(files);
    const open = Object.entries(taken).filter(([, c]) => c.confirmed_at === undefined);
    if (change(open, taken)) writeJsonAtomic(files.delivered, taken);
  }, { deps });
}

/** `turn` completed, so what it claimed has been delivered. */
export function confirm(home, lead, turn, deps = realDeps) {
  changeClaims(home, lead, deps, (open) => {
    const mine = open.filter(([, c]) => c.turn === turn);
    for (const [, c] of mine) c.confirmed_at = deps.now();
    return mine.length > 0;
  });
}

/** `turn` died, so what it claimed is pending again. Without a turn: every claim that was never confirmed. */
export function unclaim(home, lead, turn, deps = realDeps) {
  changeClaims(home, lead, deps, (open, taken) => {
    const mine = open.filter(([, c]) => turn === undefined || c.turn === turn);
    for (const [id] of mine) delete taken[id];
    return mine.length > 0;
  });
}

/** The answer that was posted to a question, delivered or not, or null. */
export const answerTo = (home, lead, questionId) => messages(filesOf(home, lead)).find((m) => m.kind === 'answer' && m.question_id === questionId) ?? null;
