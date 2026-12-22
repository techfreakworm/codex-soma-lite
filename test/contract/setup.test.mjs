// `init --register` and `doctor` against the real codex, in a scratch CODEX_HOME. docs/plan.md §8.3, U8.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BUS } from '../helpers.mjs';
import { createFleet } from '../integration/support.mjs';
import { CODEX, needsCodex } from './support.mjs';

/** A world whose `codex` is the real one. Nothing here starts a thread. */
const world = (t) => createFleet(t, {
  install({ bin }) {
    fs.symlinkSync(CODEX, path.join(bin, 'codex'));
    return { log: () => [], assertClean() {} };
  },
});
const codex = (fleet, ...args) => spawnSync(CODEX, args, { env: fleet.world.env, encoding: 'utf8' });

test('init --register adds the bus to codex and keeps the rest of config.toml', needsCodex, async (t) => {
  const fleet = world(t);
  const config = path.join(fleet.world.codexHome, 'config.toml');
  const before = '# my own notes\nmodel = "gpt-6-luna"\n\n[mcp_servers.mine]\ncommand = "/usr/bin/true"\n';
  fs.writeFileSync(config, before, { mode: 0o600 });
  const { stdout } = await fleet.cli(['init', '--register']);
  assert.match(stdout, /codex_soma/, 'it shows what it changed');

  const after = fs.readFileSync(config, 'utf8');
  for (const line of before.split('\n').filter(Boolean)) assert.ok(after.includes(line), `still there: ${line}`);
  const server = JSON.parse(codex(fleet, 'mcp', 'get', 'codex_soma', '--json').stdout);
  const { transport } = server;
  assert.deepEqual([transport.command, transport.args], [process.execPath, [BUS]]);
  assert.equal(transport.env.CODEX_SOMA_HOME, fleet.world.home);
  assert.deepEqual(transport.env_vars.toSorted(), ['TMUX', 'TMUX_PANE']);
  // null stands for codex's defaults, 60 s and 10 s. A soma_ask may take 25 s.
  assert.ok((server.tool_timeout_sec ?? 60) >= 30 && (server.startup_timeout_sec ?? 10) >= 10, JSON.stringify(server));
  assert.equal(transport.env.CODEX_SOMA_LEAD_ID ?? transport.env.CODEX_SOMA_ROLE, undefined, 'an interactive session is an orchestrator');
  assert.equal(codex(fleet, 'app-server', '--strict-config', '--print-startup-config').status, 0, 'codex can still read its settings');

  await fleet.cli(['init', '--register']);
  assert.equal(fs.readFileSync(config, 'utf8').split('[mcp_servers.codex_soma]').length, 2, 'registered once, however often it runs');
});

test('init without --register never touches codex', needsCodex, async (t) => {
  const fleet = world(t);
  await fleet.cli(['init']);
  assert.deepEqual(fs.readdirSync(fleet.world.codexHome), []);
});

test('doctor knows this codex and says when nobody is logged in', needsCodex, async (t) => {
  const fleet = world(t);
  const { stdout, stderr } = await fleet.cli(['doctor'], { expect: 2 });
  assert.match(stdout + stderr, /0\.174/);
  assert.match(stdout + stderr, /log(ged)? ?in/i);
  assert.ok(!fs.existsSync(path.join(fleet.world.codexHome, 'config.toml')), 'looking changes nothing');
});
