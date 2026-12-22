import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../../lib/config.mjs';
import { validateTask } from '../../lib/fleet.mjs';
import { parseBacklog } from '../../lib/backlog.mjs';

const parse = (...lines) => parseBacklog(lines.join('\n'), { repo: 'app' });

test('an open item becomes a task: id, title, the indented lines as brief, and the verify line', () => {
  const { tasks, errors } = parse(
    '# Backlog', '', 'Some words about it.', '',
    '- [ ] task-1: Fix the receipt total', '  Totals are off by one cent.', '', '  Done when `npm test` passes.', '  verify: npm test -- --grep "total"', '',
    '- [ ] task-2: Second',
    '## Notes', 'task-1 may touch money.ts.', '  This indented line belongs to the notes.',
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(tasks, [
    {
      id: 'task-1', title: 'Fix the receipt total', repo: 'app', brief: 'Fix the receipt total\n\nTotals are off by one cent.\n\nDone when `npm test` passes.',
      verify_hint: 'npm test -- --grep "total"', source: { kind: 'markdown', line: 5 },
    },
    { id: 'task-2', title: 'Second', repo: 'app', brief: 'Second', verify_hint: null, source: { kind: 'markdown', line: 11 } },
  ]);
});

test('what it returns is ready to enqueue', () => {
  const config = { ...structuredClone(DEFAULTS), repos: { app: { path: '/a', base_branch: 'main', setup: '' } } };
  for (const task of parse('- [ ] a: One', '  text', '- [ ] b: Two').tasks) assert.equal(validateTask(task, config).ok, true);
});

test('finished items are skipped, with their text', () => {
  const { tasks, errors } = parse('- [x] a: Done', '  brief of a', '- [X] b: Done too', '- [ ] c: Open');
  assert.deepEqual(tasks.map((t) => [t.id, t.brief]), [['c', 'Open']]);
  assert.deepEqual(errors, []);
});

test('nested lists, code and deeper indentation stay in the brief as written', () => {
  const { tasks } = parse('- [ ] a: One', '  Steps:', '  - [ ] not a task: just a step', '    - deeper', '  ```js', '  if (x) {', '    y();', '  }', '  ```');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].brief, 'One\n\nSteps:\n- [ ] not a task: just a step\n  - deeper\n```js\nif (x) {\n  y();\n}\n```');
});

test('a verify line inside a code block belongs to the code', () => {
  const { tasks } = parse('- [ ] a: One', '  ```yaml', '  verify: not this', '  ```', '  verify: this');
  assert.equal(tasks[0].verify_hint, 'this');
  assert.match(tasks[0].brief, /verify: not this/);
});

test('other list marks, tabs and Windows line ends are understood', () => {
  const { tasks, errors } = parseBacklog('* [ ] a: One\r\n\tfirst\r\n\tverify:  npm test \r\n+ [ ] b: Two\r\n', { repo: 'app' });
  assert.deepEqual(errors, []);
  assert.deepEqual(tasks.map((t) => [t.id, t.brief, t.verify_hint]), [['a', 'One\n\nfirst', 'npm test'], ['b', 'Two', null]]);
});

test('every item that cannot be a task is reported with its line, and the others still count', () => {
  const { tasks, errors } = parse(
    '- [ ] TASK-1: Upper case', '  its brief', '- [ ] no id here', '- [ ] a: ', '- [ ] ok: Fine', '- [ ] ok: Again', '- [ ] b: Two gates', '  verify: one', '  verify: two', '- [ ] orch: Reserved',
  );
  assert.deepEqual(tasks.map((t) => t.id), ['ok']);
  assert.deepEqual(errors.map((e) => e.line), [1, 3, 4, 6, 9, 10]);
  assert.match(errors[0].message, /TASK-1/);
  assert.match(errors[1].message, /- \[ \] id: title/);
  assert.match(errors[2].message, /title/);
  assert.match(errors[3].message, /ok.*line 5/);
  assert.match(errors[4].message, /verify/);
});

test('a file without items gives nothing, and says nothing', () => {
  assert.deepEqual(parseBacklog('', { repo: 'app' }), { tasks: [], errors: [] });
  assert.deepEqual(parse('# Title', '- a plain list item', '  with text', '1. [ ] numbered'), { tasks: [], errors: [] });
});
