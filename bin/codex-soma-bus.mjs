// Started by Codex as an MCP server. stdout carries protocol lines only; everything else goes to stderr.
import { busDeps, createBus, serve } from '../lib/bus.mjs';
import { isValidId, resolveHome } from '../lib/paths.mjs';

const { CODEX_SOMA_ROLE: role, CODEX_SOMA_LEAD_ID: lead = null, CODEX_SOMA_TURN: turn = null, CODEX_SOMA_ORCH_SESSION: orchSession = null } = process.env;

function start() {
  const home = resolveHome(process.env);
  if (role === 'lead' && !isValidId(lead)) throw new Error(`CODEX_SOMA_LEAD_ID is ${JSON.stringify(lead)}, which is not a task id`);
  return createBus({ role: role === 'lead' ? 'lead' : 'orch', home, lead, turn, orchSession });
}

let bus;
try {
  bus = start();
} catch (e) {
  busDeps.log(e.message);
  process.exit(1);
}

// Codex does not restart a bus that died in the middle of a turn, so an unexpected error is logged and survived.
process.on('uncaughtException', (e) => busDeps.log(e?.stack ?? String(e)));
process.on('unhandledRejection', (e) => busDeps.log(e?.stack ?? String(e)));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => {}); // a Ctrl-C in the pane is for Codex, which may still want to report; stdin ends when it is gone

await serve(bus, { input: process.stdin, output: process.stdout });
process.exit(0);
