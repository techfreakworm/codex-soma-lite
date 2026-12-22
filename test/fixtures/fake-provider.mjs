// A localhost stand-in for the OpenAI Responses API. It streams scripted replies, so the real `codex` binary runs whole
// turns with no login, no quota and no network beyond 127.0.0.1.
//
//   const provider = await startProvider();
//   provider.script('happy', [run('echo hi'), callTool('soma_report', { type: 'STARTED' }), say('done')]);
//   spawn('codex', ['exec', ...provider.flags('happy'), 'go'], { env: { CODEX_HOME: scratch } });
//   provider.requests('happy');   // the request bodies Codex sent, oldest first
//   await provider.close();
//
// A script is a list of replies, one per model request, or a function (body, index) => reply. A reply is one of:
//   { js }              JavaScript for Codex's code-mode `exec` tool, the way gpt-6 models run commands and most tools
//   { tool, args }      a direct call of a bus tool; needs `features.code_mode.direct_only_tool_namespaces`
//   { text }            a final assistant message, which ends the turn
//   { status, body }    an HTTP error
//   { hang: true }      no answer at all
// and may add `usage` {input, cached, output}, or null for a reply without any number, `rate` {primary, secondary}, `delay`
// (ms before answering) and `lasts` (ms from the call or text to the end of the reply, where its usage is).
import http from 'node:http';
import zlib from 'node:zlib';

export const DEFAULT_USAGE = { input: 1000, cached: 900, output: 10 };
export const DEFAULT_RATE = { primary: { used_percent: 42, window_minutes: 300, resets_at: 1999999999 }, secondary: null };

/** Replies that make Codex fail, under the names fake-codex uses for the same failures. */
export const PROVIDER_ERRORS = {
  'usage-limit': {
    status: 429, body: { error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_at: 1999999999 } },
    rate: { primary: { used_percent: 100, window_minutes: 300, resets_at: 1999999999 }, secondary: { used_percent: 60, window_minutes: 10080, resets_at: 1999999000 } },
  },
  'rate-limited': { status: 429, body: { error: { type: 'rate_limit_exceeded', code: 'rate_limit_exceeded', message: 'Rate limit reached' } } },
  auth: { status: 401, body: { error: { type: 'invalid_request_error', code: 'invalid_api_key', message: 'bad credentials' } } },
  'high-demand': { status: 500, body: { error: { message: 'boom' } } },
};

// ------------------------------------------------------------------------------------------------------- reply builders

/** The model runs a shell command and sees its output, then `exit=<code>`. */
export const run = (command, { yieldMs = 20_000 } = {}) => ({
  js: `const r = await tools.exec_command({cmd: ${JSON.stringify(command)}, yield_time_ms: ${yieldMs}}); `
    + 'text(r.output); text("exit=" + r.exit_code);',
});

/** The model asks to run a shell command outside the sandbox. A refusal reaches it as an exception. */
export const runEscalated = (command) => ({
  js: `try { const r = await tools.exec_command({cmd: ${JSON.stringify(command)}, sandbox_permissions: "require_escalated", justification: "I need it"}); `
    + 'text(r.output); text("exit=" + r.exit_code); } catch (e) { text("refused: " + (e?.message ?? e)); }',
});

/** The model calls one bus tool directly, as leads and the headless orchestrator can. */
export const callTool = (tool, args = {}) => ({ tool, args });

/** The same from inside a script. Without our settings, this is the only way to reach a bus tool. */
export const callInScript = (tool, args = {}) => ({ js: `text(await tools.mcp__codex_soma__${tool}(${JSON.stringify(args)}));` });

/** The model says something and ends its turn. */
export const say = (text) => ({ text });

// -------------------------------------------------------------------------------------------------------------- server

/** The headers that carry rate limits: x-codex-<window>-used-percent, -window-minutes and -reset-at. */
function rateHeaders(rate) {
  const headers = {};
  for (const name of ['primary', 'secondary']) {
    const window = rate[name];
    if (!window) continue;
    headers[`x-codex-${name}-used-percent`] = String(window.used_percent);
    headers[`x-codex-${name}-window-minutes`] = String(window.window_minutes);
    headers[`x-codex-${name}-reset-at`] = String(window.resets_at);
  }
  return headers;
}

