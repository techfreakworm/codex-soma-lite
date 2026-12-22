// This repository is public. Nothing in it may name a person's folders or give away an address, and nothing may be so
// large that it is probably a recording or a download that nobody meant to add.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../helpers.mjs';

const MAX_BYTES = 1_000_000;

// Everything that is tracked, and everything that the next `git add .` would add.
const listing = spawnSync('git', ['-C', PACKAGE_ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' });
const files = listing.status === 0 ? listing.stdout.split('\0').filter((name) => name && existsSync(join(PACKAGE_ROOT, name))) : [];
const inGit = { skip: files.length === 0 && 'this is not a git checkout' };

/** Home folders other than the one all examples use, /Users/me. */
const FOLDER = /(?<![\w.}-])\/(?:Users|home)\/(?!me\b)[\w.-]+|\b[A-Z]:\\+Users\\+(?!me\b)[\w.-]+/g;
const ADDRESS = /[\w.+-]+@(?:[\w-]+\.)+[A-Za-z]{2,}\b/g;
/** Domains that can never belong to anybody (RFC 2606), and addresses that nobody reads. */
const HARMLESS = /@(?:.+\.)?(?:example\.(?:com|net|org)|[\w-]+\.(?:example|invalid|test|localhost))$|^(?:no-?reply|git)@|@users\.noreply\.github\.com$/i;

const privateIn = (text) => [...(text.match(FOLDER) ?? []), ...(text.match(ADDRESS) ?? []).filter((address) => !HARMLESS.test(address))];

test('the check finds what it is meant to find, and nothing else', () => {
  // Put together here, because this file is checked as well.
  const at = (name, domain) => `${name}@${domain}`;
  const folder = (...names) => ['', ...names].join('/');
  for (const bad of [folder('Users', 'somebody', 'app'), folder('home', 'somebody'), ['C:', 'Users', 'somebody'].join('\\'), at('somebody', 'mail.net'), at('first.last+x', 'sub.firm.co')]) {
    assert.equal(privateIn(`see "${bad}".`).length, 1, bad);
  }
  for (const fine of [folder('Users', 'me', 'app'), folder('home', 'me'), 'codex/home/x', at('a', 'example.com'), at('a', 'x.example.org'), at('a', 'example.invalid'), at('noreply', 'firm.com'), at('1+me', 'users.noreply.github.com'), at('git', 'github.com'), 'react@18.3.1', '@types/node']) {
    assert.deepEqual(privateIn(`see "${fine}".`), [], fine);
  }
});

test('no file names a person\'s folder or an address', inGit, () => {
  const found = files.flatMap((name) => {
    const bytes = readFileSync(join(PACKAGE_ROOT, name));
    if (bytes.includes(0)) return []; // not a text
    return bytes.toString('utf8').split('\n').flatMap((line, i) => privateIn(line).map((what) => `${name}:${i + 1}: ${what}`));
  });
  assert.ok(files.length > 50);
  assert.deepEqual(found, [], 'use /Users/me and somebody@example.com in examples');
});

test('no file is larger than a megabyte', inGit, () => {
  assert.deepEqual(files.filter((name) => statSync(join(PACKAGE_ROOT, name)).size > MAX_BYTES), []);
});
