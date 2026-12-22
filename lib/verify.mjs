// The completion gate: is a task that calls itself complete really done? docs/plan.md §4.5.
import { appendFileSync, existsSync } from 'node:fs';
import { leftoverLines } from './agent.mjs';
import { putAside, putBack } from './aside.mjs';
import { endLeftovers, plain, processDeps } from './codex.mjs';
import { loadConfig } from './config.mjs';
import { getRow, readFleet } from './fleet.mjs';
import { readJson, realDeps, withLock, writeJsonAtomic } from './fsutil.mjs';
import { SomaError, paths } from './paths.mjs';
import { limitsOf, runSandboxed } from './sandbox.mjs';
import { branchFacts, dirtyFiles, readTree, restoreGitFolder, signCommits } from './worktree.mjs';

/** The command that decides, and whose it is. One the lead proposed proves less, so the digest says which it was. */
export function resolveVerify(row) {
  if (row.verify_hint) return { command: row.verify_hint, source: 'task' };
  if (row.verify_command) return { command: row.verify_command, source: 'lead' };
  return { command: null, source: 'none' };
}

/**
 * Is what gate.json says about the present state of this lead? Rounds start again when a lead is resumed, but every
 * start of a lead has its own `launched_at`. Without that, an old "pass" would let through commits nobody has checked.
 */
export const isAbout = (row, gate) => gate.round === row.gate_rounds + 1 && gate.launched_at === row.launched_at;

const TAIL = 1500;
/** The first `max` bytes of a text. The reasons of a gate have to fit into one message, whatever a lead puts into them. */
const clip = (text, max) => { const bytes = Buffer.from(text); return bytes.length <= max ? text : `${bytes.toString('utf8', 0, max)}…`; };

/** Run the verify command in codex's sandbox: the worktree and a temp folder are writable, and there is no network. */
export async function runVerify({ dir, command, tmp, timeoutMs, env = process.env, limits, signal, deps = realDeps }) {
  if (!command) return { status: 'none', exit_code: null, secs: 0, tail: '' };
  const started = deps.now();
  const ended = await runSandboxed(['/bin/sh', '-c', `exec 2>&1\n${command}`], { dir, tmp, env, limits, timeoutMs, signal });
  const output = plain(`${ended.stdout}${ended.stderr}`).trim();
  return {
    status: ended.timedOut ? 'timeout' : ended.code === 0 ? 'pass' : 'fail',
    exit_code: ended.timedOut ? null : ended.code,
    secs: Math.round((deps.now() - started) / 1000),
    tail: Buffer.from(output).subarray(-TAIL).toString('utf8'),
  };
}

const SHOWN = 20;
const listed = (items) => items.slice(0, SHOWN).map((item) => `\n  ${clip(item, 300)}`).join('') + (items.length > SHOWN ? `\n  and ${items.length - SHOWN} more` : '');

/** The checks. Every failure gives one reason, written for the lead that has to fix it. */
export function judgeGate({ branch, facts, verify, missing = [], config, ignore = [] }) {
  const reasons = [];
  if (facts.ahead === 0) {
    reasons.push(facts.on_branch
      ? `There is no commit on ${branch} since the base commit. Commit what the task asks for.`
      : `HEAD is not on ${branch}, so the branch has none of your commits. Check out ${branch} and bring them over.`);
  }
  if (!facts.plain) reasons.push(`${branch} is only a link to something else. Make it a branch of its own again: git update-ref --no-deref refs/heads/${branch} <your last commit>`);
  const skipped = new Set(ignore);
  const dirty = facts.dirty.filter((file) => !skipped.has(file));
  if (dirty.length > 0) reasons.push(`The worktree is not clean. Commit these files, delete them or have git ignore them:${listed(dirty)}`);
  if (config.forbid_trailers && facts.trailers.length > 0) {
    const how = `The last one with git commit --amend. For older ones: git reset --soft ${facts.fork}, then commit again`;
    reasons.push(`These commit messages have a co-author or "Generated with" line. Rewrite them without it. ${how}:${listed(facts.trailers)}`);
  }
  const command = clip(verify.command ?? '', 300);
  const without = missing.length > 0 ? `\nIt ran without these files, because only what is committed and what the setup command has made counts:${listed(missing)}` : '';
  if (verify.status === 'fail') reasons.push(`The verify command \`${command}\` failed with exit code ${verify.exit_code}. The end of its output:\n${verify.tail}${without}`);
  if (verify.status === 'timeout') reasons.push(`The verify command \`${command}\` did not finish within ${config.verify_timeout_s} s. The end of its output:\n${verify.tail}${without}`);
  return { pass: reasons.length === 0, reasons };
}

