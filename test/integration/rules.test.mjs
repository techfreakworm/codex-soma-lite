// The standing rules of docs/plan.md §7, checked on the source itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from '../helpers.mjs';

const sources = fs.globSync('{bin,lib}/**/*.mjs', { cwd: PACKAGE_ROOT }).map((name) => [name, fs.readFileSync(path.join(PACKAGE_ROOT, name), 'utf8')]);
/** Code without comments, so that a comment may explain a rule. */
const code = sources.map(([name, text]) => [name, text.replaceAll(/\/\*[\s\S]*?\*\/|(?<=^|\s)\/\/.*$/gm, '')]);
const offenders = (pattern) => code.flatMap(([name, text]) => text.split('\n').filter((line) => pattern.test(line)).map((line) => `${name}: ${line.trim()}`));

test('no code can switch off the sandbox, approvals or hook trust', () => {
  assert.ok(sources.length > 10);
  assert.deepEqual(offenders(/dangerously|danger-full-access|--trust\b|trust_level|approve-for-me|network_access/), []);
});

test('no code pushes, merges, fetches or opens a pull request', () => {
  // As an argument of a command, and as part of a shell line.
  assert.deepEqual(offenders(/['"`](push|merge|rebase|fetch)['"`]|\bgit\b.*['"`]pull['"`]/), []);
  assert.deepEqual(offenders(/['"`]gh['"`]|\bgit (push|merge|rebase|fetch|pull)\b/), []);
});

test('nothing has to be installed', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  for (const kind of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(manifest[kind], undefined);
  const statement = /^import\s+(?:[\w$*\s{},]+?\s+from\s+)?['"]([^'"]+)['"]|^export\s*(?:\*|\{[^}]*\})\s*from\s*['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]/gm;
  const imports = code.flatMap(([name, text]) => [...text.matchAll(statement)].map((found) => [name, found.slice(1).find(Boolean)]));
  assert.ok(imports.length > 50);
  assert.deepEqual(imports.filter(([, target]) => !target.startsWith('node:') && !target.startsWith('.')), []);
});

test('nothing in the repository names a person\'s folders', () => {
  assert.deepEqual(offenders(/\/Users\/|\/home\/\w|\.soma\b(?!-)/), []);
  const files = fs.globSync('{*.md,docs/**/*.md,prompts/*,test/**/*.mjs}', { cwd: PACKAGE_ROOT }).filter((name) => name !== 'test/integration/rules.test.mjs');
  const named = files.flatMap((name) => fs.readFileSync(path.join(PACKAGE_ROOT, name), 'utf8').split('\n').flatMap((line, i) => {
    const found = line.match(/(\/Users|\/home|C:\\Users)[/\\](?!me\b|op\b|x\b|…|\.\.\.|<)[\w.-]+/);
    return found ? [`${name}:${i + 1}: ${found[0]}`] : [];
  }));
  assert.deepEqual(named, [], 'use /Users/me in examples');
});
