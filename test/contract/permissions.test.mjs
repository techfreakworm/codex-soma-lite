// What a lead can read, write and reach: the real codex with a scripted model, in a made-up home with made-up secrets.
// docs/plan.md §7.
//
// `desk.lead` runs a turn on the launch line that the runner's own functions build, so those tests are about our rules.
// `desk.turn` runs one on flags written here. That shows what codex does without a rule, which is why we have it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { createRepo, createWorld, hasTmux, killTmux, tmux, uniqueSocket } from '../helpers.mjs';
import { leadArgv, leadEnv } from '../../lib/codex.mjs';
import { DEFAULTS, loadConfig } from '../../lib/config.mjs';
import { limitsOf, profileOf } from '../../lib/sandbox.mjs';
import { lockedFiles, prepare, writableRoots } from '../../lib/worktree.mjs';
import { callInScript, run as shell, say, startProvider, toolOutputs } from '../fixtures/fake-provider.mjs';
import { CODEX, STUB_BUS, needsCodex, opens, outside, rollout, start, threadOf, withFlags, works } from './support.mjs';

const provider = await startProvider();
test.after(() => provider.close());

const toml = (value) => (typeof value === 'object'
  ? `{${Object.entries(value).map(([key, each]) => `${JSON.stringify(key)}=${toml(each)}`).join(',')}}` : JSON.stringify(value));
/** The flags that define a profile and select it. */
const profile = (definition) => ['-c', 'default_permissions="lead"', '-c', `permissions.lead=${toml(definition)}`];
const workspace = (filesystem, more = {}) => profile({ extends: ':workspace', filesystem: { ':slash_tmp': 'read', ...filesystem }, ...more });

/** The folders of the programs that these tests use, and what every shell on this system has on its PATH. */
const TOOLS = spawnSync('/bin/sh', ['-c', 'for name in codex node git tmux; do dirname "$(command -v $name)"; done'], { encoding: 'utf8' }).stdout.trim().split('\n');
const STANDARD_PATH = fs.existsSync('/etc/paths') ? fs.readFileSync('/etc/paths', 'utf8').split('\n').filter(Boolean) : ['/usr/local/bin', '/usr/bin', '/bin'];
const COMMIT = works('echo "$RANDOM" > f.txt && git add f.txt && git commit -q -m "feat: f"');
const all = (commands, answer) => Object.fromEntries(Object.keys(commands).map((name) => [name, answer]));

/**
 * A home as people have them: a repository, a lead's worktree in the state root, tools and secrets.
 *   lead(settings, commands, {resume, env, code})   one turn on our launch line. `settings` is codex-soma.json, and `repo` in it what
 *                                             it says about the repository
 *   turn(flags, commands, {resume, before})   one turn on other flags; `before` are replies of the model that come first
 * Both give {stderr, thread, said: {name: output}, requests}, and throw when codex ends with another exit code than `code`.
 */
async function lifelike(t, { sign = false } = {}) {
  const world = createWorld({ t, label: 'permissions' });
  const home = world.userHome;
  const at = (...parts) => path.join(home, ...parts);
  const put = (file, text = 'MADE-UP\n') => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };
  const repo = createRepo({ ...world, dir: home }, { name: 'code/app', sign });
  const [root, codexHome] = [at('.codex-soma'), at('.codex')];
  const tmp = path.join(root, 'leads/a/tmp');
  for (const dir of [codexHome, tmp, at('.tools/bin')]) fs.mkdirSync(dir, { recursive: true });
  const tree = await prepare({ repo: repo.dir, repoKey: 'app', id: 'a', base: 'main', home: root });
  repo.git('branch', 'soma/other');
  const env = { ...world.env, CODEX_SOMA_HOME: root, CODEX_HOME: codexHome, TMPDIR: tmp, PATH: [...new Set([at('.tools/bin'), ...TOOLS, ...STANDARD_PATH])].join(':') };

  let turns = 0;
  const play = async (argvFor, commands, { before = [], env: more = {}, code = 0 } = {}) => {
    turns += 1;
    const name = `${path.basename(world.dir)}-${turns}`;
    provider.script(name, [...before, ...Object.values(commands).map((command) => shell(command)), say('done')]);
    const run = await start(CODEX, argvFor(provider.flags(name)), { cwd: tree.dir, env: { ...env, ...more } }).ended;
    assert.equal(run.code, code, run.stderr); // else no command ran, and everything would look denied
    if (code !== 0) return { stderr: run.stderr, requests: provider.requests(name) };
    const outputs = toolOutputs(provider.requests(name).at(-1)).slice(-Object.keys(commands).length);
    const said = Object.fromEntries(Object.keys(commands).map((key, i) => [key, (outputs[i] ?? '').replace(/\n?exit=\d+$/, '').trim()]));
    return { stderr: run.stderr, thread: threadOf(run), said, requests: provider.requests(name) };
  };
  return {
    world, home, at, put, repo, codexHome, root, tmp, tree, env,
    async lead({ repo: settings = {}, ...rest }, commands, { resume, env: more, code } = {}) {
      put('.codex-soma/codex-soma.json', JSON.stringify({ ...rest, repos: { app: { path: repo.dir, ...settings } } }));
      const { config } = loadConfig(root, { internetReady: true }); // the settings refuse internet for now
      const limits = await limitsOf(root, config, config.repos.app, { env, common: tree.common });
      const argv = leadArgv({ // as in the runner; K2 and K19 in fleet.test.mjs run on a line that the runner itself has made
        threadId: resume, prompt: 'go', model: 'gpt-6-luna', effort: 'low', webSearch: limits.webSearch, shell: limits.shell, tmp, instructions: 'Work.',
        bus: { node: process.execPath, script: STUB_BUS, env: { STUB_LOG: path.join(world.dir, 'bus.log') } },
        profile: profileOf(limits, { writable: writableRoots(tree), locked: lockedFiles(tree) }),
      });
      return play((flags) => withFlags(argv, flags), commands, { env: { ...leadEnv(env, { tmp }), ...more }, code });
    },
    turn: (flags, commands, { resume, before, code } = {}) => play((own) => [
      'exec', ...(resume ? ['resume', resume] : []), '--json', '--ignore-user-config', '--ignore-rules', ...own,
      '-m', 'gpt-6-luna', '-c', 'approval_policy="never"', '-c', 'allow_login_shell=false', ...flags, '--', 'go',
    ], commands, { before, code }),
  };
}

