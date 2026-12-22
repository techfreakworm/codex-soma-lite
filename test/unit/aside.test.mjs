import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CLI, createRepo, world } from '../helpers.mjs';
import { changedSince, giveBack, ignoredFiles, isAside, putAside, putBack, recordSetup } from '../../lib/aside.mjs';
import { run } from '../../lib/codex.mjs';
import { realDeps, withLock } from '../../lib/fsutil.mjs';
import { paths } from '../../lib/paths.mjs';
import { dirtyFiles, prepare, recordTree } from '../../lib/worktree.mjs';

// A stand-in for `codex sandbox … -- command`, which runs the command without a sandbox and notes what it may write.
const profiles = path.join(world.dir, 'profiles');
fs.writeFileSync(path.join(world.bin, 'codex'), `#!${process.execPath}
const args = process.argv.slice(2); const at = args.indexOf('--'); require('node:fs').appendFileSync(${JSON.stringify(profiles)}, args.slice(0, at).join(' ') + '\\n');
process.exit(require('node:child_process').spawnSync(args[at + 1], args.slice(at + 2), { stdio: 'inherit' }).status ?? 1);
`, { mode: 0o755 });

let made = 0;
/** A worktree after its setup command, which has made node_modules and .env. */
async function scene({ files = {} } = {}) {
  made += 1;
  const repo = createRepo(world, { name: `aside-repo${made}`, files: { '.gitignore': 'node_modules/\nbuild/\n.env\n*.log\nlogs/\n', 'src/main.js': 'main\n', ...files } });
  const id = `aside-${made}`;
  const tree = await prepare({ repo: repo.dir, repoKey: `aside${made}`, id, base: 'main', home: world.home });
  const at = (name) => path.join(tree.dir, name);
  const put = (name, text = `${name}\n`) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), text); };
  for (const name of ['node_modules/dep/index.js', 'node_modules/dep/lib/deep.js', '.env']) put(name);
  fs.symlinkSync('dep/index.js', at('node_modules/link.js'));
  const files_ = { record: path.join(world.dir, `${id}-setup.json`), aside: path.join(world.dir, `${id}-aside`) };
  await recordSetup(tree, files_.record);
  const sandbox = { tmp: path.join(world.dir, 'aside-tmp'), env: world.env, limits: { closed: false, denied: [], git: [], readable: [], hosts: null } };
  const there = () => fs.readdirSync(tree.dir, { recursive: true, withFileTypes: true }).map((e) => path.relative(tree.dir, path.join(e.parentPath, e.name))).filter((name) => name !== '.git').sort();
  const all = () => there().map((name) => { const s = fs.lstatSync(at(name)); return [name, s.isDirectory() ? 'dir' : `${s.mode} ${s.mtimeMs} ${s.isSymbolicLink() ? fs.readlinkSync(at(name)) : fs.readFileSync(at(name), 'utf8')}`]; });
  const head = async () => repo.git('-C', tree.dir, 'rev-parse', 'HEAD');
  return { id, repo, tree, at, put, there, all, files: files_, sandbox, head, aside: async () => putAside(tree, { ...files_, commit: await head(), sandbox }), back: () => putBack(tree, { ...files_, sandbox }) };
}
const CLEAN = ['.env', '.gitignore', 'README.md', 'node_modules', 'node_modules/dep', 'node_modules/dep/index.js', 'node_modules/dep/lib', 'node_modules/dep/lib/deep.js', 'node_modules/link.js', 'src', 'src/main.js'];

