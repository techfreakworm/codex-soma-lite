// The MCP server that a lead or an orchestrator talks to. It runs outside the sandbox, so it takes nothing on trust: a
// lead can only ever speak for itself, and nothing here runs a command that came from a model.
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { isAside } from './aside.mjs';
import { parseEvent, processDeps, renderEvent, run } from './codex.mjs';
import { DEFAULTS, loadConfig } from './config.mjs';
import { composeDigest } from './digest.mjs';
import { EVENT_TYPES, allEvents, appendEvent, clampPayload, commitCursors, openQuestion, readStream, unread } from './events.mjs';
import { FINISHED, enqueue, getRow, readFleet, slotsUsed, transition, updateFleet, waitsFor } from './fleet.mjs';
import { readJson, sameStart, writeJsonAtomic } from './fsutil.mjs';
import { budgetFor, raiseBudget, validateHarness } from './harness.mjs';
import { acquire, heartbeat, isStale, readLease, release } from './lease.mjs';
import { endAll, endOfLife, logTo } from './leftovers.mjs';
import { answerTo, claim, post } from './mailbox.mjs';
import { SomaError, isValidId, paths } from './paths.mjs';
import { createTmux } from './tmux.mjs';
import { budgetVerdict, currentLimits } from './usage.mjs';

const CONTRACT = new URL('../prompts/orchestrator.md', import.meta.url);

export const busDeps = Object.freeze({
  ...processDeps,
  ppid: process.ppid, // Codex itself, which starts its MCP servers directly
  env: process.env,
  /** The terminal a process runs in, such as "ttys004"; "??" when it has none, null when it is gone. */
  ttyOf: async (pid) => (await run('/bin/ps', ['-o', 'tty=', '-p', String(pid)])).stdout.trim() || null,
  /** The terminal of a tmux pane, such as "/dev/ttys004", or null. */
  paneTty: (socketPath, pane) => createTmux({ socketPath }).paneTty(pane),
  composeDigest,
  log: (text) => process.stderr.write(`codex-soma-bus: ${text}\n`),
});

// -------------------------------------------------------------------------------------------------------------- replies

/** A reply as text. Models can read a date, but not milliseconds since 1970. */
const encode = (reply) => JSON.stringify(reply, (_key, value) => (typeof value === 'number' && value > 1e12 && value < 1e13 ? new Date(value).toISOString() : value));

// Codex gives a model about 10,000 tokens of a reply, at four bytes each, and cuts a longer one out of the middle. In code
// mode it counts our JSON as a string inside its own.
const MAX_REPLY = 36_000;
const sizeOf = (value) => Buffer.byteLength(JSON.stringify(encode(value)));

/** As many of `items`, from the first on, as fit into `room` bytes of a reply. */
function fitting(items, room = MAX_REPLY) {
  let used = 0;
  const tooMany = items.findIndex((item) => {
    used += sizeOf(item);
    return used > room;
  });
  return tooMany === -1 ? items : items.slice(0, tooMany);
}

// --------------------------------------------------------------------------------------------------------------- tools

const text = (description) => ({ type: 'string', description });
const list = (description) => ({ type: 'array', items: { type: 'string' }, description });
const number = (description) => ({ type: 'number', description });
const LEAD = text('The task id of the lead, for example "export-csv".');
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

const REPORTS = Object.keys(EVENT_TYPES).filter((type) => EVENT_TYPES[type].by.includes('lead'));

export const LEAD_TOOLS = [
  tool('soma_task', 'Your task: brief, repo, branch, verify command, harness, and how much of your budget is used. Call it first, and whenever you lose track.'),
  tool('soma_report', 'File a report. HARNESS says how you will work, MILESTONE that a unit is finished, COMPLETED that the task is, ERROR that you cannot finish it. The reply may carry messages; read them.', {
    type: { type: 'string', enum: REPORTS, description: 'The kind of report.' },
    payload: { type: 'object', description: 'What belongs to that kind; * is required. HARNESS: harness_id*, budget_class*, max_iterations, autonomy, verify_command, plan_summary, supersedes. MILESTONE: note*. COMPLETED: summary*, paths, verify_output, followups. ERROR: message*, tried, unblock. STARTED: note. NEEDS_INPUT: use soma_ask instead.' },
  }, ['type']),
  tool('soma_checkpoint', 'Note what you just did. It wakes nobody, and the reply brings you any message that is waiting.', { note: text('One line.') }, ['note']),
  tool('soma_ask', 'Ask when a decision is not yours. Waits a short while. On ANSWERED, follow the answer. On NO_ANSWER_YET, end your turn at once; you are resumed with the answer.', {
    question: text('One clear question, at most 1000 characters.'),
    options: list('The choices, if there are some.'),
    recommendation: text('What you would do, and why.'),
  }, ['question']),
];

