// What is left of a lead when it ends. It ends in many ways: done, failed, killed, given up, or with the whole fleet, and each
// time somebody else is there: its runner, the watchdog, a check, or a command of the operator. They all come here, so that
// no way leaves more behind than another one.
import { appendFileSync, statSync } from 'node:fs';
import { endLeftovers, plain, processDeps } from './codex.mjs';
import { FINISHED } from './fleet.mjs';
import { readJson, sameStart } from './fsutil.mjs';
import { SomaError } from './paths.mjs';

/** Between two looks. A process that was killed is gone after a moment, on a busy machine after a longer one. */
const PAUSES_MS = [50, 100, 200, 400, 800, 1600];

/** A record of ours, or null: whatever has happened to it, what it belongs to has to end all the same. */
export const recordOf = (file) => { try { return readJson(file, { missing: null }); } catch { return null; } };

/** For the log of a lead, so that nobody has to wonder where a process went. */
export const lineAbout = ({ pid, program, cwd }) => plain(`ended a leftover process: ${pid} ${program} in ${cwd}`).replace(/\s+/g, ' ');
export const logTo = (file) => (line) => appendFileSync(file, `${line}\n`);

/** Runner and check note at least this often that they live. */
export const BEAT_MS = 20_000;
const GRACE_MS = 60_000;
/** What gate.json says of a check that has not ended in good order. */
const UNDER_WAY = ['starting', 'running'];

const lives = (record, deps) => {
  if (!record?.pid || !deps.isAlive(record.pid)) return false;
  try {
    return sameStart(deps.pidStart(record.pid) ?? 0, record.start);
  } catch {
    return false; // nobody can say, and a wrong yes could cost the operator a program of his
  }
};

/**
 * Until when something in the folders of a lead can be its own. A runner or a check that ends in good order tidies up last, so
 * whatever came later is somebody else's: the operator may look at the result in there. One that was cut short has until a minute
 * after its last sign of life, and that is now as long as its runner, its codex or its check runs. It is never later than the end
 * of its task, because whoever ends one tidies up first. `row` is null when nobody can read it.
 */
export function endOfLife(files, row, deps = processDeps, { runner = recordOf(files.runner) } = {}) {
  const gate = recordOf(files.gate);
  const end = (at, inOrder) => (at ?? 0) + (inOrder ? 0 : GRACE_MS);
  const written = statSync(files.runner, { throwIfNoEntry: false })?.mtimeMs ?? 0; // for a record that can't be read
  const last = [runner, runner?.codex, gate].some((one) => lives(one, deps)) ? end(deps.now()) : Math.max(
    runner ? end(runner.beat, ['ended', 'stopped', 'died'].includes(runner.phase)) : end(written),
    gate ? end(gate.at, !UNDER_WAY.includes(gate.state)) : 0,
  );
  return FINISHED.has(row?.status) ? Math.min(last, row.finished_at ?? last) : last;
}

/**
 * End everything that a lead or the orchestrator has left running. `files` are its files in the state root, and nothing else
 * has to be readable. It takes what its records name, however long ago that was, and what works in its folders without a
 * parent, because nobody may have written that down. A program can start another one in the same moment, so it looks again
 * until there is nothing.
 *
 * Its runner has to be gone, or be the one that calls this. `until` is the end of its life: what was started later in there is
 * never touched. `known` are processes that the caller remembers himself. Returns `ended` and `left`, what is still there, as
 * lists of {pid, program, cwd}. `unsure` is an error: nobody could look, so nobody can say that nothing is left.
 */
export async function endAll(files, { say = () => {}, until, known: remembered = [] } = {}, deps = processDeps) {
  if (!Number.isFinite(until)) throw new SomaError('E_BAD_ARGUMENT', 'endAll has to know until when the lead has lived');
  const [runner, gate, tree] = [files.runner, files.gate, files.tree].map(recordOf);
  const check = UNDER_WAY.includes(gate?.state) ? gate : null;
  const known = [...remembered, runner?.codex, ...(runner?.children ?? []), check].filter((one) => one?.pid && one.pid !== deps.pid);
  const since = Math.min(...[runner?.since ?? runner?.start, check?.start].filter(Number.isFinite));
  const look = () => endLeftovers({
    known, places: [tree?.dir, files.tmp].filter(Boolean), since: Number.isFinite(since) ? since : 0, until,
  }, deps).then((left) => ({ left, unsure: null }), (e) => ({ left: [], unsure: e.message }));

  const ended = new Map();
  let seen = await look();
  for (const pause of PAUSES_MS) {
    for (const one of seen.left) ended.set(one.pid, one);
    if (seen.left.length === 0 && !seen.unsure) break;
    await deps.sleep(pause);
    seen = await look();
  }
  for (const { pid } of seen.left) ended.delete(pid);
  for (const one of ended.values()) say(lineAbout(one));
  for (const { pid, program } of seen.left) say(plain(`process ${pid} (${program}) could not be ended`));
  if (seen.unsure) say(`nobody could look whether anything is left running: ${seen.unsure}`);
  return { ended: [...ended.values()], ...seen };
}

/** What `endAll` could not do for a lead, in sentences. Whoever says that it has stopped has to have looked at this. */
export const troubleOf = (id, { left, unsure }) => [
  ...left.map(({ pid, program }) => `could not stop ${id}: process ${pid} (${program}) is still there`),
  ...(unsure ? [`could not look whether anything of ${id} is still running: ${unsure}`] : []),
];
