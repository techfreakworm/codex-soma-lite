import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRepo, world } from '../helpers.mjs';
import { putAside, putBack, recordSetup } from '../../lib/aside.mjs';
import { prepare } from '../../lib/worktree.mjs';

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
  return { repo, tree, at, put, there, all, files: files_, sandbox, aside: async () => putAside(tree, { ...files_, commit: await head(), sandbox }), back: () => putBack(tree, { ...files_, sandbox }) };
}
const CLEAN = ['.env', '.gitignore', 'README.md', 'node_modules', 'node_modules/dep', 'node_modules/dep/index.js', 'node_modules/dep/lib', 'node_modules/dep/lib/deep.js', 'node_modules/link.js', 'src', 'src/main.js'];

test('what is committed and what setup made is there for a check, and nothing else', async () => {
  const s = await scene({ files: { 'README.md': '# x\n' } });
  assert.deepEqual(await s.aside(), [], 'nothing has happened yet');
  assert.ok(!fs.existsSync(s.files.aside));
  s.put('build/result');                       // built, and ignored by git
  s.put('build/deep/er/result');
  s.put('node_modules/dep/patched.js');        // new, in a folder that setup made
  s.put('node_modules/dep/index.js', 'changed by hand\n');
  s.put('forgotten.txt');                      // git would show this one
  s.put('src/main.log');
  s.put('-n with\na strange näme.log');
  fs.mkdirSync(s.at('logs'));                  // empty, so git doesn't even know it
  fs.symlinkSync('/etc/hosts', s.at('hosts.log'));
  const before = s.all();
  const missing = await s.aside();
  assert.deepEqual(missing.sort(), ['-n with\na strange näme.log', 'build', 'forgotten.txt', 'hosts.log', 'logs', 'node_modules/dep/index.js', 'node_modules/dep/patched.js', 'src/main.log'].sort());
  assert.deepEqual(s.there(), CLEAN.filter((name) => name !== 'node_modules/dep/index.js'));
  s.put('build/report.xml', 'by the check\n'); // the check may make the same folder
  s.put('coverage/index.html');
  await s.back();
  assert.deepEqual(s.all().filter(([name]) => !name.startsWith('coverage')), before, 'content, times and links');
  assert.ok(!fs.existsSync(s.files.aside));
  assert.match(fs.readFileSync(profiles, 'utf8'), new RegExp(`"${s.files.aside}"="write"`), 'moved in the sandbox: a lead may have put a link in the way');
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

test('a folder of setup that was built again is moved in seconds, however many files it has', async () => {
  const s = await scene();
  for (let d = 0; d < 20; d += 1) for (let i = 0; i < 300; i += 1) s.put(`node_modules/p${d}/${i} x.js`, 'old');
  await recordSetup(s.tree, s.files.record);
  for (let d = 0; d < 20; d += 1) for (let i = 0; i < 300; i += 1) s.put(`node_modules/p${d}/${i} x.js`, 'built again');
  const start = Date.now();
  assert.equal((await s.aside()).length, 6000);
  assert.ok(!fs.existsSync(s.at('node_modules/p7/8 x.js')) && fs.existsSync(s.at('node_modules/dep/index.js')));
  s.put('node_modules/p7/8 x.js', 'by the check');
  await s.back();
  assert.equal(fs.readFileSync(s.at('node_modules/p7/8 x.js'), 'utf8'), 'built again');
  assert.equal(fs.readdirSync(s.at('node_modules/p19')).length, 300);
  assert.ok(Date.now() - start < 10_000, `${Date.now() - start} ms`);
});
