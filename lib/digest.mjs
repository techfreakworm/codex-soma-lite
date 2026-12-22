// The report for the operator: what is done and how far to trust it, what needs a person, what is under way.
import { NO_REPO, waitsFor } from './fleet.mjs';
import { plain } from './codex.mjs';
import { writeTextAtomic } from './fsutil.mjs';
import { paths } from './paths.mjs';

const two = (n) => String(n).padStart(2, '0');
const day = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const clock = (ms) => { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const oneLine = (text, max = 300) => {
  const line = plain(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};
/** A reason in one line. Output ends with what matters, so both ends are kept. */
const bothEnds = (text) => {
  const line = oneLine(text, Infinity);
  return line.length > 450 ? `${line.slice(0, 200)} … ${line.slice(-250)}` : line;
};

const SELF_JUDGED = new Set(['H4', 'H6']);
const ORDER = ['done', 'failed', 'killed', 'parked', 'completing', 'waiting', 'running', 'queued'];

/** For work that should carry the operator's signature and doesn't. Null for everything else. */
export const notSigned = (facts) => (facts?.wants_signature && !facts.signed ? `NOT SIGNED: ${oneLine(facts.sign_error ?? 'nobody tried')}` : null);

const FATE = { failed: 'failed', killed: 'was killed' };
/** What a queued task waits for, in words. `waits` is from `waitsFor`. */
export const waiting = ({ id }, { id: base, status, stuck }) => (stuck
  ? `waits for ${base}, which ${FATE[status] ?? 'can\'t start either'}: codex-soma resume ${base}, or codex-soma kill ${id}` : `waits for ${base}`);

/** Codex works, but nobody finds numbers about its tokens. Without them no budget holds. */
export const UNMEASURED = 'its spending can\'t be measured';
export const LOOK_AT = 'Check that Codex is a version that codex-soma was tested with (codex-soma doctor), and that CODEX_HOME is right';

/** Finished work that nobody may check: what a check can read is in the settings of its repository. */
export const uncheckable = ({ repo }) => `can't be checked: its repository "${repo}" is no longer in the settings. Once it is back there, the checks run`;

/** What the completion gate's result is worth. */
function proof({ gate_result: gate, harness }) {
  const { status, source, command, setup_changed: changed } = gate?.verify ?? { status: 'none' };
  const lines = [
    status === 'none' ? 'not verified: there was no command to run'
      : source === 'lead' ? `lead-proposed check: \`${oneLine(command)}\`` : `checks passed: \`${oneLine(command)}\``,
  ];
  if (changed) lines.push(`it used the files that your setup command made as they were then: ${changed} of them had changed since`);
  if (SELF_JUDGED.has(harness)) lines.push(`judged only by the lead itself (${harness}), so read it before you use it`);
  return lines;
}

function finished(row, report) {
  const { ahead = 0, head = '' } = row.gate_result?.facts ?? {};
  const unsigned = notSigned(row.gate_result?.facts);
  const open = [].concat(report?.followups ?? []).map((item) => oneLine(item)).join('; ');
  return [
    `\`${row.branch}\`, ${ahead} commit${ahead === 1 ? '' : 's'}, head \`${head.slice(0, 7)}\``,
    ...(unsigned ? [`**${unsigned}**`] : []),
    ...proof(row),
    ...(report?.summary ? [oneLine(report.summary)] : []),
    ...(open ? [`left open: ${open}`] : []),
  ];
}

const asks = ({ id, question }) => `waits for an answer (\`codex-soma answer ${id}\`): ${oneLine(question?.text ?? '')}`;

const PARKED = {
  'needs-input': asks,
  unmeasured: ({ id }) => `${UNMEASURED}, so it was stopped. ${LOOK_AT}, then: \`codex-soma resume ${id}\``,
  budget: ({ id }) => `stopped at its budget; raise it with \`codex-soma budget ${id}\`, or kill the task`,
  stalled: ({ id }) => `ended several turns without a report; read \`codex-soma peek ${id}\`, then tell it what to do with \`codex-soma send ${id}\``,
};

function needsYou(row, fleet) {
  if (row.status === 'queued') return [waiting(row, waitsFor(fleet, row))];
  if (row.status === 'waiting') return [asks(row)];
  if (row.status === 'completing') return [uncheckable(row)];
  if (row.status === 'parked') return [PARKED[row.reason]?.(row) ?? `parked: ${oneLine(row.reason ?? 'no reason recorded')}`];
  return [
    `${row.status}: ${oneLine(row.reason ?? 'no reason recorded')}`,
    ...(row.gate_result?.pass === false ? row.gate_result.reasons.map(bothEnds) : []),
    ...(row.branch ? [`work so far is on \`${row.branch}\``] : []),
  ];
}

const underWay = (row, fleet) => [
  waitsFor(fleet, row) ? waiting(row, waitsFor(fleet, row)) : row.reason === 'usage-limit' ? `continues by itself at ${clock(row.parked_until)}, when the usage limit resets` : row.status,
];

const entries = (rows, details) => rows.map((row) => `- **${row.id}** ${oneLine(row.title)}\n${details(row).map((line) => `  - ${line}`).join('\n')}`).join('\n');

/** The digest as markdown. `events` are the leads' reports, oldest first. */
export function composeDigest({ fleet: { tasks }, events, now }) {
  const heading = `# Fleet digest, ${day(now)} ${clock(now)}`;
  const fleet = { tasks };
  if (tasks.length === 0) return `${heading}\n\nNothing has been queued yet.\n`;
  const reports = new Map(events.filter(({ type }) => type === 'COMPLETED').map(({ lead, payload }) => [lead, payload]));
  const counts = ORDER.map((status) => [tasks.filter((row) => row.status === status).length, status]).filter(([n]) => n > 0);
  const done = tasks.filter((row) => row.status === 'done');
  const passes = (row) => row.status === 'parked' && row.reason === 'usage-limit';
  const stuck = tasks.filter((row) => (['failed', 'killed', 'parked', 'waiting'].includes(row.status) && !passes(row)) || waitsFor(fleet, row)?.stuck || (row.status === 'completing' && row.reason === NO_REPO));
  const active = tasks.filter((row) => !done.includes(row) && !stuck.includes(row));
  const section = (title, rows, details) => (rows.length > 0 ? [`## ${title}\n\n${entries(rows, details)}`] : []);
  const checklist = tasks.map((row) => (row.status === 'done' ? `- [x] ${row.id}: ${oneLine(row.title)} (\`${row.branch}\`)` : `- [ ] ${row.id}: ${oneLine(row.title)}`));
  return `${[
    heading,
    counts.map(([n, status]) => `${n} ${status}`).join(', '),
    ...section('Done', done, (row) => finished(row, reports.get(row.id))),
    ...section('Needs you', stuck, (row) => needsYou(row, fleet)),
    ...section('Under way', active, (row) => underWay(row, fleet)),
    `## For the backlog\n\nBacklog files are never edited. To paste:\n\n\`\`\`markdown\n${checklist.join('\n')}\n\`\`\``,
  ].join('\n\n')}\n`;
}

/** Write today's digest, replacing an earlier one of the same day. Returns the file. */
export function writeDigest(home, markdown, now) {
  const file = paths(home).digest(day(now));
  writeTextAtomic(file, markdown);
  return file;
}
