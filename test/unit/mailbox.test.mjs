import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { world } from '../helpers.mjs';
import { SomaError, ensureTree, paths } from '../../lib/paths.mjs';
import { answerTo, claim, confirm, pending, post, unclaim } from '../../lib/mailbox.mjs';

const newHome = () => ensureTree(mkdtempSync(join(world.tmp, 'mailbox-'))).home;
const code = (expected) => (e) => e instanceof SomaError && e.code === expected;
const texts = (messages) => messages.map((m) => m.text);
const say = (text, extra = {}) => ({ kind: 'message', text, from: 'orch', ...extra });

test('a posted message is stored as given, with an id, and is pending in order', () => {
  const home = newHome();
  const first = post(home, 'task-1', { kind: 'answer', text: 'Use B.', question_id: 'q1', from: 'orch' });
  assert.match(first.id, /^\d{13}-\d{4}-[0-9a-z]+$/);
  assert.equal(first.ts, Number(first.id.slice(0, 13)));
  assert.deepEqual(first, { id: first.id, ts: first.ts, kind: 'answer', text: 'Use B.', question_id: 'q1', from: 'orch' });
  const second = post(home, 'task-1', say('Also: hurry.'));
  assert.equal(second.question_id, null);
  assert.ok(second.id > first.id);
  assert.deepEqual(pending(home, 'task-1'), [first, second]);
  assert.deepEqual(pending(home, 'task-2'), [], 'nobody wrote to this lead');
});

test('a message needs a known kind, some text and a real lead', () => {
  const home = newHome();
  assert.throws(() => post(home, 'task-1', { kind: 'note', text: 'x' }), code('E_BAD_ARGUMENT'));
  assert.throws(() => post(home, 'task-1', { kind: 'message', text: '  ' }), code('E_BAD_ARGUMENT'));
  assert.throws(() => post(home, 'task-1', { kind: 'answer', text: 'x' }), code('E_BAD_ARGUMENT'), 'an answer must say to what');
  for (const long of ['x'.repeat(16001), '語'.repeat(5400)]) assert.throws(() => post(home, 'task-1', say(long)), code('E_BAD_ARGUMENT'), 'it is refused, not cut');
  post(home, 'task-1', say('x'.repeat(16000)));
  assert.throws(() => post(home, '../x', say('x')), code('E_BAD_ID'));
  for (const kind of ['message', 'budget', 'gate']) post(home, 'task-1', { kind, text: 'x' });
});

test('a claim takes everything pending, once', () => {
  const home = newHome();
  post(home, 'task-1', say('a'));
  post(home, 'task-1', say('b'));
  assert.deepEqual(texts(claim(home, 'task-1', { turn: 1, by: 'bus' })), ['a', 'b']);
  assert.deepEqual(claim(home, 'task-1', { turn: 1, by: 'runner' }), []);
  assert.deepEqual(pending(home, 'task-1'), []);
  post(home, 'task-1', say('c'));
  assert.deepEqual(texts(claim(home, 'task-1', { turn: 1, by: 'bus' })), ['c']);
  assert.throws(() => claim(home, 'task-1', { by: 'bus' }), code('E_BAD_ARGUMENT'), 'without a turn nobody could confirm or release it');
});

test('whoever claims can leave some for later', () => {
  const home = newHome();
  for (const text of ['a', 'b', 'c']) post(home, 'task-1', say(text));
  const twoAtMost = (messages) => messages.slice(0, 2);
  assert.deepEqual(texts(claim(home, 'task-1', { turn: 't1', by: 'bus', fit: twoAtMost })), ['a', 'b']);
  assert.deepEqual(texts(pending(home, 'task-1')), ['c']);
  assert.deepEqual(texts(claim(home, 'task-1', { turn: 't1', by: 'bus', fit: twoAtMost })), ['c']);
});

