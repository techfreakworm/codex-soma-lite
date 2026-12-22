# Codex CLI 0.174.0: capability probe for codex-soma-lite

Probed 2026-12-22 on macOS (Darwin 27.2, arm64), using `codex-cli 0.174.0` from the Homebrew cask at `/opt/homebrew/bin/codex` (a native Mach-O binary, signed in with ChatGPT). The cask also ships `codex-exec-server`, `codex-code-mode-host` and a bundled `rg`. `<scratch>/` stands for a throwaway folder outside the repository, with the probe repo, a worktree, a stub MCP server, hooks and logs.

Each claim carries one of three tags:
- **VERIFIED**: I ran it; the command and a trimmed output are quoted.
- **DOCUMENTED**: from `--help` text, the binary's own JSON-Schema/strings, or the official docs. The docs pages at `developers.openai.com/codex/*` now 308-redirect to `learn.chatgpt.com/docs/*`.
- **INFERRED**: my reasoning, not tested.

### Live-run ledger (cost)

Every live run used `gpt-6-luna` at `model_reasoning_effort="low"` (VERIFIED in the rollouts). I picked it from its catalog description, "Fast and affordable"; the catalog carries no prices. The cap was 5 live runs. I counted sessions, so this is 5 sessions but 10 model turns.

| # | What | Turns | Tokens (total / of which cached input) |
|---|------|------:|------|
| 1 | `codex exec` in the worktree: MCP, commit, push, merge, curl, hooks, notify | 1 | 209,521 / 189,006 |
| 2 | `codex exec resume` with `approval_policy=never` (MCP call refused, model stopped) | 1 | 57,348 |
| 3 | `codex exec resume` with writable-roots fix, MCP approve mode, 71 s blocking tool | 1 | 175,709 |
| 4 | TUI in tmux via `--remote unix://…`: send-keys, typing mid-turn, `codex queue` ×3 | 5 | 198,043 |
| 5 | Same thread over app-server JSON-RPC: `turn/start` + `turn/steer`, then `turn/interrupt` | 2 | 100,197 |

Output tokens across all runs came to about 1.6k; the bulk is the ~25k-token prompt re-sent (and cached) on every model request.

One request I did not intend went out: an exit-code test with `-c model_reasoning_effort="bogus"` reached the API and got HTTP 400 before any inference. It was addressed to the default model, gpt-6.3-astra. Its rollout records `token_count.info: null`, so zero tokens were used.

### What codex writes to its own home (read this before you probe)

Codex changes `~/.codex/config.toml` by itself, so probes belong in a scratch `CODEX_HOME`:

1. An app-server `thread/start` with `sandbox:"workspace-write"` in an untrusted repo saves `trust_level = "trusted"` for it. VERIFIED in a scratch home as well. It doesn't when the repo is already trusted in memory through `-c projects={…}`, and `codex exec -s workspace-write` doesn't either.
2. The TUI counts how often it has shown a startup tip (`[tui.model_availability_nux]`).

Other expected writes: `sessions/…/rollout-*.jsonl`, the sqlite state, `session_index.jsonl`, `version.json` (update check), `models_cache.json`, `tui-thread-reference-capabilities/<thread>`, `tmp/`, and an empty `app-server-control/app-server-startup.lock`.

### Corrections from offline probes (same day)

After the live runs I ran the real `codex` binary against a fake model server on localhost with a scratch `CODEX_HOME`: no login, no quota. "VERIFIED offline" means seen that way. It settled most open points and showed that some conclusions from the live runs were wrong. The text below is corrected in place; the main changes are:

| topic | now |
|---|---|
| Blocking tool calls | not free: after about 31 s the model polls (Q4, Q11) |
| Writable roots | list the lead's own ref files, not the shared `soma` folder (Q5) |
| Trust and rules | leads work untrusted. Trust also starts MCP servers the repo defines, and user-level `allow` rules leave the sandbox (Q8) |
| Our own tools | hidden behind a search unless their server is listed in `features.code_mode.direct_only_tool_namespaces` (Q4) |
| Codex's own git | codex runs `git status` in the worktree outside its sandbox, at the start and at every resume (Q5) |
| Bus startup | a slow or broken bus is skipped silently unless `required=true`; then Codex waits, or exits 1 before any model request |
| Sub-agents | `-c agents.enabled=false` removes them; `--disable multi_agent` does not |
| Connectors | leads are offered Gmail, Drive and Calendar tools by default (seen in live run 1), and the rendered prompt lists computer use too; `--disable apps --disable plugins` removes all of them from the rendered prompt |
| Stopping codex | SIGINT cleans up the running command; SIGTERM and SIGKILL orphan it |
| Network loss | codex had not given up after 75 s; with `--disable unbounded_connection_retries` it fails after 24 s |

---

## Q1. Modes, flags, exit codes, approvals in exec

**Subcommands (DOCUMENTED, `codex --help`):** `agents`, `exec` (alias `e`), `review`, `login`, `logout`, `mcp`, `plugin`, `app-server` [experimental], `remote-control`, `app`, `completion`, `update`, `doctor`, `sandbox`, `debug`, `apply`, `resume`, `queue`, `archive`, `delete`, `unarchive`, `fork`, `cloud`, `exec-server`, `features`, `migrate-rollouts`, `migrate-nfs-db`. There is also a hidden `execpolicy check`.

**`codex mcp-server` no longer exists.**
- VERIFIED: `codex mcp-server --help` falls through to the top-level help, because "mcp-server" is parsed as the TUI `[PROMPT]`.
- The binary has no `mcp-server` or `codex-reply` strings. `app-server` is the programmatic interface now.

**`codex [PROMPT]` (TUI) flags (DOCUMENTED):**
- Config: `-c key=value` (value parsed as TOML), `--enable/--disable <feature>`, `--strict-config`, `-p/--profile <name>` (layers `$CODEX_HOME/<name>.config.toml`; the old `[profiles.x]` tables are no longer read).
- Model and policy:
  - `-m`, `-s read-only|workspace-write|danger-full-access`.
  - `-a on-request|never`; `untrusted` is retired in the docs but still in the app-server enum.
  - `--approve-for-me`: routes approvals to the auto-reviewer.
  - `--dangerously-bypass-approvals-and-sandbox` and `--dangerously-bypass-hook-trust`.
- Workspace: `-C/--cd`, `--add-dir <DIR>` (extra writable root), `--worktree` (Codex-managed worktree), `--search`.
- TUI and connection: `--remote ws://|wss://|unix://[PATH]`, `--remote-auth-token-env`, `--no-alt-screen`, `--no-daemon`, `-i/--image`, `--oss`, `--local-provider`, `--cloud`, `--env`.
- The TUI appears to auto-start a shared background app-server daemon: feature `daemon_auto_start` is stable and on, and `--no-daemon` opts out (INFERRED; I always passed `--no-daemon` or `--remote`).