export const ORCH_TOOLS = [
  tool('soma_adopt', 'Take the fleet for this session. Returns your contract; follow it. Refused while another session holds the fleet.', {
    force: { type: 'boolean', description: 'Take it from a session that is still alive. Only when the operator says so.' },
  }),
  tool('soma_release', 'Hand the fleet back. Leads go on working, but nobody answers them until another session adopts.'),
  tool('soma_status', 'The state of the fleet: leads, slots, queue, how full the usage limits are, and who holds the lease. Of the finished leads it lists the latest ten. Needs no lease.', { lead: { ...LEAD, description: 'Only this lead, in full: brief, budget, last check.' } }),
  tool('soma_inbox', 'What happened since you last asked, oldest first. Reading marks it as read. When "remaining" is not 0, call it again.', {
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'At most this many events, up to 200; 50 by default.' },
    mark_read: { type: 'boolean', description: 'False only looks; the events come again next time.' },
  }),
  tool('soma_enqueue', 'Queue tasks. Rows that cannot be queued come back in "skipped", each with its reason.', {
    tasks: {
      type: 'array', maxItems: 200, description: 'One row per task, at most 200.',
      items: {
        type: 'object', required: ['id', 'title', 'repo', 'brief'], additionalProperties: false,
        properties: {
          id: text('Lower-case letters, digits and "-". It names the branch, soma/<id>, and is never used again.'),
          title: text('One line.'),
          repo: text('The key of the repo in the config, not a path.'),
          brief: text('All the lead gets to know about the task, at most 16 KB.'),
          verify_hint: text('One command that passes when the task is done, and not before.'),
          base_branch: text('The branch to start from, if it is not the usual one of the repo.'),
          budget_class: text('A budget other than the one of the harness, by its name in the config.'),
          source: text('Where the task comes from, such as a ticket or a file and line.'),
        },
      },
    },
  }, ['tasks']),
  tool('soma_answer', 'Answer the open question of a lead. This is what releases a lead that waits.', {
    lead: LEAD, answer: text('The decision, and the reason in a sentence.'), question_id: text('The question you mean; refused if another one is open by now.'),
  }, ['lead', 'answer']),
  tool('soma_send', 'Send a lead a correction or an order. It arrives with the lead\'s next soma call or its next turn. It does not answer a question.', { lead: LEAD, message: text('What to do.') }, ['lead', 'message']),
  tool('soma_kill', 'Stop a lead for good reason. Its worktree and branch stay. "stopping" means that its processes are being ended.', { lead: LEAD, reason: text('Why.') }, ['lead', 'reason']),
  tool('soma_resume', 'Put a failed, killed or parked lead back in the queue. It continues where it was.', { lead: LEAD, note: text('What it should know or do differently.') }, ['lead']),
  tool('soma_budget', 'Raise the caps of a lead. Each number is the new cap, not the increase, so repeating it changes nothing. Works at any time. A lead that was stopped at its cap goes on by itself once the new one is high enough.', {
    lead: LEAD, tokens: number('New token cap.'), requests: number('New cap on model requests.'), active_minutes: number('New cap on working minutes.'),
  }, ['lead']),
  tool('soma_queue', 'Pause or resume the start of new leads. Running leads are not touched.', { action: { type: 'string', enum: ['pause', 'resume', 'status'], description: 'What to do.' }, reason: text('Why it is paused.') }, ['action']),
  tool('soma_transcript', 'The last lines of what a lead did: its messages, commands and errors.', { lead: LEAD, lines: { type: 'integer', minimum: 1, maximum: 400, description: 'How many lines, up to 400; 80 by default.' } }, ['lead']),
  tool('soma_digest', 'A summary of the whole fleet for the operator, as markdown.'),
];

/** With gpt-6 models Codex may show only this at first, and the tools themselves once the model looks for them. */
const INSTRUCTIONS = {
  lead: `Your line to the orchestrator: ${LEAD_TOOLS.map(({ name }) => name).join(', ')}.`,
  orch: 'A fleet of Codex leads that work through queued tasks. soma_status shows it. To run it from this session, call soma_adopt and follow the contract it returns.',
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** What is wrong with `value`, or null. It knows the parts of JSON Schema that the tools above use. */
function problemWith(schema, value, name) {
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') return `${name} must be a string`;
      return schema.enum && !schema.enum.includes(value) ? `${name} must be one of ${schema.enum.join(', ')}` : null;
    case 'boolean': return typeof value === 'boolean' ? null : `${name} must be true or false`;
    case 'number': return Number.isFinite(value) ? null : `${name} must be a number`;
    case 'integer':
      return Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum ? null : `${name} must be a whole number from ${schema.minimum} to ${schema.maximum}`;
    case 'array': {
      if (!Array.isArray(value)) return `${name} must be a list`;
      if (value.length > schema.maxItems) return `${name} may have at most ${schema.maxItems} entries`;
      return value.map((item, i) => problemWith(schema.items, item, `${name}[${i}]`)).find(Boolean) ?? null;
    }
    default: return isObject(value) ? null : `${name} must be an object`; // whoever uses it checks what is inside
  }
}

