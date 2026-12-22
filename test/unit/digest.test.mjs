import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { world } from '../helpers.mjs';
import { composeDigest, writeDigest } from '../../lib/digest.mjs';

const NOW = new Date(2026, 11, 22, 16, 40).getTime();
const row = (id, status, extra = {}) => ({ id, title: `Title of ${id}`, status, reason: null, branch: `soma/${id}`, harness: 'H2', gate_result: null, question: null, ...extra });
const passed = (source = 'task', extra = {}) => ({ round: 1, pass: true, reasons: [], verify: { status: 'pass', source, command: 'npm test' }, facts: { head: 'abcdef0123456', ahead: 3, signed: true }, ...extra });
const digest = (tasks, events = []) => composeDigest({ fleet: { tasks }, events, now: NOW });

test('a finished task shows its branch, its commits and what proved it', () => {
  const text = digest([row('a', 'done', { gate_result: passed() })], [{ type: 'COMPLETED', lead: 'a', payload: { summary: 'Search works.\nReally.', followups: ['tidy up', 'docs'] } }]);
  assert.match(text, /^# Fleet digest, 2026-12-22 16:40\n\n1 done\n/);
  assert.match(text, /\*\*a\*\* Title of a\n  - `soma\/a`, 3 commits, head `abcdef0`\n  - checks passed: `npm test`\n  - Search works\. Really\.\n  - left open: tidy up; docs/);
});

test('it says when a result is worth less than it looks', () => {
  assert.match(digest([row('a', 'done', { gate_result: passed('lead') })]), /lead-proposed check: `npm test`/);
  assert.match(digest([row('a', 'done', { gate_result: passed('none', { verify: { status: 'none', source: 'none', command: null } }) })]), /not verified: there was no command to run/);
  assert.match(digest([row('a', 'done', { gate_result: passed('task', { verify: { status: 'pass', source: 'task', command: 'npm test', setup_changed: 2 } }) })]), /checks passed: `npm test`\n  - it used the files that your setup command made as they were then: 2 of them had changed since/);
  for (const harness of ['H4', 'H6']) assert.match(digest([row('a', 'done', { harness, gate_result: passed() })]), /judged only by the lead itself \(H\d\)/);
  assert.match(digest([row('a', 'done', { gate_result: passed('task', { facts: { head: 'abcdef0', ahead: 1, signed: false, wants_signature: true, sign_error: 'no key' } }) })]), /1 commit, head `abcdef0`\n  - \*\*NOT SIGNED: no key\*\*/);
  assert.doesNotMatch(digest([row('a', 'done', { gate_result: passed('task', { facts: { head: 'abcdef0', ahead: 1, signed: false, wants_signature: false } }) })]), /signed/, 'whoever never signs need not be told');
});

test('whatever needs a person comes before what is still running', () => {
  const text = digest([
    row('q', 'queued'), row('r', 'running'), row('w', 'waiting', { question: { id: 'q2', text: 'Which size?' } }),
    row('p', 'parked', { reason: 'needs-input', question: { id: 'q1', text: 'Which\ncolour?' } }),
    row('l', 'parked', { reason: 'usage-limit', parked_until: NOW + 3_600_000 }),
    row('f', 'failed', { reason: 'checks failed twice', gate_result: { ...passed(), pass: false, reasons: ['There is no commit.', `npm test failed.\n${'ok\n'.repeat(500)}2 tests failed\n`] } }),
    row('k', 'killed', { reason: 'stopped on request' }),
  ]);
  assert.match(text, /\n1 failed, 1 killed, 2 parked, 1 waiting, 1 running, 1 queued\n/);
  assert.match(text, /\*\*p\*\* Title of p\n  - waits for an answer \(`codex-soma answer p`\): Which colour\?/);
  assert.match(text, /\*\*f\*\* Title of f\n  - failed: checks failed twice\n  - There is no commit\.\n  - npm test failed\. ok .{0,200} … .{0,300}2 tests failed\n  - work so far is on `soma\/f`/);
  assert.match(text, /\*\*l\*\* Title of l\n  - continues by itself at 17:40/);
  assert.ok(text.indexOf('## Needs you') < text.indexOf('## Under way'));
  assert.ok(text.indexOf('**w**') < text.indexOf('## Under way'), 'somebody has to answer it');
  assert.ok(text.indexOf('**l**') > text.indexOf('## Under way'), 'a usage limit passes without help');
});

test('the checklist can be pasted into a backlog', () => {
  assert.match(digest([row('a', 'done', { gate_result: passed() }), row('f', 'failed', { reason: 'x' })]), /```markdown\n- \[x\] a: Title of a \(`soma\/a`\)\n- \[ \] f: Title of f\n```/);
  assert.match(digest([]), /Nothing has been queued yet\./);
});

test('a digest is filed under its day and replaced by a newer one', () => {
  const file = writeDigest(world.home, 'one', NOW);
  assert.equal(writeDigest(world.home, 'two', NOW), file);
  assert.ok(file.endsWith('/digests/2026-12-22.md'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
});
