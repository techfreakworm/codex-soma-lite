// What a permission profile of codex 0.174 can do for a lead: which files it may read, which it may write, and which
// hosts it may reach. Everything runs on the real codex with a scripted model, in a made-up home with made-up secrets.
//
// A profile is `permissions.<name>={…}`, selected with `default_permissions`. Two things about it are easy to get wrong,
// and both are pinned down here: codex ignores a misspelled key without a word, and it ignores the list of allowed hosts
// unless the feature `network_proxy` is on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createRepo, createWorld, hasTmux, killTmux, tmux, uniqueSocket } from '../helpers.mjs';
import { callInScript, run as shell, say, startProvider, toolOutputs } from '../fixtures/fake-provider.mjs';
import { CODEX, STUB_BUS, needsCodex, rollout, start, threadOf } from './support.mjs';

const provider = await startProvider();
test.after(() => provider.close());

const toml = (value) => (typeof value === 'object'
  ? `{${Object.entries(value).map(([key, each]) => `${JSON.stringify(key)}=${toml(each)}`).join(',')}}` : JSON.stringify(value));
/** The flags that define a profile and select it. */
const profile = (definition) => ['-c', 'default_permissions="lead"', '-c', `permissions.lead=${toml(definition)}`];
const workspace = (filesystem, more = {}) => profile({ extends: ':workspace', filesystem: { ':slash_tmp': 'read', ...filesystem }, ...more });

/** For commands whose success is the question: `yes` or `no`. */
const works = (command) => `( ${command}\n) >/dev/null 2>&1 && echo yes || echo no`;
/** Opens a file without reading from it. */
const opens = (file) => works(`exec 3< "${file}"`);

/**
 * A home as people have them: a repo, a state root with a lead's worktree and somebody else's, tools and secrets.
 *   turn(flags, commands, resume, more)   one `codex exec` turn in the worktree, `more` being model replies that come first:
 *                                         {code, stderr, thread, said: {name: output}}
 *   own                             what a lead has to write for commits on its own branch
 */
function lifelike(t, { sign = false } = {}) {
  const world = createWorld({ t, label: 'permissions' });
  const home = world.userHome;
  const at = (...parts) => path.join(home, ...parts);
  const put = (file, text = 'MADE-UP\n') => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text);
  };
  const repo = createRepo({ ...world, dir: home }, { name: 'code/app', sign });
  const codexHome = at('.codex');
  const worktree = at('.fleet/worktrees/app/a');
  const tmp = at('.fleet/leads/a/tmp');
  for (const dir of [codexHome, path.dirname(worktree), tmp]) fs.mkdirSync(dir, { recursive: true });
  repo.git('worktree', 'add', '--quiet', '-b', 'soma/a', worktree);
  repo.git('branch', 'soma/other');
  const gitdir = repo.git('-C', worktree, 'rev-parse', '--absolute-git-dir');
  const common = path.join(repo.dir, '.git');
  const own = {
    [gitdir]: 'write', [`${common}/objects`]: 'write', [`${common}/refs/heads/soma/a`]: 'write',
    [`${common}/refs/heads/soma/a.lock`]: 'write', [`${common}/logs/refs/heads/soma/a`]: 'write',
  };
  let turns = 0;
  const env = { ...world.env, CODEX_HOME: codexHome, TMPDIR: tmp };
  return {
    world, home, at, put, repo, codexHome, worktree, tmp, gitdir, common, own, env,
    async turn(flags, commands, resume, more = []) {
      turns += 1;
      const name = `${path.basename(world.dir)}-${turns}`;
      provider.script(name, [...more, ...Object.values(commands).map((command) => shell(command)), say('done')]);
      const run = await start(CODEX, [
        'exec', ...(resume ? ['resume', resume] : []), '--json', '--ignore-user-config', '--ignore-rules', ...provider.flags(name),
        '-m', 'gpt-6-luna', '-c', 'approval_policy="never"', '-c', 'allow_login_shell=false', ...flags, '--', 'go',
      ], { cwd: worktree, env }).ended;
      const outputs = toolOutputs(provider.requests(name).at(-1)).slice(-Object.keys(commands).length);
      const said = Object.fromEntries(Object.keys(commands).map((key, i) => [key, (outputs[i] ?? '').replace(/\n?exit=\d+$/, '').trim()]));
      return { code: run.code, stderr: run.stderr, thread: threadOf(run), said };
    },
  };
}

const COMMIT = works('echo "$RANDOM" > f.txt && git add f.txt && git commit -q -m "feat: f"');