/** The arguments of a call without the empty ones, or an error that names what to fix. */
function readArguments({ inputSchema: { properties, required } }, given) {
  const bad = (message) => { throw new SomaError('E_BAD_ARGUMENT', message); };
  if (given !== undefined && given !== null && !isObject(given)) bad('the arguments must be an object');
  const args = Object.fromEntries(Object.entries(given ?? {}).filter(([, value]) => value !== undefined && value !== null));
  const unknown = Object.keys(args).find((name) => !Object.hasOwn(properties, name));
  if (unknown !== undefined) bad(`there is no argument "${unknown}"; expected ${Object.keys(properties).join(', ') || 'none'}`);
  const missing = required.find((name) => args[name] === undefined || (typeof args[name] === 'string' && args[name].trim() === ''));
  if (missing !== undefined) bad(`${missing} is missing`);
  const problem = Object.entries(args).map(([name, value]) => problemWith(properties[name], value, name)).find(Boolean);
  if (problem) bad(problem);
  return args;
}

// ------------------------------------------------------------------------------------------------- the lead's four tools

const MAX_COMMAND = 2000;

/** What a lead has used up, as its runner last noted it. */
function usedBy(files) {
  const { est_tokens = 0, requests = 0, active_minutes = 0 } = readJson(files.usage, { missing: {} });
  return { tokens: est_tokens, requests, active_minutes };
}

function leadTools({ home, lead, turn, deps }) {
  const files = paths(home).lead(lead);
  const badArgument = (message) => { throw new SomaError('E_BAD_ARGUMENT', message); };

  /** A lead must be able to report when other files are damaged, so for that a default does. */
  const orElse = (read, fallback) => {
    try {
      return read();
    } catch (e) {
      deps.log(`${lead}: ${e.message}`);
      return fallback;
    }
  };

  /** The reply with the messages for this lead, as many as fit. The runner confirms the claim when the turn completes. */
  const withMessages = (reply) => {
    const messages = orElse(() => {
      const current = turn ?? readJson(files.runner, { missing: {} }).turn ?? `bus-${deps.pid}`;
      return claim(home, lead, { turn: current, by: 'bus', fit: (all) => fitting(all, MAX_REPLY - sizeOf(reply)) }, deps);
    }, []);
    return { ...reply, messages: messages.map(({ id, kind, text: body, question_id }) => ({ id, kind, text: body, question_id })) };
  };

  /** A codex that outlived its task should hear that nobody wants its work any more. */
  function mustBeWorking() {
    const status = orElse(() => getRow(readFleet(home), lead)?.status);
    if (FINISHED.has(status)) throw new SomaError('E_BAD_STATE', `this task is ${status}. Stop working on it and end your turn`);
  }

  const file = (type, payload) => {
    const { clamped } = clampPayload(type, payload);
    return { event_id: appendEvent(home, lead, { type, payload }, deps).id, clamped };
  };

  /** File a question, unless it is the one already open: a lead that asks again must not wake anybody again. */
  function fileQuestion({ question, options, recommendation }) {
    if (typeof question !== 'string' || question.trim() === '') badArgument('question is missing');
    const events = readStream(home, lead);
    const asked = events.filter(({ type }) => type === 'NEEDS_INPUT');
    const open = openQuestion(events);
    const payload = { question, options, recommendation };
    if (open && open.text === clampPayload('NEEDS_INPUT', payload).payload.question) return { question_id: open.id, event_id: asked.at(-1).id, clamped: false };
    const question_id = `q${asked.length + 1}`;
    return { question_id, ...file('NEEDS_INPUT', { question_id, ...payload }) };
  }

  function checkHarness(payload) {
    const previous = readStream(home, lead).findLast(({ type }) => type === 'HARNESS')?.payload ?? null;
    const { ok, error, harness } = validateHarness(payload, { previous });
    if (!ok) badArgument(error);
    const command = payload.verify_command;
    if (command !== undefined && command !== null && (typeof command !== 'string' || command.length > MAX_COMMAND)) badArgument(`verify_command must be one command of at most ${MAX_COMMAND} characters`);
    return { ...payload, harness_id: harness.id };
  }

  return {
    soma_task() {
      const row = getRow(readFleet(home), lead);
      if (!row) throw new SomaError('E_UNKNOWN_LEAD', `there is no task "${lead}"`);
      const { source: _, ...budget } = budgetFor(row, loadConfig(home).config);
      const { id, title, brief, repo, worktree, branch, base_branch, base_sha, verify_hint, harness } = row;
      return withMessages({ id, title, brief, repo, worktree, branch, base_branch, base_sha, verify_hint, harness, budget: { ...budget, used: usedBy(files) } });
    },
    soma_report({ type, payload = {} }) {
      mustBeWorking();
      if (type === 'NEEDS_INPUT') return withMessages(fileQuestion(payload));
      return withMessages(file(type, type === 'HARNESS' ? checkHarness(payload) : payload));
    },
    soma_checkpoint({ note }) {
      mustBeWorking();
      const { event_id } = file('MILESTONE', { note, checkpoint: true });
      return withMessages({ event_id });
    },
    async soma_ask(args, { signal }) {
      mustBeWorking();
      const { question_id } = fileQuestion(args);
      const { ask_wait_s, mailbox_poll_ms } = orElse(() => loadConfig(home).config, DEFAULTS);
      const until = deps.now() + ask_wait_s * 1000;
      while (!signal.aborted && deps.now() < until && !answerTo(home, lead, question_id)) {
        await deps.sleep(Math.min(mailbox_poll_ms, until - deps.now()), { signal }).catch(() => {});
      }
      if (signal.aborted) return null; // nobody would read the messages this could take along
      const delivered = orElse(() => answerTo(home, lead, question_id), null);
      const { messages } = withMessages({ answer: delivered?.text }); // and with them an answer that came a moment ago
      const answer = delivered ?? messages.find((m) => m.kind === 'answer' && m.question_id === question_id);
      if (!answer) return { question_id, status: 'NO_ANSWER_YET', instruction: 'End your turn now. You will be resumed with the answer.', messages };
      return { question_id, status: 'ANSWERED', answer: answer.text, messages: messages.filter(({ id }) => id !== answer.id) };
    },
  };
}

