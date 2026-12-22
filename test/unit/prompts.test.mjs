// The files in prompts/ describe one design from three sides: the bus loads harnesses.json, and Codex gets lead.md and
// orchestrator.md on every turn. These tests keep the three in step with each other and with the tools and checks they
// name. They read files only: no Codex, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(`../../prompts/${name}`, import.meta.url), 'utf8');
const lead = read('lead.md');
const orch = read('orchestrator.md');
const registry = JSON.parse(read('harnesses.json'));

const PLACEHOLDERS = ['ID', 'REPO', 'BRANCH', 'BASE_BRANCH', 'BASE_SHA', 'WORKTREE', 'VERIFY', 'MODEL', 'EFFORT'];
const LEAD_TOOLS = ['soma_task', 'soma_report', 'soma_checkpoint', 'soma_ask'];
const ORCHESTRATOR_TOOLS = [
  'soma_adopt', 'soma_release', 'soma_status', 'soma_inbox', 'soma_enqueue', 'soma_answer', 'soma_send', 'soma_kill',
  'soma_resume', 'soma_budget', 'soma_queue', 'soma_transcript', 'soma_digest',
];
const WAKE_EVENTS = [
  'operator message', 'NEEDS_INPUT', 'HARNESS', 'ERROR', 'GAVE_UP', 'budget trip', 'failed checks', 'STALLED',
  'FLEET_DRAINED',
];

const lineCount = (text) => text.trimEnd().split('\n').length;
const cells = (row) => row.split('|').slice(1, -1).map((cell) => cell.trim());

