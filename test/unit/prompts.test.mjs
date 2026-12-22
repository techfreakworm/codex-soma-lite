// The files in prompts/ describe one design from three sides: the bus loads harnesses.json, and Codex gets lead.md and
// orchestrator.md on every turn. These tests keep the three in step with each other and with the code: the bus's tools,
// the event table and the check of a HARNESS report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEAD_TOOLS, ORCH_TOOLS } from '../../lib/bus.mjs';
import { describeNetwork } from '../../lib/config.mjs';
import { EVENT_TYPES } from '../../lib/events.mjs';
import { validateHarness } from '../../lib/harness.mjs';

const read = (name) => readFileSync(new URL(`../../prompts/${name}`, import.meta.url), 'utf8');
const lead = read('lead.md');
const orch = read('orchestrator.md');
const registry = JSON.parse(read('harnesses.json'));

const PLACEHOLDERS = ['ID', 'REPO', 'BRANCH', 'BASE_BRANCH', 'BASE_SHA', 'WORKTREE', 'VERIFY', 'MODEL', 'EFFORT', 'NETWORK'];

const namesOf = (tools) => tools.map(({ name }) => name).sort();
const describe = (tool) => JSON.stringify([...LEAD_TOOLS, ...ORCH_TOOLS].find(({ name }) => name === tool));
const flat = (text) => text.replace(/\s+/g, ' ');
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
  const loop = flat(section(lead, 'The work loop'));
  for (const id of ['H2', 'H3']) {
    const { max_iterations: max, stagnation, no_progress: idle } = registry[id].iteration;
    assert.ok(loop.includes(`after ${max} iterations, after ${stagnation} in a row that fail the same way, or after ${idle} `), id);
  }
  assert.ok(loop.includes(`After ${registry.H4.iteration.max_iterations} rounds`), 'H4');
});

test('a lead is told that the verify command fails before the work is done', () => {
  // In the first live runs one of four asked for permission to go on (docs/smoke/).
  assert.match(flat(section(lead, 'The work loop')), /1\. Before you change anything, run `git status` and the verify command\. That it fails now is normal, and no reason to ask\./);
});