// ------------------------------------------------------------------------------------------------------- controls

const ORDER = ['waiting', 'parked', 'running', 'completing', 'queued']; // and then what is finished
const SHOWN = [
  'id', 'title', 'repo', 'status', 'reason', 'harness', 'branch', 'attempts', 'brief', 'verify_hint', 'verify_command', 'base_branch', 'base_sha',
  'worktree', 'source', 'created', 'started_at', 'finished_at', 'updated',
];

/** Does a recorded process still run? It is told apart from a later one with the same pid by its start time. */
function isRunning(recorded, deps) {
  if (!recorded?.pid || !recorded.start) return false;
  try {
    const start = deps.pidStart(recorded.pid);
    return start !== null && sameStart(start, recorded.start);
  } catch {
    return true; // unknown; treat it as running, because ending a row under a live lead is the worse mistake
  }
}

/** The last `max` bytes of a file as text. The first line may be cut. */
function tailOf(path, max) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return '';
    throw e;
  }
  try {
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, max));
    readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return bytes.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * What an orchestrator or the operator can do to the fleet. The bus offers these as tools to whoever holds the lease, and
 * the CLI calls them directly. Refusals are thrown as SomaError. `by` goes into the events. Replies are complete, however
 * long; making them fit is up to the bus.
 */