async function stream(res, name, index, reply) {
  const usage = reply.usage === null ? null : { ...DEFAULT_USAGE, ...reply.usage };
  res.writeHead(200, { 'content-type': 'text/event-stream', ...rateHeaders({ ...DEFAULT_RATE, ...reply.rate }) });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const id = `resp_${name}_${index}`;
  const call = { call_id: `call_${name}_${index}`, status: 'completed' };
  let item = {
    type: 'message', id: `msg_${name}_${index}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: reply.text ?? '', annotations: [] }],
  };
  if (reply.js !== undefined) item = { type: 'custom_tool_call', id: `ctc_${name}_${index}`, name: 'exec', input: reply.js, ...call };
  if (reply.tool !== undefined) {
    item = { type: 'function_call', id: `fc_${name}_${index}`, namespace: 'mcp__codex_soma', name: reply.tool, arguments: JSON.stringify(reply.args), ...call };
  }
  send('response.created', { response: { id } });
  send('response.output_item.done', { output_index: 0, item });
  if (reply.lasts) await new Promise((resolve) => { setTimeout(resolve, reply.lasts); });
  send('response.completed', {
    response: {
      id,
      usage: usage && {
        input_tokens: usage.input, input_tokens_details: { cached_tokens: usage.cached },
        output_tokens: usage.output, output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: usage.input + usage.output,
      },
    },
  });
  res.end();
}

/** Starts the server on a free port of 127.0.0.1. */
export async function startProvider() {
  const scripts = new Map();
  const seen = new Map();

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      const name = req.url.match(/^\/([^/]+)\/v1\/responses$/)?.[1];
      const script = scripts.get(name);
      if (req.method !== 'POST' || script === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'zstd') raw = zlib.zstdDecompressSync(raw);
      const body = JSON.parse(raw);
      const index = seen.get(name).push({ at: Date.now(), body }) - 1;
      const reply = (typeof script === 'function' ? script(body, index) : script[index])
        ?? { text: `fake-provider: no reply scripted for request ${index} of ${name}` };
      if (reply.hang) return;
      if (reply.delay) await new Promise((resolve) => { setTimeout(resolve, reply.delay); });
      if (reply.status) {
        res.writeHead(reply.status, { 'content-type': 'application/json', ...rateHeaders({ ...reply.rate }) });
        res.end(JSON.stringify(reply.body ?? {}));
        return;
      }
      stream(res, name, index, reply);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  return {
    port,
    /** Sets the replies for `name` and forgets the requests it has seen. */
    script(name, replies) {
      scripts.set(name, replies);
      seen.set(name, []);
    },
    /** The flags that send Codex here instead of to OpenAI. `to` is another port, for a server that isn't there. */
    flags(name, { to = port } = {}) {
      return [
        '-c', `model_providers.fake={name="fake",base_url="http://127.0.0.1:${to}/${name}/v1",wire_api="responses"}`,
        '-c', 'model_provider="fake"',
      ];
    },
    requests: (name) => (seen.get(name) ?? []).map(({ body }) => body),
    requestTimes: (name) => (seen.get(name) ?? []).map(({ at }) => at),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
    },
  };
}

// ------------------------------------------------------------------------------------------------------ reading requests

/** What the tools printed, as the model sees it in this request: one string per finished call. */
export function toolOutputs(body) {
  return (body?.input ?? []).filter((item) => String(item.type).endsWith('_output')).map((item) => (
    typeof item.output === 'string' ? item.output : item.output.map((part) => part.text ?? '').join('')
  ).replace(/^(Script completed\n)?Wall time:? [\d.]+ seconds\nOutput:\n?/, ''));
}

/** The names of the bus tools that are described in this request, or null when only the server's name is there. */
export const offeredTools = (body) => toolGroups(body).mcp__codex_soma ?? null;
/** All tools in a request, as {group: [name]}. */
export function toolGroups(body) {
  const groups = body.input.filter((item) => item.type === 'additional_tools').flatMap((item) => item.tools);
  return Object.fromEntries(groups.map(({ name, tools }) => [name, tools.map((tool) => tool.name)]));
}

/** The tools that a script of the model can call. Codex declares each of them in the text about its `exec` tool. */
export const scriptTools = (body) => {
  const text = JSON.stringify(body.input.filter((item) => item.type === 'additional_tools'));
  return [...new Set([...text.matchAll(/declare const tools: \{ ?(\w+)\(/g)].map((match) => match[1]))].sort();
};
