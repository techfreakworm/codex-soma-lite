// A markdown backlog as a list of tasks. The file is only read; nobody ever writes to it.
import { isValidId } from './paths.mjs';

const ITEM = /^[-*+] \[([ xX])\](?:\s+(.*))?$/;
const FENCE = /^\s*(```|~~~)/;
const VERIFY = /^verify:\s*(.*)$/;

/** Split an item's lines into its brief and its verify lines. A "verify:" inside a code block is part of the code. */
function readBody(lines) {
  const indent = Math.min(...lines.filter(({ text }) => text.trim() !== '').map(({ text }) => text.search(/\S/)));
  const brief = [];
  const verify = [];
  let inCode = false;
  for (const { text, line } of lines) {
    const own = text.slice(indent).trimEnd();
    if (FENCE.test(own)) inCode = !inCode;
    const found = !inCode && own.match(VERIFY);
    if (found) verify.push({ command: found[1].trim(), line });
    else brief.push(own);
  }
  return { brief: brief.join('\n').trim(), verify };
}

/**
 * Every open `- [ ] id: title` item as a task for `enqueue`. The indented lines below an item are its brief, and one of
 * them may be `verify: <command>`. Items that cannot become a task are listed in `errors` with their line.
 */
export function parseBacklog(markdown, { repo }) {
  const items = [];
  let item = null;
  for (const [i, text] of markdown.split(/\r?\n/).entries()) {
    const start = text.match(ITEM);
    if (start) {
      item = { done: start[1] !== ' ', head: (start[2] ?? '').trim(), line: i + 1, body: [] };
      items.push(item);
    } else if (/^\s/.test(text) || text === '') {
      item?.body.push({ text, line: i + 1 });
    } else {
      item = null; // a heading or a paragraph ends the item
    }
  }

  const tasks = [];
  const errors = [];
  for (const { done, head, line, body } of items) {
    if (done) continue;
    const no = (message, at = line) => errors.push({ line: at, message });
    const [, id, title] = head.match(/^([^\s:]+):\s*(.*)$/) ?? [];
    const { brief, verify } = readBody(body);
    const twin = tasks.find((task) => task.id === id);
    if (id === undefined) no('expected "- [ ] id: title"');
    else if (!isValidId(id)) no(`"${id}" cannot be an id: use lower-case letters, digits and "-", starting with a letter`);
    else if (title === '') no(`"${id}" has no title`);
    else if (twin) no(`"${id}" is already used on line ${twin.source.line}`);
    else if (verify.length > 1) no(`"${id}" has a second verify line; join the commands with "&&"`, verify[1].line);
    else tasks.push({ id, title, repo, brief: brief === '' ? title : `${title}\n\n${brief}`, verify_hint: verify[0]?.command || null, source: { kind: 'markdown', line } });
  }
  return { tasks, errors };
}