**`codex exec [PROMPT]` flags (DOCUMENTED):**
- Shared with the TUI: `-c`, `--enable/--disable`, `--remote`, `--strict-config`, `-i`, `-m`, `--oss`, `-p`, `-s`, `--approve-for-me`, both `--dangerously-*` flags, `-C`, `--worktree`, `--add-dir`.
- Exec only:
  - `--skip-git-repo-check`.
  - `--trust`: persists project trust into config.toml.
  - `--ephemeral`: no rollout written.
  - `--ignore-user-config`: skips `$CODEX_HOME/config.toml`; auth still works.
  - `--ignore-rules`.
  - `--output-schema FILE`, `--color`, `--json` (JSONL on stdout), `-o/--output-last-message FILE`, `--thread-source`, `--cyber-access-program`.
- Not available on exec: `-a`, `--search`, `--no-alt-screen`, `--no-daemon`.
- Subcommands: `resume`, `fork`, `review`.
- The prompt can be `-` or stdin. "If stdin is piped and a prompt is also provided, stdin is appended as a `<stdin>` block."

**`codex exec resume [SESSION_ID|thread-name] [PROMPT]` (DOCUMENTED):**
- Accepts: `-c`, `--last`, `--all`, `--enable/--disable`, `-i`, `--remote`, `--strict-config`, `-m`, `--dangerously-*`, `--worktree`, `--skip-git-repo-check`, `--trust`, `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, `--output-schema`, `--json`, `-o`.
- Not accepted after `resume`: `-s`, `-C`, `--add-dir`, `-p`. The docs say to put those before `resume`.
- `codex resume` (TUI) is a picker by default. It also takes `--last`, `--all`, `--include-non-interactive` and all the TUI flags. `codex fork` mirrors it.

**`codex queue --thread <uuid|name> --message <text> [--resume] [--remote ADDR] [-C DIR]` (DOCUMENTED; behavior VERIFIED in Q11).** It queues a message for an existing session. `--resume` "tries to resume the thread on the local daemon or selected --remote server".

**`codex app-server [--listen stdio://|unix://|unix://PATH|ws://IP:PORT|off]` (DOCUMENTED):**
- Subcommands:
  - `daemon {bootstrap,start,restart,update,enable-remote-control,disable-remote-control,stop,version}`
  - `proxy --sock PATH`
  - `generate-ts`, `generate-json-schema --out DIR`
- WebSocket auth flags: `--ws-auth capability-token|signed-bearer-token`, among others.
- `codex app-server generate-json-schema --out DIR` emits 37 top-level JSON files plus `v1/` and `v2/`. Counted by me: 110 client methods, 87 notifications, 10 server-to-client requests.

**Other subcommands (DOCUMENTED):**
- `mcp {list,get,add,remove,login,logout}`.
- `features {list,enable,disable}`. Note that `enable`/`disable` WRITE config.toml; use `--enable` or `-c features.x=` instead.
- `login [status] [--with-api-key|--with-access-token|--device-auth]`.
- `doctor [--json --summary --network-only]`.
- `sandbox -P <:read-only|:workspace|:danger-full-access> [--log-denials] -- CMD`.
- `debug {models, prompt-input, app-server send-message-v2}`.
- `execpolicy check --rules FILE [--resolve-host-executables] -- CMD…`.

**Exit codes (VERIFIED):**

| Case | Exit | stderr (trimmed) |
|---|---:|---|
| success (runs 1–3) | 0 | — |
| unknown flag `codex exec --bogus-flag x` | 2 | clap usage |
| outside a git repo, no `--skip-git-repo-check` | 1 | `Not inside a trusted directory and --skip-git-repo-check was not specified.` |
| `--strict-config -c totally_unknown_key=1` | 1 | `unknown configuration field \`totally_unknown_key\` in -c/--config override` |
| API rejects request (bad effort) | 1 | `ERROR: {"type":"error",…"status": 400}` |

Exit 0 does NOT mean the task worked. In run 1 every step failed or was blocked and exec still exited 0. Judge success from the final message or the bus report.

**What exec does when an approval is needed (VERIFIED, run 1, `approval_policy="on-request"`).** stderr:
```
WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and
immediately rejects approval requests it receives. …pass `--config 'approvals_reviewer="auto_review"'`
… or `--config 'approval_policy="never"'` to `codex exec resume`.
ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\"approval request failed\")" }
```
- The model's sandbox-escalation request for `git commit` was rejected.
- An MCP call failed with `"MCP tool call cancelled: interactive approval is unavailable in exec mode"`.
- Under `approval_policy="never"` (run 2) the MCP call failed instead with `"MCP tool call requires approval, but approval policy is never"`.

**Exec defaults (VERIFIED from the human-readable exec header in the 400 run):**
```
model: gpt-6.3-astra   provider: openai   approval: on-request   sandbox: read-only   session id: 019a0000-…
```
The default effort is the model's `default_reasoning_level` (`low` for gpt-6.3-astra in the catalog; DOCUMENTED).

## Q2. Resume, and learning the session/thread id

The id is a UUIDv7-style string, e.g. `019a0000-0000-7000-8000-000000000001`. For these top-level threads "session id" and "thread id" were the same value; the app-server reports `id` and `sessionId` separately, so forks and subagents may differ (INFERRED). It is available from all of these, each VERIFIED:
- **`--json` first event:** `{"type":"thread.started","thread_id":"019a0000-0000-7000-8000-000000000001"}`
- **Rollout filename:** `~/.codex/sessions/2026/12/22/rollout-2026-12-22T10-00-00-019a0000-0000-7000-8000-000000000001.jsonl`. The pattern is `sessions/YYYY/MM/DD/rollout-<local start time>-<thread_id>.jsonl`, so mapping id to file is a glob on `*-<id>.jsonl`.
- **Every hook payload:** `session_id` and `transcript_path` (the absolute rollout path). PostModelRequest also carries `thread_id` and `turn_id`.
- **notify payload:** `thread-id` and `turn-id`.
- **Human exec header:** `session id: …`.

How resume behaves, all VERIFIED:
- `codex exec resume <id> "<prompt>"` appends to the same rollout file; the file held all 3 turns.
- SessionStart hooks report `source:"resume"`, versus `"startup"` for a new run.
- The MCP servers are restarted: a new pid in `mcp_server.log`.

**Resume accepts new `-c` overrides (VERIFIED, runs 2 and 3).** These all took effect on `exec resume` with no extra flags:
- `-c approval_policy="never"`: the error text changed to "…approval policy is never".
- `-c sandbox_workspace_write.writable_roots=[…]`: the commit succeeded.
- A redefined `-c mcp_servers.probe={…,default_tools_approval_mode="approve"}`: the MCP call succeeded.
- All the `-c hooks.*` (they fired).

`-m gpt-6-luna` was re-passed with the same value, so I did not test switching models on resume. The `--remote` help says "Explicit --model and -c model_reasoning_effort overrides update the remote thread for this turn and subsequent turns" (DOCUMENTED).

What persists across resume:
- Session flags (`-c`) are NOT persisted with the thread. MCP servers, hooks and notify must be re-passed on every resume (INFERRED; they are CLI-scoped layers).
- Sandbox mode IS saved with the thread. VERIFIED: runs 2 and 3 passed no `-s`, yet the rollout `turn_context` shows `sandbox_policy.type: "workspace-write"` with the new `writable_roots` merged in.
- Approval policy is saved too, going by the exec warning ("for this and future turns"; DOCUMENTED). I passed it explicitly every time.

**Gotcha (VERIFIED):** `exec resume` validates the *current directory*. Launched from a non-git dir it exited 1 in 0.2 s with "Not inside a trusted directory and --skip-git-repo-check was not specified", before any model call. Run resumes from the worktree, or pass `--skip-git-repo-check`.

## Q3. config.toml keys and `-c` syntax

`-c key=value` parses the value as TOML. If that fails, the raw string is used. Dotted paths are split naively on `.` and **quotes are kept literally** (VERIFIED). As a result:
- `-c 'projects."/abs/path".trust_level="trusted"'` silently creates a key named `"\"/abs/path\""` and does nothing. Confirmed with app-server `config/read`: the project layer stayed disabled.
- **Use an inline table instead:** `-c 'projects={"/abs/repo"={trust_level="trusted"}}'`. This is VERIFIED to merge with the user's `projects` table and to enable the project `.codex/` layer.
- The same rule applies to any key that contains dots or slashes, e.g. `hooks.state`.

Keys relevant to us:

| Key | Values / default | Evidence |
|---|---|---|
| `model` | catalog slug; default `gpt-6.3-astra` | VERIFIED (exec header) |
| `model_reasoning_effort` | per-model catalog: `low medium high xhigh max [ultra]`; API accepts `none minimal low medium high xhigh max` | VERIFIED (`debug models`, 400 msg) |
| `approval_policy` | `on-request`, `never`, `{granular={sandbox_approval,rules,mcp_elicitations,request_permissions,skill_approval}}` | DOCUMENTED (schema `AskForApproval`) |
| `approvals_reviewer` | `user` (CLI default) or `auto_review` | VERIFIED value `user` in turn_context; DOCUMENTED |
| `sandbox_mode` | `read-only` (exec default), `workspace-write`, `danger-full-access` | VERIFIED |
| `sandbox_workspace_write.{writable_roots,network_access,exclude_tmpdir_env_var,exclude_slash_tmp}` | network default false; tmp and TMPDIR writable by default | VERIFIED (turn_context `sandbox_policy`) |
| `mcp_servers.<n>.{command,args,env,env_vars,cwd,enabled,required,startup_timeout_sec,tool_timeout_sec,enabled_tools,disabled_tools,default_tools_approval_mode,tools.<t>.approval_mode,supports_parallel_tool_calls,startup_readiness,…}` | startup timeout 10 s and tool timeout 60 s (docs); approval modes `auto\|prompt\|writes\|approve` | DOCUMENTED; `codex mcp get` VERIFIED |
| `notify` | argv array; payload JSON appended as last arg | VERIFIED |
| `hooks.<Event>` (inline hooks) and `hooks.state` (trust and enable) | see Q7 | VERIFIED |
| `shell_environment_policy.{inherit=all\|core\|none,ignore_default_excludes,filters,set,…}` | — | DOCUMENTED |
| `project_doc_max_bytes` (default 32 KiB), `project_doc_fallback_filenames` | — | VERIFIED behavior (Q6) |
| `developer_instructions` (string), `model_instructions_file` (path; replaces the base prompt) | — | VERIFIED (Q6) |
| `projects."<root>".trust_level` | `trusted`/`untrusted`; the root is the **main checkout** for a linked worktree | VERIFIED (`config/read` disabledReason: "add …/repo as a trusted project") |
| `features.<name>` (`--enable/--disable`) | `codex features list` | VERIFIED |
| `history.persistence`, `check_for_update_on_startup` | accepted by `--strict-config`; effect not tested | VERIFIED as valid keys |
| `tui.*` | — | DOCUMENTED (strings, docs) |
| `-p NAME` profile = `$CODEX_HOME/NAME.config.toml` | needs a file in `~/.codex` | DOCUMENTED |

**Free validator (VERIFIED):** `codex app-server --strict-config --print-startup-config -c …` exits 0 when every key is known and 1 on an unknown one, without starting a server or a thread.

Precedence (DOCUMENTED, and VERIFIED via `config/read includeLayers`): the layers listed were `sessionFlags` > `project` (`<repo>/.codex/`, trusted only) > `user` (`~/.codex/config.toml`) > `system` (`/etc/codex/config.toml`).

**A whole stdio MCP server in one flag (VERIFIED with `codex mcp get probe` and in runs 1–3):**
```sh
codex exec … \
  -c 'mcp_servers.soma={command="/abs/node",args=["/abs/soma-bus.mjs"],env={SOMA_LEAD_ID="t1",SOMA_STATE_DIR="/abs/state"},startup_timeout_sec=20,tool_timeout_sec=3600,default_tools_approval_mode="approve"}'
# codex mcp get probe →  enabled: true  transport: stdio  command: …/node  args: …/stub.mjs
#                         env: PROBE_STATE_DIR=*****, SOMA_LEAD_ID=*****  startup_timeout_sec: 20  tool_timeout_sec: 120
```
To switch off one of the user's own servers for a lead, use `-c mcp_servers.<name>.enabled=false` (VERIFIED accepted). Alternatively `--ignore-user-config` drops the whole user config.toml (VERIFIED offline, see Q6).

## Q4. MCP under exec

- **exec loads MCP servers: VERIFIED.** On every run the stub logged `server/discover`, `initialize`, `notifications/initialized` and `tools/list`, with process cwd = the worktree.
- **MCP server processes are NOT sandboxed: VERIFIED.**
  - Live run 3 (`--sandbox workspace-write`): the `report` tool appended to `<scratch>/state/reports.jsonl`, outside the workspace. The result was `{"ok":true,"writeErr":null,"startupWriteErr":null,…}`.
  - The same shell write from a sandboxed command failed with `Operation not permitted`.
  - The server env has no `CODEX_SANDBOX`, whereas sandboxed commands get `CODEX_SANDBOX=seatbelt`.
  - Repeated for free over app-server `mcpServer/tool/call`, for an untrusted AND a trusted project: both writes succeeded.
  - The `--trust` wording ("…including MCP commands outside the sandbox") concerns *project-defined* servers in `<repo>/.codex/config.toml`, which untrusted projects skip (DOCUMENTED).
- **MCP server env is cleared to a short allowlist: VERIFIED.** See Q4b for what gets through and how to pass more.
- **What the model is offered (VERIFIED offline, gpt-6-luna).** By default the first request only says "Deferred tool namespaces: - mcp__<server>", and the model has to look the tools up from a script. It is also offered `request_user_input`, `request_user_input_async` and `clock.sleep`, although nobody answers under `exec`. With `-c 'features.code_mode.direct_only_tool_namespaces=["mcp__<server>"]'`, `-c tools.experimental_request_user_input.enabled=false` and `--disable sleep_tool` it gets exactly `exec`, `wait` and the server's tools, each with its schema.
- **Approval: MCP tool calls require approval by default, for a server whose tools carry no annotations. VERIFIED.**
  - on-request in exec: `"MCP tool call cancelled: interactive approval is unavailable in exec mode"` (run 1).
  - never: `"MCP tool call requires approval, but approval policy is never"` (run 2).
  - **Fix (VERIFIED, run 3):** `default_tools_approval_mode="approve"` on the server; there is also a per-tool `tools.<name>.approval_mode` (DOCUMENTED).
  - The approval path also fires the `PermissionRequest` hook: `tool_name:"mcp__probe__report"`.
- **Long tool calls: VERIFIED.** With `tool_timeout_sec=120`, `wait_for_answer` blocked 71 s, past the 60 s default (DOCUMENTED), and returned:
  ```
  {"type":"mcp_tool_call","server":"probe","tool":"wait_for_answer","arguments":{"question":"Which color should I use?","timeout_s":100},
   "result":{"content":[{"type":"text","text":"{\"answer\":\"teal\",\"waited_s\":71}"}]},"status":"completed"}
  ```
  Startup timeout default is 10 s (DOCUMENTED). I did not observe the 60 s default actually firing.
  **Waiting is not free (corrected).** Codex hands a running tool call back to the model after about 31 s, and the model then polls with `wait`. This 71 s wait took 2 extra model requests of about 29k input tokens each.
- **Codex as an MCP server:** gone in 0.174 (Q1). The replacement is `codex app-server`: JSON-RPC over stdio, WebSocket, or WebSocket-over-UDS.

## Q4b. Environment and parent process of a stdio MCP server

Method (no quota used): a scratch `CODEX_HOME` plus a model provider pointed at a closed localhost port. Codex started the MCP servers for real, but no request reached OpenAI. Codex ran inside tmux with `CODEX_SOMA_HOME`, `FOO_BAR`, `SSH_AUTH_SOCK`, `PROBE_FAKE_TOKEN`, `LC_ALL` and `TZ` exported, and the stub logged variable names only. The same trick would let codex-soma-lite test its launch wiring without spending quota. Everything here is VERIFIED unless tagged.

**The env is cleared to an allowlist.** With no env settings, the server saw exactly:
```
HOME LANG LC_ALL LOGNAME PATH SHELL TERM TMPDIR TZ USER __CF_USER_TEXT_ENCODING
```
`TMUX`, `TMUX_PANE`, `CODEX_SOMA_HOME`, `CODEX_HOME`, `FOO_BAR` and `SSH_AUTH_SOCK` did **not** reach it.

**Two ways to pass variables, which can be combined:**
- `env_vars=["NAME",…]` forwards variables by name from the codex process that spawns the server. Unset names are skipped silently, and secret-looking names are forwarded too. Entries can also be `{name, source}` tables (DOCUMENTED, not tested).
- `env={K="v"}` sets literal values. `$VAR` is not expanded. If a name is in both, `env` wins.
```sh
-c 'mcp_servers.soma={command="/abs/node",args=["/abs/bus.mjs"],env={SOMA_LEAD_ID="t1"},env_vars=["TMUX","TMUX_PANE","CODEX_SOMA_HOME"],default_tools_approval_mode="approve"}'
```

**`process.ppid` is the codex process itself**, both under `codex exec` (ppid 54951, codex pid 54951) and under `codex app-server`. A wrapper command such as `npx` or `sh -c` would sit in between (INFERRED), so launch node directly.

**What this means for the lease and wake path:**
- With one `codex exec` per turn, the codex pid and the server are new on every turn. Key the lease on the lead id and treat ppid as a liveness hint.
- Killing codex with SIGKILL did not kill the server. It got stdin EOF and its ppid became 1. On app-server shutdown it got SIGTERM. The bus should release its lease and exit on either.
- One app-server started **one** server process for two threads with the same MCP config (`mcp_connection_sharing` is on by default). In that setup the env and ppid describe the app-server, not a lead, so run one app-server per lead.
- A TUI on the default shared daemon forwards the daemon's `TMUX_PANE`, not its own pane's. VERIFIED offline: two TUIs both reported the first one's pane. With `codex --no-daemon` each reported its own.

## Q5. macOS sandbox, git worktree commit, signing, network (live and free)

The setup is the soma shape:
- Main repo `…/repo` (origin = local bare repo `…/remote.git`).
- `git worktree add -b soma/probe1 …/wt/lead1`; its `.git` file says `gitdir: …/repo/.git/worktrees/lead1`.
- A global git config that signs with a key file (`gpg.format=ssh`, `commit.gpgsign=true`, no ssh-agent) is inherited.

**Without a fix the commit fails: VERIFIED live** (run 1, `codex exec -C <wt> -s workspace-write`; the agent reported):
```
2. Commit failed: index lock write was not permitted; escalation request was rejected.
```
The free reproduction matches:
```
codex sandbox --permission-profile :workspace -C <wt> -- bash -c 'git add … && git commit …'
fatal: Unable to create '…/repo/.git/worktrees/lead1/index.lock': Operation not permitted
```
The turn's permission profile (rollout `turn_context`, VERIFIED) is:
- `read /` (root)
- `write <wt>`, `write /tmp`, `write $TMPDIR`
- `read <wt>/.git`, `<wt>/.agents`, `<wt>/.codex`, `<wt>/.aws` (read-only carve-outs inside the writable root)

The worktree's real gitdir sits in the main repo, outside every writable root.

**Minimal fix.** I built a writable-roots matrix for free with app-server `command/exec` and the `{type:"workspaceWrite", writableRoots:[…]}` policy (the same `SandboxPolicy` type the turns use). Each row was VERIFIED:

| writableRoots added | commit |
|---|---|
| none | ✗ `index.lock` denied |
| `<main>/.git` | ✗ the worktree's own gitdir `<main>/.git/worktrees/<wt>` stays carved out read-only |
| `<main>` | ✗ (`<main>/.git` is carved out) |
| `<main>/.git/worktrees/<wt>` only | ✗ `git add`: "unable to create temporary file" (objects) |
| `.git/worktrees` + `objects` + `refs` + `logs` | ✗ (`worktrees/<wt>` itself still carved out) |
| **`<main>/.git/worktrees/<wt>`, `<main>/.git/objects`, `<main>/.git/refs/heads/soma`, `<main>/.git/logs/refs/heads/soma`** | **✓ signed (`%G?` = G); `<main>/.git/hooks` stays unwritable** (also ✓ with unscoped `refs` and `logs`) |
| `<main>/.git` + `worktrees/<wt>` + `objects` + `refs` + `logs` | ✓, and no packed-refs warning |

**Live confirmation (VERIFIED, run 3).** On `codex exec resume`, adding `-c 'sandbox_workspace_write.writable_roots=["<main>/.git/worktrees/lead1","<main>/.git/objects","<main>/.git/refs/heads/soma","<main>/.git/logs/refs/heads/soma"]'` gave:
```
error: Unable to create '…/repo/.git/packed-refs.lock': Operation not permitted     ← harmless warning
[soma/probe1 <sha>] probe: hello
<sha> G probe: hello                                                                ← signed inside the sandbox
```
- Trade-off: these roots lift a read-only protection Codex applies on purpose, and every lead can then write the shared object store.
- **Use narrower roots than the bold row (corrected).** With the shared `refs/heads/soma` folder writable, a lead moved another lead's branch. Listing only `refs/heads/soma/<id>`, `refs/heads/soma/<id>.lock` and `logs/refs/heads/soma/<id>` still commits, and denies every other branch (VERIFIED offline).
- `--add-dir` should be equivalent for a fresh `exec` ("Additional directories that should be writable", DOCUMENTED). It is not accepted after `resume`, so use `-c` there.
- **Signing works in the sandbox (VERIFIED).** `ssh-keygen -Y sign` only needs to read the key file, and no agent is used here. With an agent or a password manager, recheck: unix-socket access is sandboxed (`codex sandbox --allow-unix-socket` exists, DOCUMENTED).
- **How `codex sandbox` ends (VERIFIED offline).** The command's exit code comes through, and a signal that kills the command arrives as 128 + n (137 for SIGKILL). If `codex sandbox` itself is killed, there is no exit code, only the signal. Its command then lives on unless its process group is killed as well.
- **What outlives codex (VERIFIED offline).** When a turn ends normally, codex ends the commands it started, also with `&` or `nohup`. A program that detaches itself (`setsid`) lives on. If the process that started codex in a terminal is killed, the terminal can take codex down with it (SIGHUP), but the running command lives on without a parent. Started in a session of its own, codex instead goes on until it next prints an event, and then panics with exit code 101, because nobody reads its output any more. After a SIGKILL and a resume, `turn.completed.usage` misses the killed turn's last request; `token_usage_record.thread_token_usage` in the rollout stays right.
- **Codex's own git calls (VERIFIED offline with a logging `git` on the PATH).** The codex process runs git in the worktree, outside its sandbox: `rev-parse`, `remote get-url`, `config --get-regexp`, and at the start and at every resume `git -c core.hooksPath=/dev/null -c core.fsmonitor=false status --porcelain=v2 --branch --no-ahead-behind --ignore-submodules=dirty`. Hooks and fsmonitor are off, but filters that the repository's settings name still run. So a lead must not be able to change where git finds those settings.
- **Single files are enough for commits (VERIFIED offline).** With only these writable in the worktree's git folder, `add`, `commit`, `commit -a`, `commit --amend`, `reset --soft`, `reset --hard`, `restore`, `mv` and `rm` work without a warning: `index`, `index.lock`, `HEAD.lock`, `logs/HEAD`, `COMMIT_EDITMSG`, `ORIG_HEAD(.lock)`, `AUTO_MERGE(.lock)`, `MERGE_MSG`, `CHERRY_PICK_HEAD(.lock)`, `REVERT_HEAD(.lock)`. `commondir`, `gitdir`, `config.worktree` and any new file are refused. What no longer works: `git commit <file>` (it needs a lock file with the process id in its name), rebase, and leaving the branch. The worktree's `.git` file is protected by codex itself, also in `codex sandbox`.
- **Network is off by default: VERIFIED.**
  - Live run 1: `curl: (6) Could not resolve host: example.com`.
  - The sandbox sets `CODEX_SANDBOX_NETWORK_DISABLED=1` and `CODEX_SANDBOX=seatbelt`, and the denial log shows `network-outbound /private/var/run/mDNSResponder`.
  - `git push` to a local bare repo outside the roots also fails in the sandbox.
- Writes outside the roots are denied, e.g. `…/state/x: Operation not permitted`. `$TMPDIR` is writable.

## Q6. AGENTS.md and per-invocation instruction injection

All of the following was VERIFIED for free via `codex debug prompt-input`, which renders the exact model-visible input. Setup: a probe git repo with `AGENTS.md` ("ROOT-RULE alpha"), `sub/AGENTS.md` ("SUB-RULE beta"), and cwd `sub/deeper`.
- The root→cwd chain is concatenated in a **user**-role message:
  ```
  # AGENTS.md instructions for …/agents/sub/deeper
  <INSTRUCTIONS>
  ROOT-RULE alpha
  SUB-RULE beta
  </INSTRUCTIONS>
  ```
- `sub/AGENTS.override.md` replaces `sub/AGENTS.md`: "ROOT-RULE alpha … OVERRIDE-RULE delta".
- `-c project_doc_fallback_filenames=["TEAM.md"]` picks up `TEAM.md` when `AGENTS.md` is absent.
- `-c project_doc_max_bytes=20` truncates the combined text to `ROOT-RULE alpha\n\n\nSUB-`. The default is 32 KiB (DOCUMENTED).
- Global `$CODEX_HOME/AGENTS.md` / `AGENTS.override.md` is read first (DOCUMENTED).

**Injection without touching the repo (VERIFIED):**
- `-c 'developer_instructions="…"'` appears as its own **developer** message, ahead of the AGENTS.md block.
- Multi-line text with quotes and backslashes survives a TOML literal string: `-c "developer_instructions='''…'''"`.
- `-c model_instructions_file="/abs/file"` **replaces the entire 18.5k-char base prompt** ("You are Codex…"). Do not use it for soma instructions.
- `--ignore-user-config` (VERIFIED offline) drops the user's MCP servers, notify, developer instructions and even trusted user hooks, whose trust is stored in `config.toml`. The global `AGENTS.md` still loads.

## Q7. notify and lifecycle hooks

**notify (VERIFIED in exec, the TUI, and a headless app-server turn).** `-c 'notify=["/abs/notify.sh","soma-notify"]'` produced argv `["soma-notify", <json>]`:
```json
{"type":"agent-turn-complete","thread-id":"019a0000-…","turn-id":"019a0000-…","cwd":"…/wt/lead1",
 "client":"codex_exec","input-messages":["Probe task. …"],"last-assistant-message":"1. MCP report failed: …"}
```
- `client` was `codex_exec` under exec and `codex-tui` for the TUI thread, including the headless turn after the TUI quit. A turn I started over JSON-RPC carried my client's own name.
- It fired once for each of the 9 completed turns and **not** for the interrupted one (VERIFIED). The Stop hook did not fire there either. `agent-turn-complete` is the only type (DOCUMENTED).
- A per-invocation `notify` replaces the one in the user's config.
- `notify` is ignored in project-local config (DOCUMENTED).

**Hooks exist and are stable (feature `hooks` is on).** The 14 events are: PreToolUse, PermissionRequest, PostToolUse, PreCompact, PostCompact, UserPromptSubmit, Stop, SubagentStart, SubagentStop, PreModelRequest, PostModelRequest, Interrupt, SessionStart, SessionEnd (DOCUMENTED; enum in the schema).
- Sources: `/etc/codex/hooks.json`, `$CODEX_HOME/hooks.json`, `<repo>/.codex/hooks.json` (trusted only), inline `[hooks]` in any config layer (**including `-c` session flags**), plugins, and managed `requirements.toml`.
- Handlers are `type="command"` or `"mcp_tool"`.

**Per-invocation hooks with per-invocation trust, and no `--dangerously-bypass-hook-trust` (VERIFIED with app-server `hooks/list`):**
```sh
-c 'hooks.PreToolUse=[{matcher="",hooks=[{type="command",command="/abs/node /abs/guard.mjs",timeout=10}]}]'
-c 'hooks.state={"/<session-flags>/config.toml:pre_tool_use:0:0"={trusted_hash="sha256:8209…"},
                 "<home>/.codex/hooks.json:stop:0:0"={enabled=false}}'
# hooks/list → sessionFlags preToolUse enabled=True trust=trusted ; user stop enabled=False
```
- Keys look like `<sourcePath>:<event_snake>:<groupIdx>:<handlerIdx>`. The hash is the hook's `currentHash` as reported by `hooks/list`; it is content-addressed and stable.
- Without the `hooks.state` entry, session-flag hooks show `trust=untrusted` (VERIFIED) and are skipped (DOCUMENTED: "must be reviewed and trusted before they run").
- Hooks in the user's own `hooks.json` stay `untrusted`, and don't run, until somebody has reviewed them. `hooks.state` can also switch them off for one invocation.
- `--dangerously-bypass-hook-trust` would run ALL enabled hooks, the user's own included.

**Live in exec (run 1, VERIFIED).** These fired, in order:
1. `SessionStart{source:"startup"}`
2. `UserPromptSubmit{prompt}`
3. `PostModelRequest{token_usage,…}` after every sampling request
4. `PreToolUse{tool_name:"Bash"|"mcp__probe__report", tool_input, tool_use_id}`
5. `PermissionRequest{tool_input.description:"May I write the requested file…"}`
6. `PostToolUse{tool_response}`
7. `Stop{stop_hook_active,last_assistant_message}`
8. `SessionEnd{reason:"other"}`

Every payload has `session_id`, `transcript_path`, `cwd` and `hook_event_name`. `model` is missing from SessionEnd, and `permission_mode` from SessionEnd and PostModelRequest. Under app-server, a `turn/steer` also fires `UserPromptSubmit` (VERIFIED via `hook/started` notifications). Hooks run **outside** the sandbox: mine wrote to the state dir (VERIFIED).

**Deny works (VERIFIED, run 1).** The hook printed
`{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}`, and Codex logged:
```
error=Command blocked by PreToolUse hook: soma-lite hook: merging is reserved for the operator. Command: gh pr merge 1
```
Further decisions (DOCUMENTED):
- Exit 2 plus stderr also blocks. A legacy `{"decision":"block","reason":…}` is accepted.
- PreToolUse `hookSpecificOutput.additionalContext` injects context without blocking.
- PermissionRequest `decision.behavior` = `allow|deny`.
- Stop `{"decision":"block","reason":…}` forces a continuation prompt.
- PreToolUse covers Bash, apply_patch and MCP tools, but not hosted tools such as web search.

## Q8. Command policy: execpolicy `.rules`

The format is Starlark `prefix_rule(pattern=[…], decision="allow"|"prompt"|"forbidden", justification=…, match=[…], not_match=[…])`. Precedence is forbidden > prompt > allow, and `allow` means "run outside the sandbox without prompting" (DOCUMENTED). Rules load from:
- `rules/` beside each active config layer: `~/.codex/rules/*.rules`, and `<repo>/.codex/rules/*.rules` when the project is trusted.
- Managed `requirements.toml` `[rules] prefix_rules` (strings `RequirementsExecPolicyToml`).

**There is no CLI flag or `-c` key that supplies a rules file** (no such key in the binary; `--rules` exists only on `execpolicy check`). The per-invocation route is VERIFIED:
1. Write `<worktree>/.codex/rules/soma.rules`.
2. Pass `-c 'projects={"<wt>"={trust_level="trusted"}}'`. Run 1 trusted only the worktree path; `config/read` showed that the main checkout path works too.

Live run 1:
```
ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message:
 "Rejected(\"`/bin/zsh -lc 'git push origin HEAD'` rejected: soma-lite: leads never push\")" }
```
The runtime parsed the `zsh -lc` wrapper. `codex execpolicy check` does **not**, so its answers don't always predict the runtime. Matching is on an argv prefix: in `execpolicy check`, forms with global options ahead of the verb did not match, and an absolute program path matched only with `--resolve-host-executables`. I did not test those forms at runtime.

Treat rules as a coarse first fence next to the PreToolUse hook (Q7) and the sandbox's default network-off (Q5).

**User-level rules are a hazard for leads (VERIFIED offline).** An `allow` rule in `$CODEX_HOME/rules/` runs its command outside the sandbox, even with `approval_policy="never"` and `--ignore-user-config`. `--ignore-rules` prevents that, and also drops our own `forbidden` rules.

## Q9. Transcripts and token accounting

**Rollout (VERIFIED, schema only).** One JSONL file per thread at `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local-ts>-<thread_id>.jsonl`; resumes append to it.
- Each line is `{"ordinal","timestamp","type","payload"}`.
- Line types seen:
  - `session_meta`: id, cwd, `runtime_workspace_roots`, cli_version, git{commit_hash,branch,repository_url}, base_instructions.
  - `turn_context`: model, effort, approval_policy, approvals_reviewer, sandbox_policy, permission_profile.
  - `world_state`, `event_msg` (task_started, thread_settings_applied, item_completed, token_count, task_complete{last_agent_message,duration_ms,time_to_first_token_ms}).
  - `response_item` (message, custom_tool_call(+_output), additional_tools).
  - **`token_usage_record`**.
- `session_meta.history_mode` is `paginated` in all three probe rollouts (VERIFIED). With `migrate-rollouts` and `thread_history_1.sqlite` present, the sqlite store may be becoming primary (INFERRED). The JSONL still held every turn and token record here.

**Where tokens live (VERIFIED):**
```
token_usage_record: {thread_id, turn_id, response_id, model,
   usage | turn_token_usage | thread_token_usage: {input_tokens, cached_input_tokens, cache_write_input_tokens,
                                                   output_tokens, reasoning_output_tokens, total_tokens}}
event_msg/token_count: {info:{total_token_usage{…same 6…}, last_token_usage{…}, model_context_window: 258400},
   rate_limits:{limit_id:"codex", primary:{used_percent:<n>, window_minutes:300, resets_at:<epoch>},
                secondary:{used_percent:<n>, window_minutes:10080, resets_at:<epoch>}, credits{…}, plan_type, …}}
```
- `rate_limits` arrives even when the request fails (`info:null` in the 400 run).
- **`codex exec --json` stream (VERIFIED):**
  - Events: `thread.started{thread_id}`, `turn.started`, `item.started`/`item.completed{item:{id,type,…}}`, and `turn.completed{usage:{input_tokens,cached_input_tokens,cache_write_input_tokens,output_tokens,reasoning_output_tokens}}`.
  - `turn.failed`, `item.updated` and `error` exist (DOCUMENTED, strings).
  - Item types: `agent_message{text}`, `command_execution{command,aggregated_output,exit_code,status}`, `mcp_tool_call{server,tool,arguments,result,error,status}`, `file_change`, `reasoning`, `web_search`, `todo_list`, `collab_tool_call`.
  - **Caveat 1:** `turn.completed.usage` is **thread-cumulative**. On resume, run 2 reported `input_tokens:265958`, which equals the thread total.
  - **One number per reply, however many commands (VERIFIED offline).** A reply of a code-mode model is one script. With eight `tools.exec_command` calls in it, `--json` had eight finished `command_execution` items and the rollout one `token_usage_record`. The record is written when the reply has ended. Codex starts a command as soon as the call has arrived, so commands can finish before that. For every finished item (`command_execution`, `mcp_tool_call`, `file_change`), also a failed one, the rollout has an `item_completed` line before the event is printed; there the names are `CommandExecution`, `McpToolCall` and `FileChange`. A meter can go by that, as long as it compares totals: more reported commands than lines means that codex no longer writes there.
  - **Caveat 2:** in run 1, the two blocked commands and the first (sandbox-denied) commit attempt never appeared as items. Use hooks or the rollout for an audit trail.
- **Real-time per request:** the PostModelRequest hook gives `token_usage{…, total_tokens}` and `response_id` for every sampling call. In run 1 each request carried 25.4k–26.7k input tokens: 28% cached on the first request, about 99% after that.
- **app-server:** `thread/tokenUsage/updated{threadId,turnId,tokenUsage{total,last}}`, `account/rateLimits/updated`, and on demand `account/rateLimits/read` (VERIFIED: `primary{usedPercent,windowDurationMins:300}`, `secondary{…10080}`).

## Q10. Models and effort

- `codex debug models` (VERIFIED) dumps the catalog. Its 13 slugs are:
  - **listed:** gpt-6.3-astra (priority 1, "most capable"), gpt-6.2-astra, gpt-6.2-sol ("fast, go-to"), gpt-6.1-terra, gpt-6.1-sol, gpt-6-astra, gpt-6-sol, gpt-6-luna ("Fast and affordable model for easier tasks"), gpt-5.6-luna.
  - **hidden:** gpt-reserve, gpt-5.6-sol, gpt-5.6-terra, codex-auto-review.
- All 13 use `tool_mode: code_mode_only`. The context window is 500k for gpt-6.2-sol, gpt-6.1-sol and gpt-6.1-terra, and 272k for the rest.
- The default is **gpt-6.3-astra**: VERIFIED from the exec header, and the prompt-input base instructions length matches astra's.
- For smoke tests use **`gpt-6-luna`**: it handled MCP, shell and 3-step prompts at `low` (VERIFIED). That it is the cheapest is INFERRED from its description, since the catalog has no prices.
- Effort is set with `-c model_reasoning_effort="low"`; exec has no effort flag. The TUI also has `/model`, and app-server takes `turn/start.effort`. Model is `-m` or `-c model=`.

## Q11. Waking / injecting input into a running lead

| Mechanism | Result | Evidence |
|---|---|---|
| (a) TUI in tmux + `send-keys -l '<text>'` then `send-keys Enter` | Submits reliably. Text + Enter **during** a turn becomes a **steer** into the running turn, not a queued message. Esc interrupts (on-screen hint "esc to interrupt"; not pressed). `/quit` + Enter exits cleanly. | VERIFIED: "› Also include the word STEER-2…" was shown mid-turn and the final answer was `DONE-1 STEER-2` in one turn |
| (a') `codex queue --remote unix://… --thread <id> --message …` | Idle thread loaded in a TUI: a new turn starts immediately. Busy thread: **queued** and runs after the current turn. TUI gone plus `--resume`: the turn runs **headless** on the server. Prints `Queued message <id> for thread <id>.` and exits 0. | VERIFIED: QUEUE-3 ran 1 s later; DONE-4 finished, then QUEUE-5; HEADLESS-6 arrived via notify |
| (b) `codex exec` then `codex exec resume <id> "<msg>"` | Deterministic one process per turn, with exit code, JSONL and new `-c` each time. No mid-turn injection. | VERIFIED (runs 1–3) |
| (c) `codex app-server` JSON-RPC | `thread/start`, `thread/resume`, `turn/start{model,effort,…}`, `turn/steer{expectedTurnId}`, `turn/interrupt`, `thread/inject_items`, `thread/loaded/list`. | VERIFIED over WebSocket/UDS: steer returned `{"turnId":…}` and the final text was `RPC-7 STEERED-8`; interrupt gave `turn/completed status:"interrupted" durationMs:6013` |
| (d) MCP tool that blocks until answered | Works up to `tool_timeout_sec`, but after about 31 s the model polls, and every poll is a model request. If the call starts with `// @exec: {"yield_time_ms": 1200000}` it does not. | VERIFIED: 71 s live with 2 extra requests; 960 s offline with the yield setting and none |

Transport notes:
- `--listen unix://PATH` speaks **WebSocket over UDS**. `curl --unix-socket … -H 'Upgrade: websocket'` returned `HTTP/1.1 101 Switching Protocols`.
- The path becomes a symlink into `/private/tmp/codex-daemon-<uid>/<hash>`.
- `codex app-server proxy --sock` did not talk to my non-daemon socket: initialize got no reply.
- A ~120-line zero-dependency node WebSocket client worked (probe `tools/as_ws_client.mjs`). Plain `--listen stdio://` works with newline-JSON and no `jsonrpc` field (VERIFIED).
- Not tested: `codex queue` through the default daemon, or into a thread created by `exec`.
- After the TUI quit and the headless turn ended, `thread/loaded/list` was `[]`, and `thread/resume` reloaded the thread.

**Recommendation:**
- **NEEDS_INPUT:**
  - Primary: the lead ends its turn and the answer arrives with `codex exec resume <id> "<answer>"`. That costs one request, needs no process while waiting and survives restarts.
  - A bus tool may wait briefly first (under 30 s, so it returns before Codex hands control back to the model).
- **"Budget nearly spent, wrap up":**
  - In exec mode there is no mid-turn channel apart from hooks. A PreToolUse/PostToolUse hook can read a per-lead nudge file and emit `additionalContext` (DOCUMENTED, not run live).
  - Otherwise stop the exec process with SIGINT and `exec resume` with a wrap-up prompt. SIGTERM and SIGKILL leave the lead's running command alive (VERIFIED offline).
  - With an app-server, use `turn/steer` (VERIFIED), which is precise.
- **Reviving a dead lead:** from the worktree, `codex exec resume <thread_id> --json <same -c flags> "<revival prompt>"`. VERIFIED after a normal exit, and offline after SIGINT, SIGTERM and SIGKILL in the middle of a command; the model sees that call as aborted. A second process on a live thread is refused with "already has an active writer" (VERIFIED offline).
- **Avoid** typing into a TUI with `send-keys` as the control channel. It works, but you parse screens, and the startup interstitials (Q12) and steer-vs-queue semantics make it fragile.

## Q12. Unattended-run blockers and environment

- **The TUI shows interstitials on a fresh start (VERIFIED; items 1–3 each need a keypress):**
  1. **Folder trust:** "Trust this folder? … Your trust decision will be saved. › 1. Trust and continue 2. Back to Agent Command Center". This appears even for an untrusted git repo, and Ctrl-C quits without saving (VERIFIED).
  2. **Update:** "Update available · 0.174.0 → 0.179.0 › 1. Update now (runs `brew upgrade --cask codex`) 2. Skip 3. Skip until next version". It appeared even with `--remote`.
  3. **Hooks review:** "Hooks need review: <n> hooks are new or changed… 1. Review hooks 2. Trust all and continue 3. Continue without trusting". It appears while `~/.codex/hooks.json` has hooks that nobody has reviewed.
  4. The startup model tip, which **writes** `tui.model_availability_nux` to config.toml.
- **Pre-empting them:**
  - Per-invocation trust: `-c 'projects={…}'` with inline tables.
  - Hooks: `hooks.state` trust or disable (Q7).
  - Update prompt: `-c check_for_update_on_startup=false`. The key is valid (VERIFIED with `--strict-config`); that it hides the prompt is INFERRED, because I avoided another TUI start.
  - The NUX write: no clean switch found. This is one more reason not to run leads as TUIs.
- **`codex exec` has no trust prompt or update prompt.**
  - It requires a git repo (or `--skip-git-repo-check`) and needs **no TTY**. VERIFIED: stdin was `/dev/null` and stdout a file.
  - With non-TTY stdin it prints "Reading additional input from stdin..." and reads stdin to EOF. Always launch with `</dev/null` so an inherited open pipe cannot hang it (the hang is INFERRED from the help text).
  - Runs fine in a **detached tmux** session on a private socket: runs 1–3 used `tmux -L codex_soma_probe new-session -d …`, with TERM=tmux-256color.
- **Auth and env (VERIFIED):** `env -i PATH=/opt/homebrew/bin:/usr/bin:/bin codex login status` reports "Logged in using ChatGPT", even without HOME, and likewise with only `CODEX_HOME`. Credentials are file-based in `$CODEX_HOME`. A scrubbed env does not break auth discovery; I did not do a live run in one. PATH must contain the tools the lead needs (git, node, gh). MCP servers get a minimal env (Q4b).
- **No login prompt** appeared in any run.

---

## Design implications for codex-soma-lite

The spec is `docs/plan.md`, and its §4.1 has the exact launch line. This table replaces the longer advice that stood here, parts of which the offline probes disproved.

| topic | recommendation | known limits |
|---|---|---|
| Lead launch | one `codex exec --json` per turn, then `exec resume` with the same flags, from a runner in tmux | no steering inside a turn |
| Report channel | stdio bus defined by `-c`, with `required=true` and `default_tools_approval_mode="approve"` | restarts every turn, so state lives on disk |
| Input injection | end the turn on a question and resume with the answer; add messages to bus replies | a lead that calls no tool hears nothing until its turn ends; `turn/steer` needs the app-server |
| Revival | `exec resume <thread_id>` from the worktree | stop leftover processes first |
| Token metering | rollout `token_usage_record` and `rate_limits` | `--json` usage is cumulative per thread |
| Command guard | sandbox, network off, own-branch roots, `--ignore-rules`, connectors and sub-agents off | rules and hooks are optional extras |
| Instruction injection | `-c developer_instructions` as a TOML basic string | pass it again on every resume |
| Trust and onboarding | leave leads untrusted | a repo's own `.codex/` then never loads, which is intended |
| Notifications | the runner sees every turn end itself; `notify` is a spare | `notify` stays silent on interrupted turns |

---

The probe scripts are not part of the repository. What matters from them lives on in `test/fixtures/` and `test/contract/`, which run the real binary against a scripted model.