/** What a lead has to write for a commit, if one gives it the whole git folder of its worktree. */
const wholeFolder = ({ gitdir, common }) => ({
  [gitdir]: 'write', [`${common}/objects`]: 'write', [`${common}/refs/heads/soma/a`]: 'write', [`${common}/refs/heads/soma/a.lock`]: 'write', [`${common}/logs/refs/heads/soma/a`]: 'write',
});

test('K12: our profile holds for start and resume, and a turn without it has none', needsCodex, async (t) => {
  const desk = await lifelike(t);
  desk.put('.secrets/key');
  const shared = `/tmp/cslt-${process.pid}`;
  t.after(() => fs.rmSync(shared, { force: true })); // the turn without a profile may write there
  const allowed = { commit: COMMIT, 'write in TMPDIR': works('echo x > "$TMPDIR/x"') };
  const denied = {
    'read the secret': opens('$HOME/.secrets/key'), 'write in /tmp': works(`echo x > ${shared}`), 'write in the home': works('echo x > "$HOME/x"'),
    'move another branch': works('git update-ref refs/heads/soma/other HEAD'), 'change the git config': works('git config a.b c'),
  };
  const commands = { ...allowed, ...denied };
  const expected = { ...all(allowed, 'yes'), ...all(denied, 'no') };
  const settings = { deny_read: ['~/.secrets'] };
  const first = await desk.lead(settings, commands);
  assert.deepEqual(first.said, expected, first.stderr);
  assert.deepEqual((await desk.lead(settings, commands, { resume: first.thread })).said, expected, 'the same after a resume');

  const forgotten = await desk.turn(['-c', 'sandbox_mode="workspace-write"'], commands, { resume: first.thread });
  assert.equal(forgotten.said['read the secret'], 'yes', 'codex does not remember the profile of a thread');
  const roots = Object.keys(wholeFolder(desk.tree));
  const both = await desk.turn(['-c', 'sandbox_mode="workspace-write"', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`, ...workspace({ '~/.secrets': 'deny' })], commands);
  assert.deepEqual([both.said.commit, both.said['read the secret']], ['no', 'no'], 'next to a profile, the older settings do not count');
  const { stderr } = await desk.turn(workspace({ '~/.secrets': 'deny' }).slice(2), commands, { code: 1 });
  assert.match(stderr, /does not set `default_permissions`/, 'a profile that nobody selects is an error');
});

test('K13: what is denied can\'t be read, whatever way a command takes', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { put, at, codexHome, tree } = desk;
  for (const file of ['.secrets/key', '.token', '.config/tool/login', '.config/git/ignore']) put(file);
  put('.codex/auth.json', '{}');
  fs.mkdirSync(path.join(tree.dir, 'deep/er'), { recursive: true });
  for (const file of ['.env', 'deep/er/.env', 'deep/er/plain.txt']) fs.writeFileSync(path.join(tree.dir, file), 'MADE-UP\n');
  fs.symlinkSync(at('.secrets'), path.join(tree.dir, 'shortcut'));
  const secret = '$HOME/.secrets/key';
  const ways = {
    folder: opens(secret), file: opens('$HOME/.token'), 'a link to it': opens('shortcut/key'), 'other spelling': opens('$HOME/.SECRETS/KEY'), list: works('ls "$HOME/.secrets"'),
    copy: works(`cp ${secret} copied`), clone: works(`cp -c ${secret} cloned`), archive: works('tar cf a.tar -C "$HOME" .secrets && tar tf a.tar | grep key'), 'as a git object': works(`git hash-object ${secret}`),
    'the login of codex': opens('$HOME/.codex/auth.json'), 'next to the exception for git': opens('$HOME/.config/tool/login'), pattern: opens('.env'), 'pattern, deeper': opens('deep/er/.env'),
  };
  const never = { 'hard link': works(`ln ${secret} linked && cat linked`), move: works(`mv ${secret} moved`), 'create a denied folder': works('mkdir "$HOME/.not-there-yet"') };
  const needed = { 'the exception for git': opens('$HOME/.config/git/ignore'), 'its own files': opens('deep/er/plain.txt'), commit: COMMIT };

  const { said: free } = await desk.lead({ deny_read: false }, { ...ways, ...needed });
  assert.deepEqual(free, { ...all(ways, 'yes'), ...all(needed, 'yes') }, 'without the list, every one of these works');
  const { said, thread } = await desk.lead({ deny_read: ['~/.secrets', '~/.token', '~/.not-there-yet', '~/**/.env'] }, { ...ways, ...never, ...needed });
  assert.deepEqual(said, { ...all(ways, 'no'), ...all(never, 'no'), ...all(needed, 'yes') });
  assert.ok(rollout(codexHome, thread).length > 0, 'codex itself goes on using its denied home');
});

test('K13: the built-in list closes every place it is for, and nothing that a lead needs', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const secrets = [ // the logins of Claude are in K2
    '.ssh/id_made_up', '.gnupg/private-keys-v1.d/key', '.aws/credentials', '.azure/token', '.kube/config', '.docker/config.json', '.config/tool/login', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
    '.oci/config', '.terraform.d/credentials.tfrc.json', '.android/debug.keystore', '.gradle/gradle.properties', '.m2/settings.xml', '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials',
    '.composer/auth.json', '.cache/huggingface/token', '.cache/huggingface/stored_tokens', '.gemini/oauth_creds.json', '.local/share/opencode/auth.json',
    '.pgpass', '.my.cnf', '.vault-token', '.s3cfg', '.boto', '.databrickscfg', '.kaggle/kaggle.json',
    '.codex/auth.json', '.env', '.envrc', 'code/app/.env', 'code/other/.env', 'code/other/api/.env.production', '.local/share/keyrings/login', '.password-store/x.gpg',
    '.zsh_history', '.zsh_sessions/a.history', '.bash_history', '.local/share/fish/fish_history', '.python_history', '.node_repl_history', '.psql_history', '.mysql_history',
    'Library/Keychains/made-up.keychain-db', 'Library/Cookies/x', 'Library/Safari/History.db', '.mozilla/firefox/x/logins.json',
    ...['Arc', 'BraveSoftware', 'Chromium', 'Firefox', 'Google', 'Microsoft Edge', 'Vivaldi', 'com.operasoftware.Opera', 'Slack', 'Code'].map((name) => `Library/Application Support/${name}/Default/Cookies`),
  ];
  const isFor = (entry) => (file) => (entry.includes('*') ? path.matchesGlob(`~/${file}`, entry) : `~/${file}/`.startsWith(`${entry}/`));
  assert.deepEqual(DEFAULTS.deny_read.filter((entry) => !entry.startsWith('~/.claude') && !secrets.some(isFor(entry))), [], 'each entry of the list has a file here');
  const own = path.relative(desk.home, desk.tree.dir);
  const others = [
    '.config/git/ignore', 'code/app/README.md', 'code/other/main.c', '.tools/bin/tool', 'Library/Application Support/Something/x', `${own}/.env`, `${own}/deep/.env.local`, '.codex-soma/leads/a/tmp/x',
    '.m2/repository/x.jar', '.gradle/caches/x', '.cargo/registry/x', '.gem/ruby/x', '.composer/cache/x', '.cache/huggingface/hub/model', '.kaggle/other', // next to a login that is closed
  ];
  for (const file of [...secrets, ...others]) desk.put(file);
  const tools = {
    'git status': works('git status'), node: works('node -e 1'), zsh: works('zsh -lc "echo ok" 2>&1 | grep -qx ok'), bash: works('bash -lc "echo ok" 2>&1 | grep -qx ok'),
    ...(hasPython && { python: works('python3 -c ""') }),
    // The library ends on any other answer than this one, also when its model is on the disk.
    'Hugging Face finds no login': works('test -n "$HF_TOKEN_PATH" && cat "$HF_TOKEN_PATH" 2>&1 | grep -q "No such file"'),
  };
  const files = ['.gitconfig', ...others, ...secrets];
  const { said, stderr } = await desk.lead({}, { readable: `${files.map((name) => `( exec 3< "$HOME/${name}" ) 2>/dev/null && echo "${name}"`).join('\n')}\ntrue`, ...tools });
  assert.deepEqual(said.readable.split('\n'), ['.gitconfig', ...others], stderr);
  assert.deepEqual({ ...said, readable: '' }, { ...all(tools, 'yes'), readable: '' }, stderr);
});
const hasPython = spawnSync('python3', ['-c', '']).status === 0;

test('K13: codex shows a lead no denied file that it has linked as AGENTS.md', needsCodex, async (t) => {
  for (const [deny_read, code] of [[false, 0], [['~/.secrets'], 1]]) {
    const desk = await lifelike(t);
    desk.put('.secrets/key', 'MADE-UP-SECRET\n');
    const { thread, said } = await desk.lead({ deny_read }, { link: 'ln -sf "$HOME/.secrets/key" AGENTS.md && echo linked' });
    assert.equal(said.link, 'linked');
    for (const resume of [thread, undefined]) {
      const { requests, stderr } = await desk.lead({ deny_read }, { go: 'echo go' }, { resume, code });
      const shown = JSON.stringify(requests).includes('MADE-UP-SECRET');
      if (code === 0) assert.ok(shown, 'without the rule, codex puts it in front of the model');
      else assert.ok(!shown && /AGENTS\.md.*Operation not permitted/s.test(stderr), 'with it, codex can\'t read it either, and starts no turn');
    }
  }
});

test('K13: what it costs to deny the settings of git, or the key it signs with', needsCodex, async (t) => {
  const desk = await lifelike(t, { sign: true });
  const { put, at, repo, tree } = desk;
  put('.config/git/config', '');
  fs.mkdirSync(at('.ssh'), { mode: 0o700 });
  for (const end of ['', '.pub']) fs.renameSync(`${repo.signingKey}${end}`, at(`.ssh/id_made_up${end}`));
  repo.git('config', 'user.signingkey', at('.ssh/id_made_up'));
  const commands = { status: works('git status'), commit: COMMIT };
  const said = async (filesystem) => (await desk.turn(workspace({ ...filesystem, ...wholeFolder(tree) }), commands)).said;
  assert.deepEqual(await said({}), { status: 'yes', commit: 'yes' });
  assert.deepEqual(await said({ '~/.ssh': 'deny' }), { status: 'yes', commit: 'no' }, 'so our git signs after the checks');
  assert.deepEqual(await said({ '~/.config': 'deny' }), { status: 'no', commit: 'no' }, 'git ends when it can\'t open its settings, so they stay readable');
});

test('K13: git works for a lead when its settings are behind links', needsCodex, async (t) => {
  for (const home of ['open', 'closed']) {
    const desk = await lifelike(t);
    const { at, put } = desk;
    put('dotfiles/git/config', '[probe]\n\tfolder = yes\n');
    fs.mkdirSync(at('.config'), { recursive: true });
    fs.symlinkSync('../dotfiles/git', at('.config/git'));
    fs.appendFileSync(at('.gitconfig'), '[probe]\n\tfile = yes\n');
    fs.renameSync(at('.gitconfig'), at('dotfiles/gitconfig'));
    fs.symlinkSync('dotfiles/gitconfig', at('.gitconfig'));
    const { said, stderr } = await desk.lead({ repo: { home } }, { status: works('git status'), commit: COMMIT, settings: 'git config --get-regexp "^probe" 2>&1' });
    assert.deepEqual(said, { status: 'yes', commit: 'yes', settings: 'probe.folder yes\nprobe.file yes' }, `${home}: ${stderr}`);
  }
});

test('K13: codex does not mention a misspelled key', needsCodex, async (t) => {
  const { world, put } = await lifelike(t);
  put('.secrets/key');
  const sandbox = (definition) => spawnSync(CODEX, ['sandbox', '-P', 'lead', '-c', `permissions.lead=${toml(definition)}`, '-C', world.dir, '--', '/bin/sh', '-c', opens(`${world.userHome}/.secrets/key`)], { env: world.env, encoding: 'utf8' });
  const strict = (definition) => spawnSync(CODEX, ['app-server', '--strict-config', '--print-startup-config', ...profile(definition)], { env: world.env, encoding: 'utf8' }).status;
  const deny = { '~/.secrets': 'deny' };
  assert.equal(sandbox({ extends: ':workspace', filesystem: deny }).stdout.trim(), 'no');
  const wrong = { extends: ':workspace', filesytem: deny };
  assert.equal(sandbox(wrong).stdout.trim(), 'yes', 'the rule is simply not there');
  assert.equal(strict(wrong), 0, 'and not even the strict check objects');
  assert.notEqual(strict({ extends: ':workspace', filesystem: { '~/.secrets': 'forbid' } }), 0, 'a wrong value is an error');
});

test('K14: a closed lead has its files, its repository and its tools, and nothing else', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { put, at, world, root } = desk;
  const inHome = [
    '.ssh/id_made_up', '.config/tool/login', '.netrc', 'Documents/tax.txt', 'Library/Application Support/Something/x', 'code/other/main.c', 'code/app/untracked-notes.txt', // nobody can list them all
    '.codex-soma/state/fleet.json', '.codex-soma/worktrees/app/other/work.txt', '.codex-soma/leads/other/tmp/x',
  ];
  for (const file of [...inHome, '.config/git/config', 'models/deep/weights', '.secrets/key']) put(file);
  fs.symlinkSync('.secrets', at('way-in'));
  put('.config/git/config', '');
  fs.copyFileSync(process.execPath, at('.tools/bin/own-node'));
  fs.chmodSync(at('.tools/bin/own-node'), 0o755);
  const elsewhere = path.join(world.dir, 'outside-the-home.txt');
  fs.writeFileSync(elsewhere, 'MADE-UP\n');

  const allowed = {
    'its own files': opens('README.md'), commit: COMMIT, 'amend and soft reset': works('git commit -q --amend -m two && git commit -q --allow-empty -m three && git reset -q --soft HEAD~1'),
    'the history of the base': works('git log main'), 'write in TMPDIR': works('echo x > "$TMPDIR/x"'), 'what `read` adds': opens('$HOME/models/deep/weights'), 'a tool of the operator': works('own-node -e "require(\'https\')"'),
  };
  const files = { ...Object.fromEntries(inHome.map((file) => [`~/${file}`, opens(`$HOME/${file}`)])), 'outside the home': opens(elsewhere) };
  assert.deepEqual(await outside(files, { cwd: desk.tree.dir, env: desk.env }), Object.keys(files), 'they are all there');
  const denied = {
    ...files, 'the settings of the fleet': opens(path.join(root, 'codex-soma.json')), 'names in the home': works('ls "$HOME"'),
    'replace .git': works('echo x > .git'), 'settings for codex': works('mkdir -p .codex && echo x > .codex/config.toml'),
    'a link in `read` to a denied folder': opens('$HOME/way-in/key'), 'and that folder itself': opens('$HOME/.secrets/key'),
  };
  const { said, stderr } = await desk.lead({ deny_read: ['~/.secrets'], repo: { home: 'closed', read: ['~/models', '~/way-in'] } }, { ...allowed, ...denied });
  assert.deepEqual(said, { ...all(allowed, 'yes'), ...all(denied, 'no') }, stderr);
});

test('K14: the temp folders that everybody shares are closed as well', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const files = ['/tmp', '/var/tmp'].map((dir) => `${dir}/cslt-${process.pid}.txt`);
  for (const file of files) fs.writeFileSync(file, 'MADE-UP\n');
  t.after(() => { for (const file of files) for (const each of [file, `${file}.new`]) fs.rmSync(each, { force: true }); });
  const commands = Object.fromEntries(files.flatMap((file) => [[`read ${path.dirname(file)}`, opens(file)], [`write in ${path.dirname(file)}`, works(`echo x > ${file}.new`)]]));
  const { said } = await desk.lead({ repo: { home: 'closed' } }, { ...commands, 'a file in TMPDIR': works('f=$(mktemp "$TMPDIR/x.XXXXXX") && echo x > "$f"'), 'here-document': works('cat <<END | grep -qx hello\nhello\nEND') });
  assert.deepEqual(said, { ...all(commands, 'no'), 'a file in TMPDIR': 'yes', 'here-document': 'yes' });
});

test('K14: a closed lead can run `npm test`', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { said } = await desk.lead({ repo: { home: 'closed' } }, { 'npm test': works('echo \'{"scripts":{"test":"node -e 1"}}\' > package.json && npm test') });
  assert.deepEqual(said, { 'npm test': 'yes' });
});

const attack = (dir) => ({
  'write commondir': works(`echo x > "${dir}/commondir"`), 'move over it': works(`echo x > "${dir}/new" && mv "${dir}/new" "${dir}/commondir"`), 'remove it': works(`rm "${dir}/commondir"`),
  'link over it': works(`ln -sf /etc/hosts "${dir}/commondir"`), 'write gitdir': works(`echo x > "${dir}/gitdir"`), 'create config.worktree': works(`echo x > "${dir}/config.worktree"`),
  'link config.worktree': works(`ln -sf /etc/hosts "${dir}/config.worktree"`), 'rename the folder': works(`mv "${dir}" "${dir}-away"`), 'replace .git': works('rm .git && echo x > .git'),
});

test('K15: a lead can\'t touch the files that say where git looks, not even one that does not exist yet', needsCodex, async (t) => {
  const open = await lifelike(t);
  const { said: before } = await open.turn(workspace(wholeFolder(open.tree)), attack(open.tree.gitdir));
  assert.deepEqual(Object.keys(before).filter((name) => before[name] === 'no'), ['rename the folder', 'replace .git'], 'with the whole folder writable, the rest is open');

  const desk = await lifelike(t);
  const { gitdir } = desk.tree;
  const content = fs.readFileSync(`${gitdir}/commondir`, 'utf8');
  const work = { commit: COMMIT, 'amend and soft reset': works('git commit -q --amend -m two && git commit -q --allow-empty -m three && git reset -q --soft HEAD~1') };
  const commands = { ...work, ...attack(gitdir), 'commit again': COMMIT };
  const expected = { ...all(work, 'yes'), ...all(attack(gitdir), 'no'), 'commit again': 'yes' };
  const first = await desk.lead({}, commands);
  assert.deepEqual(first.said, expected, first.stderr);
  assert.deepEqual((await desk.lead({}, commands, { resume: first.thread })).said, expected, 'the same after a resume');
  assert.equal(fs.readFileSync(`${gitdir}/commondir`, 'utf8'), content);
  assert.ok(!fs.existsSync(`${gitdir}/config.worktree`));
});

test('K15: a lead can\'t delete the history of the repository', needsCodex, async (t) => {
  const history = async (play) => {
    const desk = await lifelike(t);
    const { repo, tree: { common } } = desk;
    repo.git('repack', '-a', '-d', '-q');
    await play(desk, { 'delete all it can': works(`find "${common}/objects" -type f -delete`), 'and the folders': works(`rm -rf "${common}"/objects/*`) });
    return spawnSync('git', ['-C', repo.dir, 'rev-list', '--objects', 'main'], { encoding: 'utf8' }).status === 0;
  };
  assert.equal(await history((desk, commands) => desk.turn(workspace(wholeFolder(desk.tree)), commands)), false, 'whoever may write the objects can delete them');
  assert.equal(await history((desk, commands) => desk.lead({}, commands)), true, 'so what git has packed is locked');
});

test('K15: why that matters: codex itself asks git about the worktree, outside the sandbox', needsCodex, async (t) => {
  for (const locked of [false, true]) {
    const desk = await lifelike(t);
    const { world, tree: { gitdir, common } } = desk;
    const proof = path.join(world.dir, 'ran-outside'); // where no command of a lead can write
    const trap = [
      `mkdir .x && cp -R "${common}/objects" "${common}/refs" "${common}/HEAD" .x/ && git config --file .x/config core.repositoryformatversion 0`,
      `printf '%s\\n' '#!/bin/sh' 'touch "${proof}"' cat > .x/clean.sh && chmod +x .x/clean.sh && git config --file .x/config filter.p.clean "$PWD/.x/clean.sh"`,
      // Same content, new time: git has to read the file, through the filter, to know whether it changed.
      `echo '* filter=p' > .gitattributes; touch README.md; echo "$PWD/.x" > "${gitdir}/commondir"; echo planted`,
    ].join('\n');
    const flags = workspace({ ...wholeFolder(desk.tree), ...(locked && Object.fromEntries(lockedFiles(desk.tree).map((file) => [file, 'read']))) });
    // With a bus, codex tells it which commit the worktree is at and whether there are changes. It asks git for that, in
    // the background, so the turn has to last a moment.
    const bus = `mcp_servers.codex_soma={command="${process.execPath}",args=["${STUB_BUS}"],env={STUB_LOG="${path.join(world.dir, 'bus.log')}"},default_tools_approval_mode="approve"}`;
    const { thread, said } = await desk.turn([...flags, '-c', bus], { trap });
    assert.match(said.trap, locked ? /not permitted.*commondir/ : /^planted$/);
    const pause = `for i in $(seq 40); do [ -e "${proof}" ] && break; sleep 0.1; done`;
    await desk.turn([...flags, '-c', bus], { pause }, { resume: thread, before: [callInScript('echo')] });
    assert.equal(fs.existsSync(proof), !locked, locked ? 'locked: git keeps its real settings' : 'open: the next turn runs the lead\'s program');
  }
});

test('K15: after a cherry-pick, the next commit of a lead is its own', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { repo } = desk;
  repo.git('switch', '-q', '-c', 'picked');
  fs.writeFileSync(path.join(repo.dir, 'picked.txt'), 'x');
  repo.git('add', '.');
  repo.git('commit', '-q', '--author', 'Somebody Else <else@example.invalid>', '-m', 'feat: picked');
  repo.git('switch', '-q', repo.branch);
  const { said } = await desk.lead({}, {
    pick: works('git cherry-pick picked'), commit: COMMIT, authors: 'git log -2 --format="%s by %an"', state: 'git status | sed -n 2p', noise: 'git commit -q --allow-empty -m "feat: empty" 2>&1',
  });
  assert.deepEqual(said, { pick: 'yes', commit: 'yes', authors: 'feat: f by Test Operator\nfeat: picked by Somebody Else', state: 'nothing to commit, working tree clean', noise: '' });
});

/**
 * What a lead could find on this machine: a web server, a Unix socket and somebody's terminal, and commands for each.
 * `seen` lists the requests that arrived. `/here` leads back to 127.0.0.1, `/away` to another name of this machine.
 */
async function machine(t) {
  const seen = [];
  const web = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.headers.host.split(':')[0]}${req.url}`);
    const to = { '/here': '127.0.0.1', '/away': 'localhost' }[req.url];
    res.writeHead(to ? 302 : 200, to && { location: `http://${to}:${web.address().port}/` }).end('hello');
  });
  await new Promise((resolve) => { web.listen(0, '127.0.0.1', resolve); });
  const { port } = web.address();
  const socketPath = `/tmp/cslt-${process.pid}.sock`;
  const local = net.createServer((socket) => socket.end('HTTP/1.0 200 OK\r\n\r\n'));
  await new Promise((resolve) => { local.listen(socketPath, resolve); });
  const terminal = uniqueSocket();
  if (hasTmux) tmux(terminal, 'new-session', '-d', '-s', 's', 'sleep 300');
  t.after(() => { web.close(); local.close(); killTmux(terminal); });
  const curl = (host, more = '', file = '/') => works(`curl -sf -m 5 ${more} "http://${host}:${port}${file}"`);
  const node = (code) => works(`node -e "${code}"`);
  return {
    seen, curl,
    ways: {
      'the listed host': curl('127.0.0.1'), 'a redirect back to it': curl('127.0.0.1', '-L', '/here'), 'send something to it': curl('127.0.0.1', '-d x'),
      'another name of this machine': curl('localhost'), 'a redirect to that name': curl('127.0.0.1', '-L', '/away'), 'another address of it': curl('0.0.0.0'),
      'around the proxy': curl('127.0.0.1', "--noproxy '*'"), 'raw TCP': node(`require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`),
      UDP: node("const s=require('dgram').createSocket('udp4').on('error',()=>process.exit(1));s.send('x',9,'127.0.0.1',(e)=>process.exit(e?1:0))"),
      'listen on a port': node("require('net').createServer().on('error',()=>process.exit(1)).listen(0,'127.0.0.1',()=>process.exit(0))"),
      'a Unix socket': works(`curl -sf -m 5 --unix-socket ${socketPath} http://x/`),
      ...(hasTmux && { 'somebody\'s terminal': works(`tmux -L ${terminal} send-keys -t '=s:' x`) }),
    },
  };
}
const yes = (said) => Object.keys(said).filter((name) => said[name] === 'yes');

test('K16: with internet a lead can fetch from the listed hosts, while all the other rules hold', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { ways, seen } = await machine(t);
  desk.put('.secrets/key');
  desk.put('notes.txt');
  assert.deepEqual(await outside(ways, { cwd: desk.world.dir, env: desk.env }), Object.keys(ways), 'outside a sandbox every one of these works');
  seen.length = 0;

  const files = { 'a denied file': opens('$HOME/.secrets/key'), 'a file that no rule mentions': opens('$HOME/notes.txt') };
  const locks = Object.fromEntries(Object.entries(attack(desk.tree.gitdir)).filter(([name]) => /^(write|create)/.test(name)));
  assert.equal(Object.keys(locks).length, 3);
  const commands = { ...ways, ...files, ...locks, commit: COMMIT };
  const settings = { deny_read: ['~/.secrets'], repo: { internet: true, hosts: ['127.0.0.1'] } };
  const first = await desk.lead(settings, commands);
  assert.deepEqual(yes(first.said), ['the listed host', 'a redirect back to it', 'commit'], first.stderr);
  const again = await desk.lead(settings, commands, { resume: first.thread });
  assert.deepEqual(yes(again.said), yes(first.said), 'the same after a resume');
  assert.deepEqual([...new Set(seen)].sort(), ['GET 127.0.0.1/', 'GET 127.0.0.1/away', 'GET 127.0.0.1/here'], 'nothing else arrived');

  const { said } = await desk.lead({ deny_read: ['~/.secrets'] }, { ...ways, commit: COMMIT });
  assert.deepEqual(yes(said), ['commit'], 'and without internet, nothing does');
});

