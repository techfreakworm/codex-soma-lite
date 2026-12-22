// Stands in for an interactive `codex --no-daemon` in a terminal: it mounts the bus, adopts the fleet, shows a screen
// and logs every key it gets.
//   node fake-tui.mjs BUS DIR     DIR/screen    what it shows; change the file to change the screen
//                                 DIR/typed     what somebody typed        DIR/adopted   the reply of soma_adopt
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const [bus, dir] = process.argv.slice(2);
const at = (name) => path.join(dir, name);

process.stdin.setRawMode(true); // keys arrive one by one, as in a real TUI, and Enter is "\r"
process.stdin.on('data', (keys) => fs.appendFileSync(at('typed'), keys));

let shown = null;
setInterval(() => {
  const screen = fs.readFileSync(at('screen'), 'utf8');
  if (screen === shown) return;
  shown = screen;
  process.stdout.write(`\x1b[2J\x1b[H${screen.replaceAll('\n', '\r\n')}`);
}, 20);

const passed = ['HOME', 'LANG', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER', 'TMUX', 'TMUX_PANE', 'CODEX_SOMA_HOME', 'CODEX_SOMA_TMUX_SOCKET'];
const child = spawn(process.execPath, [bus], { env: Object.fromEntries(passed.map((name) => [name, process.env[name]])), stdio: ['pipe', 'pipe', 'ignore'] });
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const { id, result } = JSON.parse(line);
  if (id !== 1) return;
  fs.writeFileSync(at('adopted.new'), result.content[0].text);
  fs.renameSync(at('adopted.new'), at('adopted'));
});
send({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.174.0' } } });
send({ method: 'notifications/initialized' });
send({ id: 1, method: 'tools/call', params: { _meta: { 'x-codex-turn-metadata': { thread_id: 'thread-at-the-desk' } }, name: 'soma_adopt', arguments: {} } });
