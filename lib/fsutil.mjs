// Files that several processes share: atomic JSON, a cross-process lock, and append-only NDJSON.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync,
  writeFileSync, writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SomaError } from './paths.mjs';

// ----------------------------------------------------------------------------------------------------------- processes

/** True while a process with this pid exists. */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false; // 0 and negative numbers would signal a whole process group
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * When a process started (epoch ms, to the second), or null when it is gone. With the pid it identifies one process for
 * good, which a pid alone does not. Throws when ps cannot say: "unknown" must not read as "gone".
 */
export function pidStart(pid) {
  if (!isAlive(pid)) return null;
  let out = '';
  try {
    // ps prints the time in the caller's locale and zone, so both are pinned: other processes compare this value.
    out = execFileSync('/bin/ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (e) {
    if (!isAlive(pid)) return null;
    throw new SomaError('E_PROCESS_UNREADABLE', `ps could not read process ${pid}: ${e.message}`);
  }
  const seen = out.match(/^\s*(\S+)\s+\w{3}\s+(\w{3})\s+(\d+)\s+([\d:]+)\s+(\d{4})/);
  if (!seen) throw new SomaError('E_PROCESS_UNREADABLE', `ps printed ${JSON.stringify(out)} for process ${pid}`);
  const [, stat, month, day, time, year] = seen;
  return stat.startsWith('Z') ? null : Date.parse(`${day} ${month} ${year} ${time} UTC`);
}

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

/** The real clock and process table. Functions that need them take `deps` and use this set when none is given. */
export const realDeps = Object.freeze({
  now: () => Date.now(),
  pid: process.pid,
  isAlive,
  pidStart,
  sleepSync: (ms) => { Atomics.wait(sleepCell, 0, 0, ms); },
  sleep: (ms, options) => delay(ms, undefined, options),
});

/** Refuse an injected set that lacks something `who` uses. Falling back to the real one would hide the mistake. */
export function needDeps(deps, names, who) {
  const missing = names.filter((name) => deps?.[name] === undefined);
  if (missing.length > 0) throw new SomaError('E_DEPS', `${who} needs deps.${missing.join(', deps.')}`);
  return deps;
}

/** ps reports whole seconds, so two readings of one process may differ by one. */
export const sameStart = (a, b) => Math.abs(a - b) <= 2000;

// ---------------------------------------------------------------------------------------------------------------- json

export function readJson(file, options = {}) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if ('missing' in options) return options.missing;
    throw new SomaError('E_MISSING', `${file} does not exist`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw Object.assign(new SomaError('E_CORRUPT', `${file} is not valid JSON (${e.message}). Fix it or move it away; it was not changed.`), { why: `it is not valid JSON (${e.message})` });
  }
}

/** Run `write`; when its folder is missing, create the folder and run it once more. */
function inFolder(file, write) {
  try {
    return write();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    mkdirSync(dirname(file), { recursive: true });
    return write();
  }
}

/** Replace a file so that a reader sees the old text or the new one, never a part. */
export function writeTextAtomic(file, text) {
  const scratch = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = inFolder(file, () => openSync(scratch, 'wx', 0o600));
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(scratch, file);
  } catch (e) {
    rmSync(scratch, { force: true });
    throw e;
  }
}

export function writeJsonAtomic(file, value) {
  const text = JSON.stringify(value, null, 2);
  if (text === undefined) throw new SomaError('E_BAD_ARGUMENT', `refusing to write ${typeof value} to ${file}`);
  writeTextAtomic(file, `${text}\n`);
}

// -------------------------------------------------------------------------------------------------------------- ndjson

/** Append one line. Callers with more than one writer hold a lock; a line torn by a crash is closed off first. */
export function appendNdjson(file, obj) {
  const text = JSON.stringify(obj);
  if (text === undefined) throw new SomaError('E_BAD_ARGUMENT', `refusing to append ${typeof obj} to ${file}`);
  const fd = inFolder(file, () => openSync(file, 'a+', 0o600));
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1, '\n');
    if (size > 0) readSync(fd, last, 0, 1, size - 1);
    const line = Buffer.from(`${last[0] === 0x0a ? '' : '\n'}${text}\n`);
    const written = writeSync(fd, line);
    if (written !== line.length) throw new SomaError('E_SHORT_WRITE', `only ${written} of ${line.length} bytes reached ${file}`);
  } finally {
    closeSync(fd);
  }
}

/**
 * The complete lines from a byte offset on. `nextOffset` is where the next read continues: a last line without its
 * newline is still being written, so it is left alone. `skipped` counts complete lines that are not JSON.
 */
export function readNdjson(file, { fromOffset = 0 } = {}) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return { records: [], nextOffset: 0, skipped: 0 };
    throw e;
  }
  try {
    const { size } = fstatSync(fd);
    const start = fromOffset > size ? 0 : fromOffset; // it shrank, so it is another file now
    const bytes = Buffer.alloc(size - start);
    let filled = 0;
    while (filled < bytes.length) {
      const n = readSync(fd, bytes, filled, bytes.length - filled, start + filled);
      if (n === 0) break;
      filled += n;
    }
    const end = bytes.subarray(0, filled).lastIndexOf(0x0a) + 1;
    const records = [];
    let skipped = 0;
    for (const line of bytes.toString('utf8', 0, end).split('\n')) {
      if (line === '') continue;
      try {
        records.push(JSON.parse(line));
      } catch {
        skipped += 1;
      }
    }
    return { records, nextOffset: start + end, skipped };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------------------------------------------- lock
//
// A lock is a folder of numbered files. The highest number is the lock's current state: a holder's record, or "free".
// To take a lock that is free, or whose holder is dead, a process publishes its record under the *next* number with
// link(2), which either creates the complete file or fails because someone else got there first. Nobody ever removes
// another process's lock to take its place, so acting on an outdated look can only create a number that is no longer the
// highest. The process sees that when it looks again, and goes back to waiting.
//
// The highest number therefore stays behind when the lock is released. Lower ones are deleted by the next holder.

const RETRY_MS = 10;
const IDENTITY_CHECK_MS = 250;
const held = new Set();

const generations = (dir) => readdirSync(dir).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => a - b);