/** The body under one `## ` heading. A missing or renamed heading fails here, not as an empty match further down. */
function section(text, heading) {
  const found = text.split(/^## /m).slice(1).filter((part) => part.split('\n', 1)[0] === heading);
  assert.equal(found.length, 1, `expected exactly one "## ${heading}" section`);
  return found[0];
}

/** The rows of the first table in `text`, without its header and rule. */
function tableRows(text) {
  const rows = text.split('\n').filter((line) => line.startsWith('|'));
  assert.ok(rows.length > 2, 'expected a table');
  return rows.slice(2).map(cells);
}

test('lead.md uses exactly the placeholders the renderer fills, and orchestrator.md uses none', () => {
  const used = [...new Set([...lead.matchAll(/\{\{(.*?)\}\}/g)].map((m) => m[1]))];
  assert.deepEqual(used.sort(), [...PLACEHOLDERS].sort());
  assert.ok(!orch.includes('{{'), 'soma_adopt returns orchestrator.md as it is, so nothing would fill a placeholder');
});

test('both prompts stay short, because they are sent on every turn', () => {
  assert.ok(lineCount(lead) <= 130, `lead.md has ${lineCount(lead)} lines`);
  assert.ok(lineCount(orch) <= 100, `orchestrator.md has ${lineCount(orch)} lines`);
});

test('the registry has H1 to H6, complete, with only H5 switched off', () => {
  assert.deepEqual(Object.keys(registry), ['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  for (const [id, harness] of Object.entries(registry)) {
    for (const key of ['name', 'when', 'budget_class', 'autonomy']) {
      assert.ok(typeof harness[key] === 'string' && harness[key] !== '', `${id}.${key}`);
    }
    assert.ok(harness.iteration?.mode, `${id}.iteration.mode`);
    assert.ok(Array.isArray(harness.stop_conditions) && harness.stop_conditions.length > 0, `${id}.stop_conditions`);
  }
  const off = Object.entries(registry).filter(([, harness]) => harness.enabled === false);
  assert.deepEqual(off.map(([id]) => id), ['H5']);
  assert.match(off[0][1].disabled_reason, /draft PR/);
});

test('the registry describes a solo lead: no team fields and no independent reviewer', () => {
  for (const [id, harness] of Object.entries(registry)) {
    assert.ok(!('team' in harness) && !('primitive' in harness), `${id} still names a team or a primitive`);
    if (harness.enabled === false) continue;
    assert.ok(['mechanical', 'self-review'].includes(harness.verify.kind), `${id}.verify.kind is ${harness.verify.kind}`);
    assert.doesNotMatch(harness.stop_conditions.join('\n'), /verifier|reviewer|APPROVE|REJECT/, `${id}.stop_conditions`);
  }
});

test('the lead\'s harness table matches the registry, in first-match order', () => {
  const [vague, ...rows] = tableRows(section(lead, 'Step 0: choose a harness before any work'));
  assert.match(vague[0], /can't state a checkable "done"/);
  assert.match(vague[1], /soma_ask/);
  assert.match(vague[1], /no work until it is answered/);

  const ids = rows.map((row) => row[1].match(/\*\*(H\d)\*\*/)?.[1]);
  assert.deepEqual(ids, ['H6', 'H3', 'H2', 'H1', 'H4']);
  for (const [i, [, harness, loop, budgetClass]] of rows.entries()) {
    const entry = registry[ids[i]];
    assert.ok(harness.endsWith(entry.name), `${ids[i]} is called ${entry.name} in the registry`);
    assert.equal(budgetClass, entry.budget_class, `${ids[i]} class`);
    const cap = loop.match(/≤(\d+)/)?.[1];
    assert.equal(cap && Number(cap), entry.iteration.max_iterations, `${ids[i]} iteration cap`);
  }
  assert.ok(!/\bH5\b/.test(lead), 'H5 is switched off, so lead.md must not offer it');
});

test('the stop limits in the work loop are the registry\'s', () => {
  const loop = section(lead, 'The work loop').replace(/\s+/g, ' ');
  for (const id of ['H2', 'H3']) {
    const { max_iterations: max, stagnation, no_progress: flat } = registry[id].iteration;
    assert.ok(loop.includes(`after ${max} iterations, after ${stagnation} in a row that fail the same way, or after ${flat} `), id);
  }
  assert.ok(loop.includes(`After ${registry.H4.iteration.max_iterations} rounds`), 'H4');
});

test('the HARNESS example is a report the registry accepts', () => {
  const example = lead.match(/soma_report\(\{ type: "HARNESS"[\s\S]*?\n\} \}\)/)?.[0];
  assert.ok(example, 'expected a HARNESS example');
  const field = (name) => example.match(new RegExp(`^\\s*${name}:\\s*"?([^",]+)`, 'm'))?.[1];
  const entry = registry[field('harness_id')];
  assert.ok(entry && entry.enabled !== false, `${field('harness_id')} is not an enabled harness`);
  assert.equal(field('budget_class'), entry.budget_class);
  assert.equal(field('autonomy'), entry.autonomy);
  assert.ok(Number(field('max_iterations')) <= entry.iteration.max_iterations);
  assert.ok(field('verify_command') && field('plan_summary'));
});

test('each prompt names every tool its reader has, and no tool that does not exist', () => {
  const named = (text) => new Set(text.match(/soma_[a-z]+/g));
  assert.deepEqual([...named(lead)].sort(), [...LEAD_TOOLS].sort());
  assert.deepEqual([...named(orch)].sort(), [...ORCHESTRATOR_TOOLS].sort());
});

test('the triage table has one row for each event that wakes the orchestrator', () => {
  const rows = tableRows(section(orch, 'Every wake'));
  assert.deepEqual(rows.map((row) => row[0]).sort(), [...WAKE_EVENTS].sort());
  for (const [event, action] of rows) assert.ok(action.length > 20, `${event} has no action`);
});

test('lead.md lists the watchdog\'s four completion checks and what a failure costs', () => {
  const done = section(lead, 'Done');
  const checks = done.split('\n').filter((line) => /^\d\. /.test(line));
  assert.equal(checks.length, 4);
  assert.match(checks[0], /git log \{\{BASE_SHA\}\}\.\./);
  assert.match(checks[1], /git status --porcelain/);
  assert.match(checks[2], /Co-Authored-By.*Generated with/);
  assert.match(checks[3], /verify command passes/);
  assert.match(done, /resumed once with the exact reasons/);
  assert.match(done.replace(/\s+/g, ' '), /second failure marks the task failed/);
  for (const field of ['summary', 'paths', 'verify_output', 'followups']) assert.ok(done.includes(`\`${field}\``), field);
});

test('a result that only the lead has judged is never presented as independent', () => {
  assert.match(section(orch, 'Every wake'), /only the lead has judged: every H4 and H6 task, and any the digest labels "lead-proposed check"/);
  assert.match(section(orch, 'Taking in a backlog'), /labels the result "lead-proposed check"/);
  for (const [name, text] of [['lead.md', lead], ['orchestrator.md', orch]]) {
    assert.doesNotMatch(text, /independent/i, `${name} promises a check that P0 does not have`);
  }
});

test('nothing is left over from the Claude Code sibling', () => {
  const sibling = /Claude|\bopus\b|TaskCreate|\bWorkflow\b|AskUserQuestion|sequential-thinking|teammate|split pane|soma-pr|Jira|DEFAULT-REJECT/i;
  for (const [name, text] of [['lead.md', lead], ['orchestrator.md', orch], ['harnesses.json', JSON.stringify(registry)]]) {
    assert.equal(text.match(sibling)?.[0], undefined, name);
  }
});
