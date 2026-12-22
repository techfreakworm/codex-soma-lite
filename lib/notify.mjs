// Getting somebody's attention: a desktop notification, or a line typed into an interactive orchestrator's pane.
import { plain, run as runCommand } from './codex.mjs';
import { createTmux } from './tmux.mjs';

const MAX_BODY = 300;
const oneLine = (text) => plain(text).replace(/\s+/g, ' ').trim();

/** Show a desktop notification. False when this machine has no way to; nobody waits for it either way. */
export async function toast({ title, body }, { run = runCommand, platform = process.platform } = {}) {
  const [head, text] = [oneLine(title), oneLine(body).slice(0, MAX_BODY)];
  const [file, args] = platform === 'darwin'
    // The text goes in as arguments. Inside the script, a quote in a task title would end the string it sits in.
    ? ['osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', head, text]]
    : ['notify-send', ['-a', 'codex-soma', '--', head, text]];
  return (await run(file, args, { timeoutMs: 5000 })).code === 0;
}

const DIALOG = /\benter (?:to )?(?:confirm|continue|select|submit)|\besc (?:to )?(?:back|skip|cancel)/i;

/**
 * Is this screen Codex's composer with nothing typed into it? Anything else is left alone: in a dialog, Enter would
 * approve what it asks, and a half-written message of the operator's would be sent.
 */
export function canType(screen) {
  const end = (screen ?? '').split('\n').filter((line) => line.trim() !== '').slice(-8);
  return end.some((line) => /^\s*› Ask Codex to do anything\s*$/.test(line)) && !end.some((line) => DIALOG.test(line));
}

const wakeDeps = {
  tmuxAt: (socketPath) => createTmux({ socketPath }),
  /** The terminal a process runs in, such as "ttys004"; "??" when it has none, null when it is gone. */
  ttyOf: async (pid) => (await runCommand('/bin/ps', ['-o', 'tty=', '-p', String(pid)])).stdout.trim() || null,
};

/**
 * Type one line into the lease holder's pane: {delivered, why}. The lease says which pane that was when the session took
 * the lease. Panes get closed and reused, so pane, terminal and session are compared again before every keystroke.
 */
export async function wake({ lease, text, deps = wakeDeps }) {
  const no = (why) => ({ delivered: false, why });
  if (!lease?.wake) return no('no-pane');
  const { socket, pane, tty, host_pid: host } = lease.wake;
  const tmux = deps.tmuxAt(socket);
  const paneTty = await tmux.paneTty(pane);
  if (paneTty === null) return no('pane-gone');
  if (paneTty.replace('/dev/', '') !== tty) return no('pane-changed');
  if (await deps.ttyOf(host) !== tty) return no('session-gone');
  if (!canType(await tmux.screen(pane))) return no('not-at-the-prompt');
  return await tmux.sendLine(pane, text) ? { delivered: true, why: 'typed' } : no('not-typed');
}