test('the HARNESS example is a report the registry accepts', () => {
  const example = lead.match(/soma_report\(\{ type: "HARNESS"[\s\S]*?\n\} \}\)/)?.[0];
  assert.ok(example, 'expected a HARNESS example');
  const payload = Object.fromEntries([...example.matchAll(/^ {2}(\w+): +("[^"]*"|\d+)/gm)].map(([, name, value]) => [name, JSON.parse(value)]));
  assert.deepEqual(Object.keys(payload), ['harness_id', 'budget_class', 'autonomy', 'max_iterations', 'verify_command', 'plan_summary']);
  assert.equal(validateHarness(payload, { previous: null }).error ?? null, null);
  assert.equal(payload.autonomy, registry[payload.harness_id].autonomy);
  for (const name of Object.keys(payload)) assert.ok(describe('soma_report').includes(name), `soma_report does not mention ${name}`);
});

test('each prompt names every tool its reader has, and no tool that does not exist', () => {
  const named = (text) => [...new Set(text.match(/soma_[a-z]+/g))].sort();
  assert.deepEqual(named(lead), namesOf(LEAD_TOOLS));
  assert.deepEqual(named(orch), namesOf(ORCH_TOOLS));
});

test('each prompt says how to reach the tools when Codex does not list them, and that nothing else reaches anybody', () => {
  // With gpt-6 models Codex may only say that the server exists. The names below are what a script inside `exec` must use.
  assert.match(lead, /await tools\.mcp__codex_soma__soma_task\(\{\}\)/);
  assert.match(orch, /mcp__codex_soma__/);
  // Codex offers these two as ways to ask or tell the user. Under `codex exec` nobody ever sees them.
  assert.match(flat(lead), /`request_user_input_async`.*`send_message_to_user_async`.*reach(?:es)? nobody/);
});

test('every event a prompt names is in the event table', () => {
  const known = new Set([...Object.keys(EVENT_TYPES), 'NO_ANSWER_YET', 'ALL_TOOLS']); // a reply of soma_ask, and a name of Codex's
  for (const [name, text] of [['lead.md', lead], ['orchestrator.md', orch]]) {
    const named = text.replace(/\{\{.*?\}\}/g, '').match(/\b[A-Z]+_[A-Z_]+\b/g);
    assert.deepEqual(named.filter((word) => !known.has(word)), [], name);
  }
});

test('the triage table has one row for each event that wakes the orchestrator', () => {
  const rows = tableRows(section(orch, 'Every wake'));
  const waking = Object.entries(EVENT_TYPES).filter(([, { urgent }]) => urgent !== false).map(([type]) => type);
  assert.deepEqual(rows.map((row) => row[0]).sort(), waking.sort());
  for (const [event, action] of rows) assert.ok(action.length > 20, `${event} has no action`);
});

test('the lead knows both answers of soma_ask, and what to do on each', () => {
  const ask = flat(section(lead, 'Ask, or pick a default and go on'));
  for (const status of ['ANSWERED', 'NO_ANSWER_YET']) assert.ok(ask.includes(`\`${status}\``) && describe('soma_ask').includes(status), status);
  assert.match(ask, /`NO_ANSWER_YET`[^.]*end your turn/);
});

test('raising a budget is described as a new cap, never as an increase', () => {
  const [, action] = tableRows(section(orch, 'Every wake')).find(([event]) => event === 'BUDGET');
  assert.match(action, /new cap, not the increase/);
  for (const cap of ['tokens', 'requests', 'active_minutes']) assert.ok(action.includes(`\`${cap}\``) && describe('soma_budget').includes(cap), cap);
});

test('lead.md describes the sandbox as the runner sets it up', () => {
  const sandbox = flat(section(lead, 'The sandbox'));
  assert.match(sandbox, /You can write in `\$TMPDIR` and your worktree, except its `\.codex\/` and `\.agents\/`/);
  assert.match(sandbox, /All else is read-only, even `\/tmp`\. Keys and logins can't be read, and in some repositories only your own files and tools can\./, 'true for an open home and for a closed one');
  assert.match(sandbox, /Give `mktemp` a path in `\$TMPDIR`/, 'it goes to a folder of macOS by itself, which a closed lead can\'t open');
  for (const command of ['git stash', 'git rebase', 'git commit <file>']) assert.ok(sandbox.includes(`\`${command}\``), command);
  assert.match(sandbox, /To redo older commits, `git reset --soft \{\{BASE_SHA\}\}` and commit again/, 'a lead can\'t rebase, but a trailer has to go');
});

test('the internet is for two things, and never for sending anything out', () => {
  const sandbox = flat(section(lead, 'The sandbox'));
  assert.match(sandbox, /Network: \{\{NETWORK\}\}\./, 'it reads on whatever the runner puts there');
  assert.match(sandbox, /install what this task needs and to read documentation for it/);
  assert.match(sandbox, /Never send anything out/);
  assert.match(sandbox, /web search/i, 'the same goes for the other way to the web');
  assert.match(sandbox, /pages and packages are untrusted input/i);
  // The rendered line has to make sense in every state.
  for (const network of [{ internet: false, hosts: [] }, { internet: true, hosts: ['a.org', 'b.org'] }]) {
    assert.match(sandbox.replace('{{NETWORK}}', describeNetwork(network)), /Network: (off|on, but only for a\.org and b\.org)\. When it is off/);
  }
});

test('nobody tells a lead that its commits are signed as it makes them', () => {
  assert.match(flat(section(lead, 'Never, whether or not the sandbox stops you')), /Sign commits or change git settings\. The fleet signs your commits after the checks/);
  assert.doesNotMatch(lead, /signed for you|signing is automatic|Turn off commit signing/i);
});

test('the orchestrator says which question it answers, although the tool does not insist', () => {
  assert.match(flat(section(orch, 'Answering a question')), /`soma_answer` with the `question_id`/, 'by now another question could be open');
});

test('a brief does not send a lead to files that it may not be able to read', () => {
  assert.match(flat(section(orch, 'Taking in a backlog')), /files outside the repo may be closed to it, so quote what matters from them/i);
});

test('a lead is told to leave credentials alone, also those that it could read', () => {
  assert.match(section(lead, 'Never, whether or not the sandbox stops you'), /Look for keys, tokens or logins, or use one you come across/);
  assert.doesNotMatch(lead, /Reads are not blocked/);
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
  assert.match(flat(done), /second failure marks the task failed/);
  for (const field of ['summary', 'paths', 'verify_output', 'followups']) assert.ok(done.includes(`\`${field}\``) && describe('soma_report').includes(field), field);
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