test('what is committed and what setup made is there for a check, and nothing else', async () => {
  const s = await scene({ files: { 'README.md': '# x\n' } });
  assert.deepEqual(await s.aside(), [], 'nothing has happened yet');
  assert.ok(!fs.existsSync(s.files.aside));
  s.put('build/result');                       // built, and ignored by git
  s.put('build/deep/er/result');
  s.put('node_modules/dep/patched.js');        // new, in a folder that setup made
  s.put('node_modules/dep/index.js', 'changed since\n'); // as a test database is, each time the tests run
  s.put('forgotten.txt');                      // git would show this one
  s.put('src/main.log');
  s.put('-n with\na strange näme.log');
  fs.mkdirSync(s.at('logs'));                  // empty, so git doesn't even know it
  fs.symlinkSync('/etc/hosts', s.at('hosts.log'));
  const before = s.all();
  const missing = await s.aside();
  assert.deepEqual(missing.sort(), ['-n with\na strange näme.log', 'build', 'forgotten.txt', 'hosts.log', 'logs', 'node_modules/dep/patched.js', 'src/main.log'].sort());
  assert.deepEqual(s.there(), CLEAN, 'what setup has made stays, whatever is in it by now');
  s.put('build/report.xml', 'by the check\n'); // the check may make the same folder
  s.put('coverage/index.html');
  await s.back();
  assert.deepEqual(s.all().filter(([name]) => !name.startsWith('coverage')), before, 'content, times and links');
  assert.ok(!fs.existsSync(s.files.aside));
  assert.match(fs.readFileSync(profiles, 'utf8'), new RegExp(`"${s.files.aside}"="write"`), 'moved in the sandbox: a lead may have put a link in the way');
});

test('whoever reads a verdict can see how many files of setup were not as it had made them', async () => {
  const s = await scene();
  assert.equal(changedSince(s.tree, s.files.record), 0);
  s.put('node_modules/dep/index.js', 'patched, and longer than before\n');
  fs.utimesSync(s.at('.env'), new Date(1000), new Date(1000));
  fs.rmSync(s.at('node_modules/link.js'));
  s.put('node_modules/dep/new.js'); // not one of them
  assert.equal(changedSince(s.tree, s.files.record), 3);
  fs.rmSync(s.at('node_modules'), { recursive: true });
  assert.equal(changedSince(s.tree, s.files.record), 4);
  assert.equal(changedSince(s.tree, path.join(world.dir, 'no-setup')), 0);
});

test('a file that the lead has committed counts, also when git ignores it', async () => {
  const s = await scene();
  s.put('build/result');
  s.repo.git('-C', s.tree.dir, 'add', '-f', 'build/result');
  s.repo.git('-C', s.tree.dir, 'commit', '-qm', 'feat: result');
  s.put('build/other');
  assert.deepEqual(await s.aside(), ['build/other']);
  assert.ok(fs.existsSync(s.at('build/result')));
  await s.back();
  assert.ok(fs.existsSync(s.at('build/other')));
});

test('what git ignores can be named, without what setup made and what git shows anyway', async () => {
  const s = await scene();
  const ignored = async () => (await ignoredFiles(s.tree, { ...s.files, commit: 'refs/heads/' + s.tree.branch, dirty: await dirtyFiles(s.tree, s.sandbox) })).sort();
  assert.deepEqual(await ignored(), []);
  s.put('build/deep/er/result');               // a folder is one line, however much is in it
  s.put('build/other');
  s.put('node_modules/dep/patched.js');
  s.put('node_modules/dep/index.js', 'changed since\n');
  s.put('notes/todo.txt');                     // git shows this one, and not its neighbour
  s.put('notes/run.log');
  s.put('na\u0308me.txt');                     // git may write this name in another form
  s.put('nested/file');                        // git shows a repository in the worktree as one name
  s.repo.git('init', '--quiet', s.at('nested'));
  fs.mkdirSync(s.at('logs/empty'), { recursive: true });
  fs.symlinkSync('/etc', s.at('etc.log'));     // a link is a file, wherever it leads
  assert.deepEqual(await ignored(), ['build/', 'etc.log', 'node_modules/dep/patched.js', 'notes/run.log']);
});

test('whoever comes after a crash can put everything back, wherever it happened', async () => {
  const s = await scene();
  for (const name of ['build/a', 'one.log', 'two.log']) s.put(name);
  const before = s.all();
  await s.back(); // nothing to do
  await s.aside();
  s.put('build/by-the-check');
  fs.renameSync(path.join(s.files.aside, 'files/one.log'), s.at('one.log')); // half of it was back already
  await s.back();
  assert.deepEqual(s.all(), before);
  await s.back();
  assert.deepEqual(s.all(), before, 'and doing it twice does no harm');
});