test('a turn that dies gives its messages back; one that completes keeps them', () => {
  const home = newHome();
  const a = post(home, 'task-1', say('a'));
  claim(home, 'task-1', { turn: 1, by: 'bus' });
  unclaim(home, 'task-1', 1);
  assert.deepEqual(pending(home, 'task-1'), [a]);
  assert.deepEqual(claim(home, 'task-1', { turn: 2, by: 'runner' }), [a], 'the same id, so the lead can tell a repeat');
  confirm(home, 'task-1', 2);
  unclaim(home, 'task-1', 2);
  unclaim(home, 'task-1');
  assert.deepEqual(pending(home, 'task-1'), []);
});

test('confirm and unclaim touch only the turn they name; unclaim without one releases every open claim', () => {
  const home = newHome();
  for (const [text, turn] of [['a', 1], ['b', 2], ['c', 3]]) {
    post(home, 'task-1', say(text));
    claim(home, 'task-1', { turn, by: 'bus' });
  }
  confirm(home, 'task-1', 1);
  unclaim(home, 'task-1', 2);
  assert.deepEqual(texts(pending(home, 'task-1')), ['b']);
  unclaim(home, 'task-1');
  assert.deepEqual(texts(pending(home, 'task-1')), ['b', 'c']);
});

test('confirm and unclaim are harmless when there is nothing to do', () => {
  const home = newHome();
  confirm(home, 'task-1', 1);
  unclaim(home, 'task-1', 1);
  unclaim(home, 'task-1');
  assert.deepEqual(pending(home, 'task-1'), []);
});

test('the answer to a question can be found whether or not it was delivered', () => {
  const home = newHome();
  assert.equal(answerTo(home, 'task-1', 'q1'), null);
  post(home, 'task-1', say('Still thinking.', { question_id: 'q1' }));
  assert.equal(answerTo(home, 'task-1', 'q1'), null, 'a message about a question is not its answer');
  post(home, 'task-1', { kind: 'answer', text: 'yes', question_id: 'q1' });
  assert.equal(answerTo(home, 'task-1', 'q1').text, 'yes');
  assert.equal(answerTo(home, 'task-1', 'q2'), null);
  claim(home, 'task-1', { turn: 1, by: 'bus' });
  confirm(home, 'task-1', 1);
  assert.equal(answerTo(home, 'task-1', 'q1').text, 'yes');
});

test('a damaged line loses that line only; a damaged claim file is an error', () => {
  const home = newHome();
  post(home, 'task-1', say('a'));
  appendFileSync(paths(home).lead('task-1').mailbox, 'garbage\n{"text":"no id"}\n');
  post(home, 'task-1', say('b'));
  assert.deepEqual(texts(pending(home, 'task-1')), ['a', 'b']);
  writeFileSync(paths(home).lead('task-1').delivered, '{');
  assert.throws(() => pending(home, 'task-1'), code('E_CORRUPT'));
  assert.throws(() => claim(home, 'task-1', { turn: 1, by: 'bus' }), code('E_CORRUPT'));
});

test('two processes that claim at the same time share the messages, and none twice', async () => {
  const home = newHome();
  for (let i = 0; i < 60; i += 1) post(home, 'task-1', say(`m${i}`));
  const lib = JSON.stringify(new URL('../../lib/mailbox.mjs', import.meta.url).href);
  const source = `import { claim, post } from ${lib}; const [, home, turn] = process.argv; const mine = [];
    for (let i = 0; i < 40; i += 1) { mine.push(...claim(home, 'task-1', { turn: Number(turn), by: 'x' }).map((m) => m.text)); if (i < 20) post(home, 'task-1', { kind: 'message', text: turn + ':' + i }); }
    console.log(JSON.stringify(mine));`;
  const run = async (turn) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', source, home, String(turn)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    proc.stdout.on('data', (d) => { out += d; });
    await once(proc, 'close');
    return JSON.parse(out);
  };
  const taken = (await Promise.all([run(1), run(2), run(3)])).flat();
  assert.equal(new Set(taken).size, taken.length, 'a message was claimed twice');
  assert.equal(taken.length + pending(home, 'task-1').length, 120);
});