/**
 * The gate worker (`codex-soma gate <id>`). It writes gate.json and changes nothing else: the watchdog started it, and a
 * later tick acts on the verdict. A verify command can take many minutes, and the watchdog has other leads to watch.
 *
 * `signal` interrupts it, and so does a halted fleet. Then it says 'stopped', and this try does not count.
 */
export async function runGate({ home, id, env = process.env, signal, deps = processDeps }) {
  try {
    return await withLock(paths(home).lead(id).gateLock, () => checkOnce({ home, id, env, signal, deps }), { timeoutMs: 200, deps });
  } catch (e) {
    if (e.code === 'E_LOCK_TIMEOUT') return null; // another worker is at it, and two would move each other's files
    throw e;
  }
}

/** A check that was killed can't put back what it had moved, and there is no other check that would. */
async function putBackAlone({ home, id, row, env, files }) {
  const { config } = loadConfig(home);
  const tree = readTree(home, id);
  const limits = await limitsOf(home, config, config.repos[row.repo], { env, common: tree.common });
  await putBack(tree, { aside: files.aside, sandbox: { tmp: files.tmp, env, limits } });
}

async function checkOnce({ home, id, env, signal, deps }) {
  const files = paths(home).lead(id);
  const row = getRow(readFleet(home), id);
  if (row?.status !== 'completing') {
    if (row && existsSync(files.aside)) await putBackAlone({ home, id, row, env, files });
    return null;
  }
  const before = readJson(files.gate, { missing: {} });
  const verify_files = before.verify_files ?? [];
  const about = { round: row.gate_rounds + 1, launched_at: row.launched_at, tries: isAbout(row, before) ? before.tries : 1 };
  const say = (verdict) => {
    writeJsonAtomic(files.gate, { ...about, verify_files, at: deps.now(), ...verdict });
    return verdict;
  };
  const stopped = () => signal?.aborted || existsSync(paths(home).halt);
  const stop = () => say({ state: 'stopped', tries: Math.max(0, about.tries - 1) });
  if (stopped()) return stop();
  const start = deps.pidStart(deps.pid);
  say({ state: 'running', pid: deps.pid, start });
  try {
    const { config } = loadConfig(home);
    const repo = config.repos[row.repo];
    if (!repo) throw new SomaError('E_UNKNOWN_REPO', `there is no repository "${row.repo}" in codex-soma.json any more, and it says what this lead may read`);
    const tree = readTree(home, id);
    restoreGitFolder(tree);
    const limits = await limitsOf(home, config, repo, { env, common: tree.common });
    const sandbox = { tmp: files.tmp, env, limits, signal };
    const { aside, setupFiles: record } = files;
    await putBack(tree, { aside, sandbox }); // from a check that was cut short
    const facts = await branchFacts(tree, sandbox);
    const { command, source } = resolveVerify(row);
    const missing = command ? await putAside(tree, { record, aside, commit: facts.head, sandbox }) : [];
    let verify;
    let left = [];
    try {
      verify = { ...await runVerify({ dir: row.worktree, command, tmp: files.tmp, timeoutMs: config.verify_timeout_s * 1000, env, limits, signal, deps }), command, source };
    } finally {
      const ended = await endLeftovers({ known: [], places: [row.worktree, files.tmp], since: start, until: deps.now() }, deps); // a server that detached itself
      for (const line of leftoverLines(ended)) appendFileSync(paths(home).log(id), `${line}\n`);
      if (verify && !stopped()) left = (await dirtyFiles(tree, sandbox)).filter((file) => !facts.dirty.includes(file));
      await putBack(tree, { aside, sandbox });
    }
    if (stopped()) return stop();
    const verdict = judgeGate({ branch: row.branch, facts, verify, missing, config, ignore: verify_files });
    if (verdict.pass && facts.wants_signature && !facts.signed) {
      // The work is done either way. Without a signature it says so, and the operator can sign it.
      await signCommits(tree, facts.head, sandbox).then((head) => Object.assign(facts, { head, signed: true }), (e) => { facts.sign_error = e.message; });
    }
    return say({
      state: 'done', ...verdict, verify, facts,
      verify_files: [...new Set([...verify_files, ...left])],
    });
  } catch (e) {
    return stopped() ? stop() : say({ state: 'error', message: e.message });
  }
}