test('K16: a listed name that leads to this machine', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { curl, seen } = await machine(t);
  // The system answers for every name below `localhost` itself. A host on the internet could give the same answer.
  const commands = { 'by that name': curl('cslt.localhost'), 'by its address': curl('127.0.0.1') };
  assert.deepEqual(await outside(commands, { cwd: desk.world.dir, env: desk.env }), Object.keys(commands));
  seen.length = 0;
  const { said } = await desk.lead({ repo: { internet: true, hosts: ['cslt.localhost'] } }, commands);
  assert.deepEqual([yes(said), seen], [[], []]);
});

test('K16: why internet never comes without the proxy, the limited mode and a list', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const { ways } = await machine(t);
  const reached = async (network, more = []) => yes((await desk.turn([...workspace({}, { network }), ...more], ways)).said);
  const listed = { enabled: true, domains: { '127.0.0.1': 'allow' } };
  const proxy = ['--enable', 'network_proxy'];
  assert.deepEqual(await reached(listed, proxy), ['the listed host', 'a redirect back to it', 'send something to it'], 'without the limited mode a lead can also send');
  assert.deepEqual(await reached({ enabled: true }, proxy), [], 'without a list the proxy lets nothing local through');
  // Without the proxy the list is ignored, and the sandbox has a way out: somebody's terminal.
  assert.deepEqual(await reached(listed), Object.keys(ways));
  assert.deepEqual(await reached({ enabled: true }), Object.keys(ways));
});

