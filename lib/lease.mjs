// state/orch.lease: which session is the orchestrator. One at a time, so that two never answer the same lead.
import { rmSync } from 'node:fs';
import { appendEvent } from './events.mjs';
import { readJson, realDeps, sameStart, withLock, writeJsonAtomic } from './fsutil.mjs';
import { SomaError, paths } from './paths.mjs';

const STALE_MS = 600_000;
const KINDS = new Set(['headless', 'session']);

/**
 * The lease, or null when nobody holds the fleet:
 * `{seq, holder_id, kind, pid, pid_start, wake, acquired_at, heartbeat_at}`. The process in `pid` is the one whose end ends
 * the lease: the orch-runner, or the interactive Codex in the pane of `wake`. A session without a known pane has none.
 */
export function readLease(home) {
  const file = paths(home).lease;
  const damaged = () => new SomaError('E_CORRUPT', `${file} is damaged. Adopting with force replaces it`);
  let lease;
  try {
    lease = readJson(file, { missing: null });
  } catch (e) {
    throw e.code === 'E_CORRUPT' ? damaged() : e;
  }
  if (lease !== null && (typeof lease !== 'object' || typeof lease.holder_id !== 'string' || !Number.isInteger(lease.seq))) throw damaged();
  return lease;
}

/** May somebody else take this lease without force? Yes, when its process is gone or it has been silent for too long. */
export function isStale(lease, deps = realDeps, { staleMs = STALE_MS } = {}) {
  if (deps.now() - lease.heartbeat_at > staleMs) return true;
  if (lease.pid === null || lease.pid_start === null) return false;
  try {
    const start = deps.pidStart(lease.pid);
    return start === null || !sameStart(start, lease.pid_start);
  } catch {
    return false; // not being able to look proves nothing
  }
}

function startOf(pid, deps) {
  if (pid === null) return null;
  try {
    return deps.pidStart(pid);
  } catch {
    return null;
  }
}

/**
 * Take the fleet for `holder`: `{holder_id, kind: "headless" | "session", pid, wake}`. Answers `{ok: true, lease,
 * stolen_from}`, or `{ok: false, holder}` while somebody else is alive and `force` is not set. The holder may call it
 * again to refresh its heartbeat and its pane.
 */
export function acquire(home, holder, { force = false, deps = realDeps, staleMs = STALE_MS } = {}) {
  if (!holder?.holder_id || !KINDS.has(holder.kind)) throw new SomaError('E_BAD_ARGUMENT', 'a lease holder needs an id, and a kind: headless or session');
  const p = paths(home);
  const answer = withLock(p.fleetLock, () => {
    let current = null;
    try {
      current = readLease(home);
    } catch (e) {
      if (e.code !== 'E_CORRUPT' || !force) throw e;
    }
    const mine = current?.holder_id === holder.holder_id;
    if (current && !mine && !force && !isStale(current, deps, { staleMs })) return { ok: false, holder: current };
    const now = deps.now();
    const pid = holder.pid ?? null;
    const lease = {
      seq: mine ? current.seq : (current?.seq ?? 0) + 1,
      holder_id: holder.holder_id,
      kind: holder.kind,
      pid,
      pid_start: startOf(pid, deps),
      wake: holder.wake ?? null,
      acquired_at: mine ? current.acquired_at : now,
      heartbeat_at: now,
    };
    writeJsonAtomic(p.lease, lease);
    return { ok: true, lease, stolen_from: mine ? null : current };
  }, { deps });
  if (answer.stolen_from) {
    appendEvent(home, 'fleet', { type: 'DEMOTED', payload: { from: answer.stolen_from.holder_id, to: holder.holder_id, seq: answer.lease.seq } }, deps);
  }
  return answer;
}

function asHolder(home, holderId, deps, act) {
  const p = paths(home);
  return withLock(p.fleetLock, () => {
    const lease = readLease(home);
    if (lease?.holder_id !== holderId) {
      throw new SomaError('E_NOT_HOLDER', lease ? `the fleet is held by ${lease.holder_id}` : 'nobody holds the fleet');
    }
    return act(lease, p.lease);
  }, { deps });
}

/** The holder is still there. */
export function heartbeat(home, holderId, deps = realDeps) {
  asHolder(home, holderId, deps, (lease, file) => writeJsonAtomic(file, { ...lease, heartbeat_at: deps.now() }));
}

/** Hand the fleet back. */
export function release(home, holderId, deps = realDeps) {
  asHolder(home, holderId, deps, (_lease, file) => rmSync(file));
}