/**
 * What the file of one generation says: free, a holder's record, unreadable, or gone (a newer holder deleted it).
 *
 * A damaged record counts as free, and that is safe. A holder writes its record in full before link(2) publishes it, so
 * the record of a living holder is always whole. Half of one is what a power cut left, and whoever held the lock is gone.
 */
function look(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    return { state: e.code === 'ENOENT' ? 'gone' : 'unreadable' };
  }
  try {
    const record = JSON.parse(text);
    if (Number.isInteger(record?.pid)) return { state: 'held', record };
  } catch { /* damaged */ }
  return { state: 'free' };
}

/** Has this holder died? `thorough` also catches a pid that now belongs to another process. */
function isDead({ pid, start }, thorough, deps) {
  if (!deps.isAlive(pid)) return true;
  if (!thorough || start === null) return false;
  try {
    const now = deps.pidStart(pid);
    return now === null || !sameStart(now, start);
  } catch {
    return false; // it could not be read, and that proves nothing
  }
}

function publish(scratch, dir, number) {
  try {
    linkSync(scratch, join(dir, String(number)));
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (['ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(e.code)) {
      throw new SomaError('E_LOCK_UNSUPPORTED', `${dir}: this file system has no hard links (${e.code}). Put CODEX_SOMA_HOME on one that does.`);
    }
    throw e;
  }
  // A record that came too late stays below the highest number and means nothing. The next holder deletes it with the others.
  return generations(dir).at(-1) === number;
}

let ownStart; // this process's start time, read once
function startOf(deps) {
  const read = () => {
    try { return deps.pidStart(deps.pid); } catch { return null; }
  };
  if (deps.pidStart !== realDeps.pidStart) return read();
  ownStart ??= read();
  return ownStart;
}

function acquire(dir, timeoutMs, deps) {
  if (held.has(dir)) throw new SomaError('E_LOCK_NESTED', `${dir} is already held by this process`);
  const started = deps.now();
  const scratch = join(dir, `.${deps.pid}-${randomBytes(6).toString('hex')}`);
  const me = JSON.stringify({ pid: deps.pid, start: startOf(deps), at: started });
  inFolder(scratch, () => writeFileSync(scratch, me, { flag: 'wx', mode: 0o600 }));
  try {
    let checkIdentityAt = started + IDENTITY_CHECK_MS;
    for (;;) {
      const numbers = generations(dir);
      const top = numbers.at(-1) ?? 0;
      const seen = top === 0 ? { state: 'free' } : look(join(dir, String(top)));
      const now = deps.now();
      const last = now - started >= timeoutMs;
      let free = seen.state === 'free';
      if (seen.state === 'held') {
        const thorough = last || now >= checkIdentityAt;
        if (thorough) checkIdentityAt = now + IDENTITY_CHECK_MS;
        free = isDead(seen.record, thorough, deps);
      }
      if (free && publish(scratch, dir, top + 1)) {
        for (const old of numbers) rmSync(join(dir, String(old)), { force: true });
        held.add(dir);
        return () => {
          held.delete(dir);
          try {
            writeFileSync(scratch, '{"free":true}', { mode: 0o600 });
            renameSync(scratch, join(dir, String(top + 1)));
          } catch (e) {
            if (e.code !== 'ENOENT') throw e; // the whole folder is gone, and the lock with it
          }
        };
      }
      if (last) {
        const why = {
          held: () => `pid ${seen.record.pid} has held it since ${new Date(seen.record.at).toISOString()}`,
          unreadable: () => 'its record cannot be read, so it was not taken over. Delete the folder once no codex-soma process runs',
        }[seen.state] ?? (() => 'other processes keep taking it');
        throw new SomaError('E_LOCK_TIMEOUT', `gave up on ${dir} after ${now - started} ms: ${why()}`);
      }
      if (!free && seen.state !== 'gone') deps.sleepSync(RETRY_MS);
    }
  } finally {
    rmSync(scratch, { force: true });
  }
}

/**
 * Run `fn` while holding the lock at `file`, and return what it returns. A promise keeps the lock until it settles.
 * Waiting for the lock blocks this process, so hold it briefly, or take it once at start with a small `timeoutMs`.
 */
export function withLock(file, fn, { timeoutMs = 5000, deps = realDeps } = {}) {
  needDeps(deps, ['now', 'pid', 'isAlive', 'pidStart', 'sleepSync'], 'withLock');
  const release = acquire(file, timeoutMs, deps);
  let result;
  try {
    result = fn();
  } catch (e) {
    release();
    throw e;
  }
  if (typeof result?.then === 'function') return Promise.resolve(result).finally(() => release());
  release();
  return result;
}