export function createControls({ home, by, deps = busDeps }) {
  const p = paths(home);
  const config = () => loadConfig(home).config;
  const event = (type, lead, payload) => appendEvent(home, 'fleet', { type, lead, payload }, deps);
  const badState = (message) => { throw new SomaError('E_BAD_STATE', message); };
  /** `codex-soma clean` took its worktree. A lead that had begun can't go on in a new one, so nobody would read an order either. */
  const refuseCleaned = (row) => {
    if (row.thread_id && !row.worktree) badState(`the worktree of ${row.id} was cleaned away, so it can't go on. Queue what is left as a new task`);
  };
  const rowOf = (fleet, lead) => {
    const row = isValidId(lead) ? getRow(fleet, lead) : null;
    if (!row) throw new SomaError('E_UNKNOWN_LEAD', `there is no task "${lead}"`);
    return row;
  };
  const questionOf = (lead) => {
    const asked = openQuestion(readStream(home, lead));
    return asked && !answerTo(home, lead, asked.id) ? asked : null;
  };
  /** A row's budget and how full it is, judged against its present caps. */
  const budgetOf = (row, settings) => {
    const budget = budgetFor(row, settings);
    const used = usedBy(p.lead(row.id));
    const { state, pct } = budgetVerdict({ est_tokens: used.tokens, requests: used.requests }, used.active_minutes, budget);
    return { ...budget, used, pct: Math.floor(pct * 100), spent: state === 'trip' };
  };

  /**
   * May there be processes of this lead that have to end first, or files that its check has moved aside? Its runner or its check
   * takes care of that, or else the watchdog or `codex-soma kill`, and whoever does it moves the row. One that has died can have
   * left something that nobody has written down.
   */
  function isUntidy(row) {
    const files = p.lead(row.id);
    if (row.status === 'running' || row.status === 'waiting') {
      const runner = readJson(files.runner, { missing: null });
      const endedWell = runner?.phase === 'stopped' && runner.beat > row.launched_at; // and nothing has been started since
      return !endedWell || isRunning(runner, deps);
    }
    return row.status === 'completing' && (['starting', 'running'].includes(readJson(files.gate, { missing: {} }).state) || isAside(files));
  }

  /** The watchdog notes every round it makes. One that has stopped doing so is no help, even if its process is there. */
  function watchdogAlive({ tick_ms }) {
    const { pid, beat } = readJson(p.watchdog, { missing: {} });
    return Boolean(pid) && deps.isAlive(pid) && deps.now() - beat < Math.max(60_000, 5 * tick_ms);
  }

  function pauseState() {
    if (!existsSync(p.queuePaused)) return { paused: false };
    try {
      return { paused: true, pause_reason: readJson(p.queuePaused).reason ?? null };
    } catch {
      return { paused: true, pause_reason: null }; // somebody made the file by hand
    }
  }

  function describe(row, settings, fleet) {
    const waits = waitsFor(fleet, row);
    const question = FINISHED.has(row.status) ? null : questionOf(row.id);
    const gate = row.gate_result;
    return {
      ...Object.fromEntries(SHOWN.map((name) => [name, row[name]])),
      ...(waits && { waits_for: waits.id }),
      question: question && { id: question.id, text: question.text, asked_at: question.asked_at },
      budget: budgetOf(row, settings),
      gate: gate && { round: gate.round, pass: gate.pass, reasons: gate.reasons, verify: gate.verify },
    };
  }

  return {
    status({ lead } = {}) {
      const settings = config();
      const fleet = readFleet(home);
      const counts = {};
      for (const { status } of fleet.tasks) counts[status] = (counts[status] ?? 0) + 1;
      const rank = ({ status }) => (FINISHED.has(status) ? ORDER.length : ORDER.indexOf(status));
      const rows = lead ? [rowOf(fleet, lead)] : fleet.tasks.toSorted((a, b) => rank(a) - rank(b) || b.finished_at - a.finished_at);
      const until = readJson(p.backpressure, { missing: null })?.until ?? null;
      const lease = readLease(home);
      return {
        leads: rows.map((row) => describe(row, settings, fleet)),
        counts,
        slots: { used: slotsUsed(fleet), max: settings.max_leads },
        ...pauseState(),
        frozen_until: until > deps.now() ? until : null,
        limits: currentLimits([...fleet.tasks.map(({ id }) => p.lead(id)), p.orch].map(({ usage }) => readJson(usage, { missing: {} }).rate), deps.now()),
        watchdog_alive: watchdogAlive(settings),
        lease: lease && { seq: lease.seq, holder_id: lease.holder_id, kind: lease.kind, heartbeat_at: lease.heartbeat_at, stale: isStale(lease, deps, { staleMs: settings.lease_stale_s * 1000 }) },
      };
    },

    enqueue({ tasks }) {
      return updateFleet(home, (fleet) => enqueue(fleet, tasks, config(), deps.now())).result;
    },

    answer({ lead, answer, question_id }) {
      const row = rowOf(readFleet(home), lead);
      const asked = openQuestion(readStream(home, lead));
      if (!asked) badState(`${lead} has no open question. Use soma_send for a message`);
      if (question_id !== undefined && question_id !== asked.id) badState(`the open question of ${lead} is ${asked.id}, not ${question_id}: ${asked.text}`);
      if (answerTo(home, lead, asked.id)) badState(`${asked.id} of ${lead} is already answered. Use soma_send to correct it`);
      const { id } = post(home, lead, { kind: 'answer', text: answer, question_id: asked.id, from: by }, deps);
      return { message_id: id, question_id: asked.id, status: row.status };
    },

    send({ lead, message }) {
      const row = rowOf(readFleet(home), lead);
      if (row.status === 'done') badState(`${lead} is done, so nobody would read this. Queue a new task instead`);
      refuseCleaned(row);
      return { message_id: post(home, lead, { kind: 'message', text: message, from: by }, deps).id, status: row.status };
    },

    /** 'killed' when nothing had to be ended, 'stopping' when somebody else does that now, or how the task had ended before. */
    async kill({ lead, reason }) {
      const over = rowOf(readFleet(home), lead);
      const { status: before } = over;
      if (FINISHED.has(before)) {
        // Nothing should be left of it. But whoever stops it once more may have seen something.
        const { ended } = await endAll(p.lead(lead), { until: endOfLife(p.lead(lead), over, deps), say: logTo(p.log(lead)) }, deps);
        if (ended.length === 0) badState(`${lead} is already ${before}`);
        event('KILLED', lead, { by, reason });
        return { status: before, ended: ended.length };
      }
      const { result } = updateFleet(home, (fleet) => {
        const row = rowOf(fleet, lead);
        if (FINISHED.has(row.status)) badState(`${lead} is already ${row.status}`);
        if (isUntidy(row)) {
          writeJsonAtomic(p.lead(lead).stop, { by, reason, at: deps.now() });
          return 'stopping'; // whoever runs it ends the processes first and then moves the row
        }
        transition(row, 'killed', { reason, now: deps.now() });
        return 'killed';
      });
      event('KILLED', lead, { by, reason });
      return { status: result };
    },

    resume({ lead, note }) {
      const files = p.lead(rowOf(readFleet(home), lead).id);
      updateFleet(home, (fleet) => {
        const row = rowOf(fleet, lead);
        if (row.status === 'done') badState(`${lead} is done, and its branch may be in use. Queue the follow-up under a new id`);
        if (!['failed', 'killed', 'parked'].includes(row.status)) badState(`${lead} is ${row.status}; only a failed, killed or parked lead can be resumed`);
        refuseCleaned(row);
        if (budgetOf(row, config()).spent) badState(`the budget of ${lead} is spent. Raise it with soma_budget first`);
        // Before the row is in the queue, because from then on the lead may start at any moment. A note answers a question
        // that is still open. Otherwise the lead would go back to waiting for one after its next turn.
        const asked = note && openQuestion(readStream(home, lead));
        const open = asked && !answerTo(home, lead, asked.id);
        if (note) post(home, lead, { ...(open ? { kind: 'answer', question_id: asked.id } : { kind: 'message' }), text: note, from: by }, deps);
        rmSync(files.stop, { force: true });
        rmSync(files.budgetTripped, { force: true });
        transition(row, 'queued', { now: deps.now() });
      });
      event('RESUMED', lead, { by, ...(note && { note }) });
      return { status: 'queued' };
    },

    budget({ lead, ...caps }) {
      const settings = config();
      const { result } = updateFleet(home, (fleet) => {
        const row = rowOf(fleet, lead);
        if (row.status === 'done') badState(`${lead} is done`);
        raiseBudget(row, caps, settings);
        const { spent, ...budget } = budgetOf(row, settings);
        return { status: row.status, budget, still_spent: spent };
      });
      return result;
    },

    queue({ action, reason = null }) {
      if (action === 'pause' && !existsSync(p.queuePaused)) writeJsonAtomic(p.queuePaused, { by, reason, at: deps.now() });
      if (action === 'resume') rmSync(p.queuePaused, { force: true });
      return pauseState();
    },

    transcript({ lead, lines = 80 }) {
      rowOf(readFleet(home), lead);
      const all = tailOf(p.lead(lead).turns, 4 << 20).split('\n').flatMap((line) => (renderEvent(parseEvent(line)) ?? '').split('\n')).filter((line) => line.trim() !== '');
      return { text: all.length > 0 ? all.slice(-lines).join('\n') : `${lead} has done nothing yet` };
    },

    async digest() {
      return { markdown: await deps.composeDigest({ fleet: readFleet(home), events: allEvents(home), now: deps.now() }) };
    },
  };
}

