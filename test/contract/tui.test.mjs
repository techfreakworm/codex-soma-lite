// An operator's interactive session as the orchestrator: the real TUI, the bus registered by `init --register`, and a
// watchdog that types into it. Everything about the screen that lib/notify.mjs relies on is proven here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { killTmux, needsTmux, sleep, tmux, uniqueSocket, waitFor } from '../helpers.mjs';
import { callInScript, say, startProvider, toolOutputs } from '../fixtures/fake-provider.mjs';
import { needsCodex, realFleet } from './support.mjs';

const provider = await startProvider();
test.after(() => provider.close());

test('the real TUI adopts the fleet, is woken by a typed line, and never while a dialog is open', { skip: needsCodex.skip || needsTmux.skip }, async (t) => {
  const fleet = realFleet(t, provider, { replies: [] });
  const { world } = fleet;
  const dir = path.join(world.dir, 'desk');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(world.codexHome, 'config.toml'), [
    'model = "gpt-6-luna"', 'model_provider = "fake"', 'check_for_update_on_startup = false',
    '[model_providers.fake]', 'name = "fake"', `base_url = "http://127.0.0.1:${provider.port}/desk/v1"`, 'wire_api = "responses"',
    `[projects."${dir}"]`, 'trust_level = "trusted"', '',
  ].join('\n'));
  await fleet.cli(['init', '--register']);
  const lastWords = (body) => body.input.filter((item) => item.role === 'user').at(-1)?.content.map((part) => part.text).join('\n') ?? '';
  provider.script('desk', (body) => {
    const words = lastWords(body);
    const answered = body.input.at(-1).type?.endsWith('_output');
    if (words.includes('take over the fleet') && !answered) return callInScript('soma_adopt');
    if (words.includes('look around') && !answered) return callInScript('soma_status');
    return say(`heard: ${words.slice(0, 60)}`);
  });
  const woken = () => provider.requests('desk').filter((body) => lastWords(body).startsWith('[codex-soma]')).length;

  const socket = uniqueSocket();
  t.after(() => killTmux(socket));
  const env = Object.entries(world.env).flatMap(([name, value]) => ['-e', `${name}=${value}`]);
  tmux(socket, 'new-session', '-d', '-s', 'desk', '-x', '150', '-y', '45', '-c', dir, ...env, 'codex --no-daemon');
  const screen = () => tmux(socket, 'capture-pane', '-p', '-t', '=desk:').stdout;
  const shows = (pattern) => waitFor(() => pattern.test(screen()), { timeout: 30_000, what: () => `${pattern} on the screen\n${screen()}` });
  const key = (...keys) => tmux(socket, 'send-keys', '-t', '=desk:', ...keys);
  const enter = async (text) => {
    key('-l', text);
    await shows(new RegExp(`› ${text}`));
    await sleep(500); // an Enter right behind the text counts as part of a paste
    key('Enter');
  };
  const composer = /^› Ask Codex to do anything\s*$/m;

  await shows(composer);
  await enter('take over the fleet');
  await shows(/Allow the codex_soma MCP server to run tool "soma_adopt"/);
  key('Enter');
  await shows(/heard: take over the fleet/);
  const { kind, wake } = JSON.parse(fs.readFileSync(fleet.file('state/orch.lease'), 'utf8'));
  assert.equal(kind, 'session');
  assert.equal(wake.pane, tmux(socket, 'display-message', '-p', '-t', '=desk:', '#{pane_id}').stdout.trim(), 'the pane was matched by its terminal');
  const adopted = provider.requests('desk').flatMap(toolOutputs).find((text) => text.includes('lease_seq'));
  assert.match(adopted, /\\"wake\\":\\"tmux\\"/);

  await fleet.up();
  await fleet.cli(['tell', 'good morning']);
  await waitFor(() => woken() === 1, { timeout: 30_000, what: () => `a turn started by the watchdog\n${screen()}` });
  await shows(/heard: \[codex-soma\]/);

  await shows(composer);
  await enter('look around');
  await shows(/Allow the codex_soma MCP server to run tool "soma_status"/);
  await fleet.cli(['tell', 'something urgent']);
  await sleep(2000);
  assert.match(screen(), /Allow the codex_soma MCP server to run tool "soma_status"/, 'the question is still open: nobody pressed Enter');
  assert.equal(woken(), 1);
  key('Escape');
  await waitFor(() => woken() === 2, { timeout: 30_000, what: () => `the wake to follow once the composer is back\n${screen()}` });
});