test('a file that is aside and on no list is not thrown away', async () => {
  const s = await scene();
  s.put('one.log');
  await s.aside();
  const lost = path.join(s.files.aside, 'files/whose.log');
  fs.writeFileSync(lost, 'nobody knows where this belongs\n');
  await assert.rejects(s.back(), { code: 'E_ASIDE', message: new RegExp(`whose\\.log has no place any more.*is in ${s.files.aside}/files`) });
  assert.ok(fs.existsSync(lost) && fs.existsSync(s.at('one.log')));
});

test('whoever comes next gives back what a check that was killed had moved, but only one at a time', async () => {
  const s = await scene();
  recordTree(world.home, s.id, s.tree);
  const files = paths(world.home).lead(s.id);
  for (let i = 0; i < 300; i += 1) s.put(`src/${i}.log`, `result ${i}\n`);
  const before = s.all();
  const aside = async () => putAside(s.tree, { record: s.files.record, aside: files.aside, commit: await s.head(), sandbox: s.sandbox });
  const give = (deps) => giveBack({ home: world.home, id: s.id, env: world.env }, deps);
  await give(); // nothing to do

  await aside();
  let clock = Date.now();
  const deps = { ...realDeps, now: () => clock, sleepSync: (ms) => { clock += ms; } }; // so that nobody waits here
  await withLock(files.gateLock, async () => {
    await assert.rejects(give(deps), { code: 'E_ASIDE', message: new RegExp(`${s.id}.*They are in ${files.aside}/files: `) }, 'a check is at work, and would take them for its own');
  });
  assert.ok(isAside(files));

  // Three at once, as after a night in which the Mac slept. One would delete what the other has just put back.
  const settings = paths(world.home).config;
  fs.writeFileSync(settings, '{ oops'); // no reason to keep somebody's files
  const all = await Promise.all([1, 2, 3].map(() => run(process.execPath, [CLI, 'gate', s.id, '--put-back'], { env: { ...world.env, CODEX_SOMA_HOME: world.home } })));
  fs.rmSync(settings);
  assert.deepEqual(all.map(({ code }) => code), [0, 0, 0], all.map(({ stderr }) => stderr).join(''));
  assert.deepEqual(s.all(), before);
  assert.ok(!isAside(files) && !fs.existsSync(files.aside));
});

test('names that macOS writes in another way than git are still the same files', async () => {
  const s = await scene({ files: { 'Müll/Größe.txt': 'x\n', 'Case.txt': 'x\n' } });
  const decomposed = 'Müll/Größe.txt'.normalize('NFD');
  fs.renameSync(s.at('Müll'), s.at('m'));
  fs.renameSync(s.at('m'), s.at(path.dirname(decomposed)));
  fs.renameSync(s.at(path.join(path.dirname(decomposed), 'Größe.txt')), s.at(decomposed));
  fs.renameSync(s.at('Case.txt'), s.at('case.txt'));
  assert.deepEqual(await s.aside(), []);
});

test('a submodule that setup has filled stays, and what the lead adds to it does not', async () => {
  const s = await scene();
  s.repo.git('-C', s.tree.dir, 'update-index', '--add', '--cacheinfo', `160000,${s.repo.head},sub`);
  s.repo.git('-C', s.tree.dir, 'commit', '-qm', 'feat: submodule');
  s.put('sub/from-setup.c');
  await recordSetup(s.tree, s.files.record);
  s.put('sub/by-hand.c');
  assert.deepEqual(await s.aside(), ['sub/by-hand.c']);
  await s.back();
});

test('thousands of new files in folders of setup are moved in seconds', async () => {
  const s = await scene();
  for (let d = 0; d < 20; d += 1) s.put(`node_modules/p${d}/index.js`);
  await recordSetup(s.tree, s.files.record);
  for (let d = 0; d < 20; d += 1) for (let i = 0; i < 300; i += 1) s.put(`node_modules/p${d}/${i} x.js`, 'built');
  const start = Date.now();
  assert.equal((await s.aside()).length, 6000);
  assert.deepEqual(fs.readdirSync(s.at('node_modules/p7')), ['index.js']);
  s.put('node_modules/p7/8 x.js', 'by the check');
  await s.back();
  assert.equal(fs.readFileSync(s.at('node_modules/p7/8 x.js'), 'utf8'), 'built');
  assert.equal(fs.readdirSync(s.at('node_modules/p19')).length, 301);
  assert.ok(Date.now() - start < 10_000, `${Date.now() - start} ms`);
});