// ---------------------------------------------------------------------------------------------- the orchestrator's tools

/**
 * Who makes a call: the Codex thread it comes from. Several sessions can share one bus process, so the process says
 * nothing. A host that does not name a thread gets `fallback`.
 */
export function callerId(message, fallback) {
  let turn = message?.params?._meta?.['x-codex-turn-metadata'];
  if (typeof turn === 'string') {
    try {
      turn = JSON.parse(turn);
    } catch {
      return fallback;
    }
  }
  return typeof turn?.thread_id === 'string' && turn.thread_id !== '' ? turn.thread_id : fallback;
}

/**
 * The tmux pane this session is in, or null. TMUX_PANE alone proves nothing: the shared Codex daemon hands every session
 * the pane of the first. Only when Codex itself runs in that pane's terminal is it ours to be typed into.
 */
async function findPane({ env, ppid, ttyOf, paneTty }) {
  const socket = env.TMUX?.split(',')[0];
  const pane = env.TMUX_PANE;
  if (!socket || !pane) return null;
  const [tty, paneTerminal] = await Promise.all([ttyOf(ppid), paneTty(socket, pane)]);
  return tty && paneTerminal && paneTerminal.replace('/dev/', '') === tty ? { socket, pane, tty, host_pid: ppid } : null;
}

const FINISHED_SHOWN = 10;
const MAX_LINE = 2000;

/** A lead as one entry of a list. What says nothing is left out: a whole fleet has to fit into one reply. */
function short({ id, title, repo, status, reason, harness, branch, attempts, question, budget, gate, updated }) {
  const entry = {
    id, title, repo, status, reason, harness, branch, attempts: attempts || null, question,
    budget: budget.pct > 0 ? { class: budget.class, pct: budget.pct } : null, gate: gate && { round: gate.round, pass: gate.pass }, updated,
  };
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== null));
}

