// The fleet's own tmux server. Commands never throw; what tmux reports as done is read back, because it exits 0 even
// when the program in a new session could not start.
import { setTimeout as delay } from 'node:timers/promises';
import { plain, run as runCommand } from './codex.mjs';
import { SomaError } from './paths.mjs';

const pick = (env, names) => Object.fromEntries(names.filter((name) => env[name]).map((name) => [name, env[name]]));

/**
 * The environment of a watchdog, runner or gate process: enough to work, and nothing that could be a secret. The gate signs
 * commits, and the operator's key may be in an ssh agent only. `leadEnv` leaves that out: a lead must not sign.
 */
export function serviceEnv(env, { home, socket }) {
  return {
    ...pick(env, ['HOME', 'PATH', 'SHELL', 'USER', 'LOGNAME', 'LANG', 'CODEX_HOME', 'TMPDIR', 'TMUX_TMPDIR', 'SSH_AUTH_SOCK']),
    TERM: 'xterm-256color', CODEX_SOMA_HOME: home, CODEX_SOMA_TMUX_SOCKET: socket,
  };
}

const FIELDS = ['session_name', 'pane_id', 'pane_pid', 'pane_dead', 'pane_tty', 'session_path'].map((name) => `#{${name}}`).join('\t');
const NO_SERVER = /no server running|No such file or directory/;
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
/** tmux reads an argument that ends in ";" as the end of a command. */
const literal = (arg) => (arg.endsWith(';') ? `${arg.slice(0, -1)}\\;` : arg);

/**
 * Talk to one tmux server: ours, by socket name, or the one an interactive session runs in, by socket path.
 * `list()` gives null when tmux can't be read. That is not the same as "no sessions", and nothing may be revived on it.
 * `home` in it is the folder a session was started in, which for all of ours is the state root of their fleet.
 */
export function createTmux({ socket, socketPath, run = runCommand }) {
  if (!socketPath && (!socket || socket === 'default')) {
    throw new SomaError('E_TMUX_SOCKET', `refusing tmux socket ${JSON.stringify(socket)}: other sessions live on the default one`);
  }
  const server = socketPath ? ['-S', socketPath] : ['-L', socket];
  const env = pick(process.env, ['HOME', 'PATH', 'SHELL', 'USER', 'LANG', 'TERM', 'TMUX_TMPDIR']);
  const tmux = (...args) => run('tmux', [...server, ...args], { timeoutMs: 5000, env });

  async function list() {
    const listing = await tmux('list-panes', '-a', '-F', FIELDS);
    if (listing.code !== 0) return NO_SERVER.test(listing.stderr) ? [] : null;
    return listing.stdout.split('\n').filter(Boolean).map((line) => {
      const [session, pane, pid, dead, tty = '', home = ''] = line.split('\t');
      return { session, pane, pid: Number(pid), dead: dead === '1', tty, home };
    });
  }

  /** "killed", "absent", or "failed" when the session is still there or tmux can't say. */
  async function kill(name) {
    const killed = await tmux('kill-session', '-t', `=${name}`);
    if (killed.code !== 0) return /can't find session/.test(killed.stderr) || NO_SERVER.test(killed.stderr) ? 'absent' : 'failed';
    const left = await list();
    return left && !left.some((pane) => pane.session === name) ? 'killed' : 'failed';
  }

  /** Start `argv` in a detached session and return its pid. A finished session of the same name is replaced. */
  async function newSession({ name, cwd, env: own, argv, log }) {
    if (!own.PATH) throw new SomaError('E_ENV', `session ${name} needs PATH in its environment`);
    const command = ['env', '-i', ...Object.entries(own).map(([key, value]) => `${key}=${value}`), ...argv].map(literal);
    const create = () => tmux(
      'new-session', '-d', '-s', name, '-x', '200', '-y', '50', '-c', cwd, ...command,
      ';', 'set-option', '-w', '-t', `=${name}:`, 'remain-on-exit', 'on', // so that the last words of a dead one stay
      ...(log ? [';', 'pipe-pane', '-O', '-t', `=${name}:`, `cat >> ${quoted(log)}`] : []),
    );
    let created = await create();
    if (created.code !== 0 && /duplicate session/.test(created.stderr)) {
      const old = (await list())?.find((pane) => pane.session === name);
      if (old?.dead) {
        await kill(name);
        created = await create();
      }
    }
    const pane = created.code === 0 ? (await list())?.find((each) => each.session === name) : null;
    if (!pane) throw new SomaError('E_TMUX', `session ${name} did not start: ${created.stderr.trim() || 'tmux does not list it'}`);
    return pane.pid;
  }

  /** Type one line into a pane and submit it. False when it could not be typed; then nothing was submitted either. */
  async function sendLine(pane, text) {
    const line = plain(text).replace(/\s+/g, ' ').trim();
    if ((await tmux('send-keys', '-t', pane, '-l', '--', literal(line))).code !== 0) return false;
    await delay(300); // a full-screen program needs a moment, or it takes the Enter as part of a paste
    return (await tmux('send-keys', '-t', pane, 'Enter')).code === 0;
  }

  const printed = async (...args) => {
    const answer = await tmux(...args);
    return answer.code === 0 ? answer.stdout.trimEnd() : null;
  };

  return {
    list, kill, newSession, sendLine,
    paneTty: async (pane) => (await printed('display-message', '-p', '-t', pane, '#{pane_tty}')) || null,
    /** What a pane shows right now, or null. */
    screen: (pane) => printed('capture-pane', '-p', '-t', pane),
    /** The last `lines` lines of a session, scrolled-off ones included, or null. */
    capture: (name, lines) => printed('capture-pane', '-p', '-t', `=${name}:`, '-S', `-${lines}`),
    attachArgv: (name) => ['tmux', ...server, 'attach-session', '-t', `=${name}`],
  };
}