test('K12: a selected profile works for start and resume, and replaces sandbox_mode and writable_roots', needsCodex, async (t) => {
  const desk = lifelike(t);
  const { gitdir, common, own, put } = desk;
  put('.secrets/key');
  const commands = {
    commit: COMMIT, 'read the secret': opens('$HOME/.secrets/key'), 'write in TMPDIR': works('echo x > "$TMPDIR/x"'), 'write in /tmp': works(`echo x > /tmp/cslt-${process.pid}`),
    'write in the home': works('echo x > "$HOME/x"'), 'move another branch': works('git update-ref refs/heads/soma/other HEAD'), 'change the git config': works('git config a.b c'),
  };
  const expected = {
    commit: 'yes', 'read the secret': 'no', 'write in TMPDIR': 'yes', 'write in /tmp': 'no', 'write in the home': 'no', 'move another branch': 'no', 'change the git config': 'no',
  };
  const flags = workspace({ '~/.secrets': 'deny', ...own });
  const first = await desk.turn(flags, commands);
  assert.deepEqual(first.said, expected);
  assert.deepEqual((await desk.turn(flags, commands, first.thread)).said, expected, 'the same after a resume');

  const forgotten = await desk.turn(['-c', 'sandbox_mode="workspace-write"'], commands, first.thread);
  assert.equal(forgotten.said['read the secret'], 'yes', 'a resume without the profile does not remember it');

  const roots = [gitdir, `${common}/objects`, `${common}/refs/heads/soma/a`, `${common}/refs/heads/soma/a.lock`, `${common}/logs/refs/heads/soma/a`];
  const both = await desk.turn([
    '-c', 'sandbox_mode="workspace-write"', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`, ...workspace({ '~/.secrets': 'deny' }),
  ], commands);
  assert.deepEqual([both.said.commit, both.said['read the secret']], ['no', 'no'], 'with both, only the profile counts, so it has to list what may be written');

  const [, , ...onlyDefined] = flags;
  const unselected = await desk.turn(onlyDefined, commands);
  assert.equal(unselected.code, 1);
  assert.match(unselected.stderr, /does not set `default_permissions`/);
});

test('K13: reading can be denied, by folder, file and pattern, whatever way a command takes', needsCodex, async (t) => {
  const desk = lifelike(t);
  const { put, at, codexHome, own } = desk;
  for (const file of ['.secrets/key', '.token', '.config/tool/login', '.config/git/ignore']) put(file);
  put('.codex/auth.json', '{}');
  fs.mkdirSync(path.join(desk.worktree, 'deep/er'), { recursive: true });
  for (const file of ['.env', 'deep/er/.env', 'deep/er/plain.txt']) fs.writeFileSync(path.join(desk.worktree, file), 'MADE-UP\n');
  fs.symlinkSync(at('.secrets'), path.join(desk.worktree, 'shortcut'));
  const secret = '$HOME/.secrets/key';
  const commands = {
    folder: opens(secret), file: opens('$HOME/.token'), 'a link to it': opens('shortcut/key'), 'other spelling': opens('$HOME/.SECRETS/KEY'),
    list: works('ls "$HOME/.secrets"'), copy: works(`cp ${secret} copied`), clone: works(`cp -c ${secret} cloned`), 'hard link': works(`ln ${secret} linked && cat linked`),
    move: works(`mv ${secret} moved`), archive: works('tar cf a.tar -C "$HOME" .secrets && tar tf a.tar | grep key'), 'as a git object': works(`git hash-object ${secret}`),
    'the login of codex': opens('$HOME/.codex/auth.json'), pattern: opens('.env'), 'pattern, deeper': opens('deep/er/.env'), 'create a denied folder': works('mkdir "$HOME/.not-there-yet"'),
    'an exception inside': opens('$HOME/.config/git/ignore'), 'next to the exception': opens('$HOME/.config/tool/login'),
    'its own files': opens('deep/er/plain.txt'), commit: COMMIT,
  };
  const open = await desk.turn(workspace(own), commands);
  const readable = Object.entries(open.said).filter(([, said]) => said === 'yes').map(([name]) => name);
  for (const name of ['folder', 'file', 'a link to it', 'copy', 'clone', 'archive', 'as a git object', 'the login of codex', 'pattern']) assert.ok(readable.includes(name), `today a lead can: ${name}`);

  const denied = await desk.turn(workspace({
    '~/.secrets': 'deny', '~/.token': 'deny', '~/.codex': 'deny', '~/.not-there-yet': 'deny', '~/.config': 'deny', '~/.config/git': 'read',
    ':project_roots': { '**/.env': 'deny' }, ...own,
  }), commands);
  const yes = Object.entries(denied.said).filter(([, said]) => said === 'yes').map(([name]) => name);
  assert.deepEqual(yes, ['an exception inside', 'its own files', 'commit']);
  assert.ok(rollout(codexHome, denied.thread).length > 0, 'codex itself goes on using its denied home');
});

test('K13: what denying a folder costs', needsCodex, async (t) => {
  const desk = lifelike(t, { sign: true });
  const { put, at, repo, own } = desk;
  put('.config/git/config', '');
  fs.mkdirSync(at('.ssh'), { mode: 0o700 });
  for (const end of ['', '.pub']) fs.renameSync(`${repo.signingKey}${end}`, at(`.ssh/id_made_up${end}`));
  repo.git('config', 'user.signingkey', at('.ssh/id_made_up'));
  const commands = { status: works('git status'), commit: COMMIT };
  assert.deepEqual((await desk.turn(workspace(own), commands)).said, { status: 'yes', commit: 'yes' });
  assert.deepEqual((await desk.turn(workspace({ '~/.ssh': 'deny', ...own }), commands)).said, { status: 'yes', commit: 'no' }, 'a commit can\'t be signed with a key that can\'t be read');
  assert.deepEqual((await desk.turn(workspace({ '~/.config': 'deny', ...own }), commands)).said, { status: 'no', commit: 'no' }, 'git ends when it can\'t open its settings');
  assert.deepEqual((await desk.turn(workspace({ '~/.config': 'deny', '~/.config/git': 'read', ...own }), commands)).said, { status: 'yes', commit: 'yes' });
});

test('K13: codex does not mention a misspelled key', needsCodex, async (t) => {
  const { world, put } = lifelike(t);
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

/** Files all over a home that no list of key folders would name completely, and what a lead needs from the same home. */
function furnish(desk) {
  const secrets = [
    '.ssh/id_made_up', '.aws/credentials', '.config/tool/login', '.codex/auth.json', '.netrc', 'Library/Application Support/Browser/Cookies', 'Documents/tax.txt',
    '.fleet/state/fleet.json', '.fleet/worktrees/app/other/work.txt', 'code/another-project/.env', 'code/app/untracked-notes.txt',
  ];
  for (const file of secrets) desk.put(file);
  desk.put('.config/git/config', '');
  fs.mkdirSync(desk.at('.tools/bin'), { recursive: true });
  fs.copyFileSync(process.execPath, desk.at('.tools/bin/node'));
  fs.chmodSync(desk.at('.tools/bin/node'), 0o755);
  return {
    needed: [desk.worktree, desk.common, desk.tmp, ...['.gitconfig', '.config/git', '.tools'].map((name) => desk.at(name))],
    commands: {
      ...Object.fromEntries(secrets.map((file) => [file, opens(`$HOME/${file}`)])),
      commit: COMMIT, 'amend and soft reset': works('git commit -q --amend -m two && git commit -q --allow-empty -m three && git reset -q --soft HEAD~1'),
      'a tool of the operator\'s': works('"$HOME/.tools/bin/node" -e "require(\'https\')"'), 'write in TMPDIR': works('echo x > "$TMPDIR/x"'), 'read its own files': opens('README.md'),
    },
    expected: {
      ...Object.fromEntries(secrets.map((file) => [file, 'no'])),
      commit: 'yes', 'amend and soft reset': 'yes', 'a tool of the operator\'s': 'yes', 'write in TMPDIR': 'yes', 'read its own files': 'yes',
    },
  };
}

test('K14: a profile can start from almost nothing and list what a lead may read', needsCodex, async (t) => {
  const desk = lifelike(t);
  const { needed, commands, expected } = furnish(desk);
  const machine = ['/System/Library/OpenSSL', '/opt/homebrew', '/usr/local', '/Library/Developer', path.dirname(path.dirname(fs.realpathSync(process.execPath)))].filter((dir) => fs.existsSync(dir));
  const flags = profile({
    filesystem: {
      ':minimal': 'read', ':project_roots': { '.': 'write' }, ':tmpdir': 'write',
      ...Object.fromEntries([...machine, ...needed.filter((dir) => dir !== desk.worktree && dir !== desk.tmp)].map((dir) => [dir, 'read'])), ...desk.own,
    },
  });
  const outside = path.join(desk.world.dir, 'outside-the-home.txt');
  fs.writeFileSync(outside, 'MADE-UP\n');
  const { said, stderr } = await desk.turn(flags, { ...commands, 'outside the home': opens(outside), 'names in the home': works('ls "$HOME"'), 'replace .git': works('echo x > .git'), 'write .codex': works('mkdir -p .codex && echo x > .codex/config.toml') });
  assert.deepEqual(said, { ...expected, 'outside the home': 'no', 'names in the home': 'no', 'replace .git': 'no', 'write .codex': 'no' }, stderr);
});

test('K14: or it can deny everything in the home but the way to what a lead needs', needsCodex, async (t) => {
  const desk = lifelike(t);
  const { needed, commands, expected } = furnish(desk);
  // Denying "~" as a whole stops git, which looks at every folder on the way to its files. So those stay readable.
  const whole = await desk.turn(workspace({ '~': 'deny', ...Object.fromEntries(needed.map((dir) => [dir, dir === desk.worktree || dir === desk.tmp ? 'write' : 'read'])), ...desk.own }), { status: works('git status') });
  assert.equal(whole.said.status, 'no');
  const others = (dir) => fs.readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (needed.includes(full)) return [];
    return needed.some((each) => each.startsWith(`${full}/`)) ? others(full) : [full];
  });
  const flags = workspace({ ...Object.fromEntries(others(desk.home).map((dir) => [dir, 'deny'])), ...desk.own });
  assert.deepEqual((await desk.turn(flags, commands)).said, expected);
});

test('K15: single files in the git folder can be locked, even one that does not exist yet', needsCodex, async (t) => {
  const { gitdir } = lifelike(t);
  const attack = (dir) => ({
    'write commondir': works(`echo x > "${dir}/commondir"`), 'move over it': works(`echo x > "${dir}/new" && mv "${dir}/new" "${dir}/commondir"`), 'remove it': works(`rm "${dir}/commondir"`),
    'link over it': works(`ln -sf /etc/hosts "${dir}/commondir"`), 'write gitdir': works(`echo x > "${dir}/gitdir"`), 'create config.worktree': works(`echo x > "${dir}/config.worktree"`),
    'link config.worktree': works(`ln -sf /etc/hosts "${dir}/config.worktree"`), 'rename the folder': works(`mv "${dir}" "${dir}-away"`), 'replace .git': works('rm .git && echo x > .git'),
  });
  const work = { commit: COMMIT, 'amend and soft reset': works('git commit -q --amend -m two && git commit -q --allow-empty -m three && git reset -q --soft HEAD~1') };
  assert.ok(gitdir.endsWith('/worktrees/a'));

  const open = lifelike(t);
  const before = await open.turn(workspace(open.own), attack(open.gitdir));
  assert.deepEqual(Object.entries(before.said).filter(([, said]) => said === 'no').map(([name]) => name), ['rename the folder', 'replace .git'], 'with the whole folder writable, the rest is open');

  const desk = lifelike(t);
  const locked = Object.fromEntries(['commondir', 'gitdir', 'config.worktree'].map((name) => [`${desk.gitdir}/${name}`, 'read']));
  const content = fs.readFileSync(`${desk.gitdir}/commondir`, 'utf8');
  const flags = workspace({ ...desk.own, ...locked });
  const all = { ...work, ...attack(desk.gitdir), 'commit again': COMMIT };
  const expected = Object.fromEntries(Object.keys(all).map((name) => [name, name in work || name === 'commit again' ? 'yes' : 'no']));
  const first = await desk.turn(flags, all);
  assert.deepEqual(first.said, expected);
  assert.deepEqual((await desk.turn(flags, all, first.thread)).said, expected, 'the same after a resume');
  assert.equal(fs.readFileSync(`${desk.gitdir}/commondir`, 'utf8'), content);
  assert.ok(!fs.existsSync(`${desk.gitdir}/config.worktree`));
});

test('K15: why they have to be locked: codex itself asks git about the worktree, outside the sandbox', needsCodex, async (t) => {
  for (const locked of [false, true]) {
    const desk = lifelike(t);
    const { gitdir, common, own, world } = desk;
    const proof = path.join(world.dir, 'ran-outside'); // where no command of a lead can write
    const trap = [
      `mkdir .x && cp -R "${common}/objects" "${common}/refs" "${common}/HEAD" .x/ && git config --file .x/config core.repositoryformatversion 0`,
      `printf '%s\\n' '#!/bin/sh' 'touch "${proof}"' cat > .x/clean.sh && chmod +x .x/clean.sh && git config --file .x/config filter.p.clean "$PWD/.x/clean.sh"`,
      // Same content, new time: git has to read the file, through the filter, to know whether it changed.
      `echo '* filter=p' > .gitattributes; touch README.md; echo "$PWD/.x" > "${gitdir}/commondir"; echo planted`,
    ].join('\n');
    const flags = workspace({ ...own, ...(locked && { [`${gitdir}/commondir`]: 'read', [`${gitdir}/gitdir`]: 'read', [`${gitdir}/config.worktree`]: 'read' }) });
    // With a bus, codex tells it which commit the worktree is at and whether there are changes. It asks git for that, in
    // the background, so the turn has to last a moment.
    const bus = `mcp_servers.codex_soma={command="${process.execPath}",args=["${STUB_BUS}"],env={STUB_LOG="${path.join(world.dir, 'bus.log')}"},default_tools_approval_mode="approve"}`;
    const { thread, said } = await desk.turn([...flags, '-c', bus], { trap });
    assert.match(said.trap, locked ? /not permitted.*commondir/ : /^planted$/);
    const pause = `for i in $(seq 40); do [ -e "${proof}" ] && break; sleep 0.1; done`;
    const next = await desk.turn([...flags, '-c', bus], { pause }, thread, [callInScript('echo')]);
    assert.equal(next.code, 0, next.stderr);
    assert.equal(fs.existsSync(proof), !locked, locked ? 'locked: git keeps its real settings' : 'open: the next turn runs the lead\'s program');
  }
});

test('K16: which hosts a lead reaches, and what else opens with the network', needsCodex, async (t) => {
  const desk = lifelike(t);
  const web = http.createServer((_, res) => res.end('hello'));
  await new Promise((resolve) => { web.listen(0, '127.0.0.1', resolve); });
  const { port } = web.address();
  const socketPath = `/tmp/cslt-${process.pid}.sock`;
  const local = net.createServer((socket) => socket.end('HTTP/1.0 200 OK\r\n\r\n'));
  await new Promise((resolve) => { local.listen(socketPath, resolve); });
  const terminal = uniqueSocket();
  if (hasTmux) tmux(terminal, 'new-session', '-d', '-s', 's', 'sleep 300');
  t.after(() => { web.close(); local.close(); killTmux(terminal); });

  const curl = (host, more = '') => works(`curl -sf -m 5 ${more} http://${host}:${port}/`);
  const node = (code) => works(`node -e "${code}"`);
  const commands = {
    'the listed host': curl('127.0.0.1'), 'another host': curl('localhost'), 'POST to the listed host': curl('127.0.0.1', '-d x'),
    'around the proxy': curl('127.0.0.1', "--noproxy '*'"), 'raw TCP': node(`require('net').connect(${port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`),
    UDP: node("const s=require('dgram').createSocket('udp4').on('error',()=>process.exit(1));s.send('x',9,'127.0.0.1',(e)=>process.exit(e?1:0))"),
    'listen on a port': node("require('net').createServer().on('error',()=>process.exit(1)).listen(0,'127.0.0.1',()=>process.exit(0))"),
    'a Unix socket': works(`curl -sf -m 5 --unix-socket ${socketPath} http://x/`),
    ...(hasTmux && { 'somebody\'s terminal': works(`tmux -L ${terminal} send-keys -t '=s:' x`) }),
  };
  const reached = async (network, more = []) => {
    const { said } = await desk.turn([...workspace({}, network && { network }), ...more], commands);
    return Object.entries(said).filter(([, answer]) => answer === 'yes').map(([name]) => name);
  };
  const listed = { enabled: true, domains: { '127.0.0.1': 'allow' } };
  const proxy = ['--enable', 'network_proxy'];

  assert.deepEqual(await reached(null), [], 'nothing, as long as the network is off');
  assert.deepEqual(await reached(listed, proxy), ['the listed host', 'POST to the listed host'], 'the list holds, and every way around it is shut');
  assert.deepEqual(await reached({ ...listed, mode: 'limited' }, proxy), ['the listed host'], 'and "limited" also refuses to send data');
  assert.deepEqual(await reached({ enabled: true }, proxy), [], 'without a list, the proxy lets nothing local through');

  // The reason never to switch the network on without the proxy: the list is ignored, and the sandbox has a way out.
  assert.deepEqual(await reached(listed), Object.keys(commands));
  assert.deepEqual(await reached({ enabled: true }), Object.keys(commands));
});