function orchestratorTools({ home, orchSession, deps }) {
  const controls = createControls({ home, by: 'orchestrator', deps });
  const staleMs = () => loadConfig(home).config.lease_stale_s * 1000;
  const contract = () => readFileSync(CONTRACT, 'utf8');
  const notHolder = (message) => { throw new SomaError('E_NOT_HOLDER', message); };

  async function take(me, force) {
    const wake = await findPane(deps);
    return acquire(home, { holder_id: me, kind: 'session', pid: wake?.host_pid ?? null, wake }, { force, deps, staleMs: staleMs() });
  }

  /** The holder's calls are its heartbeat. A session that came back in a new process also brings its new pane. */
  async function beat(me) {
    if (orchSession) return; // its runner does this, also between turns
    const { pid } = readLease(home);
    if (pid !== null && pid !== deps.ppid) await take(me, false);
    else heartbeat(home, me, deps);
  }

  const holds = (me) => readLease(home)?.holder_id === me;

  const tools = {
    async soma_adopt({ force = false }, { me }) {
      const { lease, stolen_from, holder } = orchSession ? { lease: readLease(home) } : await take(me, force);
      if (holder) notHolder(`${holder.holder_id} (${holder.kind}) holds the fleet, last seen ${new Date(holder.heartbeat_at).toISOString()}. Only the operator can decide to take it over, with force`);
      if (lease?.holder_id !== me) notHolder(`the fleet is held by ${lease?.holder_id ?? 'nobody'}. This session gets it from its runner: the operator starts it with "codex-soma orch"`);
      return {
        lease_seq: lease.seq, wake: orchSession ? 'runner' : lease.wake ? 'tmux' : 'pull', stolen_from: stolen_from?.holder_id ?? null,
        unread: unread(home, 'orch', { limit: 0 }).remaining, contract: contract(),
      };
    },
    soma_release(_args, { me }) {
      if (orchSession) throw new SomaError('E_BAD_STATE', 'the runner holds this lease. The operator ends it with "codex-soma orch --stop"');
      release(home, me, deps);
      return { released: true };
    },
    soma_status(args, { me }) {
      const { leads, lease, ...rest } = controls.status(args);
      const more = { ...rest, lease: lease && { ...lease, you: lease.holder_id === me } };
      if (args.lead) return { leads, ...more };
      const open = leads.filter(({ status }) => !FINISHED.has(status));
      const shown = fitting([...open, ...leads.slice(open.length, open.length + FINISHED_SHOWN)].map(short), MAX_REPLY - sizeOf(more));
      return { leads: shown, ...(shown.length < leads.length && { not_shown: leads.length - shown.length }), ...more };
    },
    soma_inbox({ limit = 50, mark_read = true }) {
      const fit = fitting(unread(home, 'orch', { limit }).events).length;
      const { events, cursors, remaining } = unread(home, 'orch', { limit: Math.max(fit, 1) });
      if (mark_read) commitCursors(home, 'orch', cursors);
      return { events, remaining };
    },
    soma_transcript(args) {
      const lines = controls.transcript(args).text.split('\n').map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line));
      return { text: fitting(lines.reverse()).reverse().join('\n') };
    },
    async soma_digest() {
      const lines = (await controls.digest()).markdown.split('\n');
      const shown = fitting(lines);
      return { markdown: [...shown, ...(shown.length < lines.length ? ['', '(Cut here. "codex-soma digest" prints all of it.)'] : [])].join('\n') };
    },
  };
  for (const name of ['enqueue', 'answer', 'send', 'kill', 'resume', 'budget', 'queue']) tools[`soma_${name}`] = (args) => controls[name](args);

  return async (name, args, context) => {
    const me = orchSession ?? context.caller;
    if (name !== 'soma_adopt') { // which settles the lease itself, and can replace a damaged one
      if (holds(me)) await beat(me);
      else if (name !== 'soma_status') {
        const holder = readLease(home)?.holder_id;
        notHolder(`${holder ? `the fleet is held by ${holder}` : 'nobody holds the fleet'}. Call soma_adopt first`);
      }
    }
    return tools[name](args, { ...context, me });
  };
}

// ---------------------------------------------------------------------------------------------------------------- wire

