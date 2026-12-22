// A tiny MCP server for tests that need a bus but not ours. Logs its start and every message to $STUB_LOG.
//   node stub-bus.mjs [startup delay in ms]
// Tools: `echo` returns its arguments; `ask` answers after `ms`; `break` fails in the way `how` names.
import fs from 'node:fs';
import readline from 'node:readline';

const log = (entry) => fs.appendFileSync(process.env.STUB_LOG, `${JSON.stringify({ at: Date.now(), pid: process.pid, ...entry })}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const startupDelay = Number(process.argv[2] ?? 0);
const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

log({ event: 'start', ppid: process.ppid, cwd: process.cwd(), env: Object.keys(process.env).sort() });
process.on('SIGTERM', () => { log({ event: 'SIGTERM' }); process.exit(0); });

const tool = (name, description) => ({ name, description, inputSchema: { type: 'object', properties: {}, additionalProperties: true } });
const calls = {
  echo: (id, args) => send({ id, result: text({ ok: true, args }) }),
  ask: (id, args) => setTimeout(() => send({ id, result: text({ ok: true, waited: args.ms }) }), args.ms),
  break: (id, { how }) => {
    if (how === 'exit') process.exit(3);
    if (how === 'rpc') send({ id, error: { code: -32602, message: 'bad arguments' } });
    if (how === 'result') send({ id, result: { ...text({ ok: false }), isError: true } });
  },
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  log({ event: 'message', method: message.method, params: message.params });
  const { id, method, params } = message;
  if (method === 'initialize') {
    setTimeout(() => send({
      id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '0' } },
    }), startupDelay);
  } else if (method === 'tools/list') {
    send({ id, result: { tools: [tool('echo', 'returns its arguments'), tool('ask', 'waits'), tool('break', 'fails')] } });
  } else if (method === 'tools/call') calls[params.name](id, params.arguments ?? {});
  else if (id !== undefined) send({ id, error: { code: -32601, message: `unknown method ${method}` } });
}).on('close', () => { log({ event: 'eof' }); process.exit(0); });