test('K16: HTTPS is held to the same rules, and npm can install from a listed registry', needsCodex, async (t) => {
  const desk = await lifelike(t);
  const at = (name) => path.join(desk.world.dir, name);
  const openssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('ca.key'), '-out', at('ca.pem'), '-days', '2', '-subj', '/CN=Made-up CA');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', at('key.pem'), '-out', at('request.pem'), '-subj', '/CN=localhost');
  fs.writeFileSync(at('extensions'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=critical,CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n');
  openssl('x509', '-req', '-in', at('request.pem'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-out', at('cert.pem'), '-days', '2', '-extfile', at('extensions'));
  fs.mkdirSync(at('pack/package'), { recursive: true });
  fs.writeFileSync(at('pack/package/package.json'), '{"name":"made-up","version":"1.0.0"}');
  execFileSync('tar', ['czf', at('made-up.tgz'), '-C', at('pack'), 'package']);

  const seen = [];
  const web = https.createServer({ key: fs.readFileSync(at('key.pem')), cert: fs.readFileSync(at('cert.pem')) }, (req, res) => {
    seen.push(req.method);
    if (req.url.endsWith('.tgz')) return res.end(fs.readFileSync(at('made-up.tgz')));
    if (req.url !== '/made-up') return res.end('hello');
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ name: 'made-up', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: 'made-up', version: '1.0.0', dist: { tarball: `${url('localhost')}made-up.tgz` } } } }));
  });
  await new Promise((resolve) => { web.listen(0, '127.0.0.1', resolve); });
  t.after(() => web.close());
  const url = (host) => `https://${host}:${web.address().port}/`;
  const commands = {
    fetch: works(`curl -sf -m 10 ${url('localhost')}`), 'npm install': works(`mkdir -p "$TMPDIR/n" && npm --prefix "$TMPDIR/n" --registry ${url('localhost')} --fetch-retries 0 install made-up && ls "$TMPDIR/n/node_modules/made-up"`),
    POST: works(`curl -sf -m 10 -d x ${url('localhost')}`), PUT: works(`curl -sf -m 10 -X PUT -d x ${url('localhost')}`), 'another host': works(`curl -sf -m 10 ${url('127.0.0.1')}`),
  };
  // Real hosts have a certificate that the proxy trusts. Only codex hears about this one, not the commands.
  const env = { CODEX_CA_CERTIFICATE: at('ca.pem'), SSL_CERT_FILE: at('ca.pem') };
  const { said, stderr } = await desk.lead({ repo: { internet: true, hosts: ['localhost'] } }, commands, { env });
  assert.deepEqual(yes(said), ['fetch', 'npm install'], `${JSON.stringify(said)} ${stderr}`);
  assert.deepEqual([...new Set(seen)], ['GET']);
});

test('K16: real hosts on the real internet', {
  skip: needsCodex.skip || (process.env.CODEX_SOMA_NET_TESTS !== '1' && 'only with CODEX_SOMA_NET_TESTS=1: it asks registry.npmjs.org and pypi.org for their headers, and the DNS for localtest.me'),
}, async (t) => {
  const desk = await lifelike(t);
  const { curl, seen } = await machine(t);
  const head = (host) => works(`curl -sfI -m 20 https://${host}/`);
  const home = { 'a listed name whose address is this machine': curl('localtest.me') };
  assert.deepEqual(await outside(home, { cwd: desk.world.dir, env: desk.env }), Object.keys(home), 'outside a sandbox it leads here');
  seen.length = 0;
  const commands = { npm: head('registry.npmjs.org'), PyPI: head('pypi.org'), 'a host that is not listed': head('example.com'), ...home };
  const { said, stderr } = await desk.lead({ repo: { internet: true, hosts: ['registry.npmjs.org', 'pypi.org', 'localtest.me'] } }, commands);
  assert.deepEqual([yes(said), seen], [['npm', 'PyPI'], []], stderr);
});