const PROTOCOL = '2025-06-18';
const CODES = {
  E_BAD_ARGUMENT: 'BAD_ARGUMENT', E_EVENT_PAYLOAD: 'BAD_ARGUMENT', E_EVENT_TYPE: 'BAD_ARGUMENT', E_UNKNOWN_LEAD: 'UNKNOWN_LEAD', E_BAD_ID: 'UNKNOWN_LEAD',
  E_BAD_STATE: 'BAD_STATE', E_TRANSITION: 'BAD_STATE', E_NOT_HOLDER: 'NOT_HOLDER', E_LEAD_FORBIDDEN: 'LEAD_FORBIDDEN', E_LOCK_TIMEOUT: 'LOCK_TIMEOUT',
  E_CORRUPT: 'CORRUPT_STATE', E_CONFIG_JSON: 'CORRUPT_STATE', E_CONFIG_INVALID: 'CORRUPT_STATE',
};

/**
 * A bus for one role. `handle(message)` takes one JSON-RPC message and resolves with the reply, or with null when there is
 * none to send. It never rejects. Calls do not wait for each other.
 */
export function createBus({ role, home, lead = null, turn = null, orchSession = null, deps = busDeps }) {
  const isLead = role === 'lead';
  const declared = isLead ? LEAD_TOOLS : ORCH_TOOLS;
  const byName = new Map(declared.map((each) => [each.name, each]));
  const self = `bus-${randomUUID()}`;
  const mine = isLead ? leadTools({ home, lead, turn, deps }) : null;
  const act = isLead ? (name, args, context) => mine[name](args, context) : orchestratorTools({ home, orchSession, deps });
  const waiting = new Map(); // request id → how to end it early

  async function callTool(message) {
    const { name } = message.params;
    const canceller = new AbortController();
    waiting.set(message.id, canceller);
    try {
      // The environment of a lead reaches everything it starts, so a lead's id also bars the way to the other role.
      if (!byName.has(name) || (!isLead && lead)) throw new SomaError('E_LEAD_FORBIDDEN', `${name} is not for leads`);
      const given = message.params.arguments;
      // Models write the type of a report in any case.
      const args = readArguments(byName.get(name), name === 'soma_report' && typeof given?.type === 'string' ? { ...given, type: given.type.toUpperCase() } : given);
      const result = await act(name, args, { signal: canceller.signal, caller: callerId(message, self) });
      return canceller.signal.aborted ? null : { ok: true, ...result };
    } catch (e) {
      const code = CODES[e?.code] ?? 'INTERNAL';
      if (code === 'INTERNAL') deps.log(`${name}: ${e?.stack ?? e}`);
      return { ok: false, error: { code, message: String(e?.message ?? e) } };
    } finally {
      waiting.delete(message.id);
    }
  }

  async function handle(message) {
    const reply = (body) => ({ jsonrpc: '2.0', id: message?.id ?? null, ...body });
    const fail = (code, text_) => reply({ error: { code, message: text_ } });
    if (isObject(message) && message.method === undefined && ('result' in message || 'error' in message)) return null;
    if (!isObject(message) || typeof message.method !== 'string') return fail(-32600, 'not a JSON-RPC request');
    if (message.id === undefined) {
      if (message.method === 'notifications/cancelled') waiting.get(message.params?.requestId)?.abort();
      return null;
    }
    switch (message.method) {
      case 'initialize':
        return reply({ result: { protocolVersion: message.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'codex_soma', version: '0.1.0' }, instructions: INSTRUCTIONS[isLead ? 'lead' : 'orch'] } });
      case 'ping': return reply({ result: {} });
      case 'tools/list': return reply({ result: { tools: declared } });
      case 'tools/call': {
        const name = message.params?.name;
        if (!byName.has(name) && !(isLead && ORCH_TOOLS.some((each) => each.name === name))) return fail(-32602, `there is no tool ${JSON.stringify(name)}`);
        const value = await callTool(message);
        return value && reply({ result: { content: [{ type: 'text', text: encode(value) }] } });
      }
      default: return fail(-32601, `${message.method} is not supported`);
    }
  }

  return { handle, close() { for (const canceller of waiting.values()) canceller.abort(); } };
}

/** Serve newline-delimited JSON-RPC until the input ends. Every line is taken up at once, whatever else is under way. */
export function serve(bus, { input, output }) {
  return new Promise((resolve) => {
    let rest = [];
    const send = (message) => { if (message) output.write(`${JSON.stringify(message)}\n`); };
    const take = (line) => {
      if (line.trim() === '') return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not valid JSON' } });
        return;
      }
      bus.handle(message).then(send);
    };
    input.on('data', (chunk) => {
      let from = 0;
      for (let end = chunk.indexOf(0x0a); end !== -1; end = chunk.indexOf(0x0a, from)) {
        take(Buffer.concat([...rest, chunk.subarray(from, end)]).toString('utf8'));
        rest = [];
        from = end + 1;
      }
      if (from < chunk.length) rest.push(chunk.subarray(from));
    });
    const finish = () => { bus.close(); resolve(); };
    for (const event of ['end', 'close', 'error']) input.on(event, finish);
    output.on('error', finish); // nobody reads the replies any more
  });
}
