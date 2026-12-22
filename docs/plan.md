# codex-soma-lite: P0 plan and spec

Date: 2026-12-22. Tested against `codex-cli 0.174.0`, Node 24.14, git 2.56, tmux 3.6a, macOS arm64.
Inputs: `docs/research/codex-cli-0.174.md` (the "Codex report").

**Evidence tags.** Every claim about Codex carries one of these:

| tag | meaning |
|---|---|
| LIVE | seen in a real model run |
| OFFLINE | seen with the real `codex` binary but no model and no quota: against a fake model server on localhost with a scratch `CODEX_HOME`, or through Codex's own inspection commands |
| DOC | from help text, official docs or the binary's strings |
| GUESS | our own estimate or inference |
| **UNVERIFIED** | the first integration step must prove it (collected in §11.3) |

---

## 1. Summary and decisions

### 1.1 Summary

One operator queues work. A deterministic watchdog admits it, one Codex lead per task, each in its own tmux session and git worktree on branch `soma/<id>`. A small Node runner owns each lead's turn loop: it starts `codex exec`, and every later message is a `codex exec resume` on the same thread. Leads report through a zero-dependency stdio MCP bus. An orchestrator answers questions; the watchdog meters budgets, revives dead leads, checks finished work and records the result. Nothing pushes, merges or opens a PR in P0.

### 1.2 Decisions the operator must make

| # | question | options | recommendation | P0 proceeds with |
|---|---|---|---|---|
| a | Who may be the orchestrator? | Codex only; any session that mounts the bus | Any session, held by one lease | Headless Codex orchestrator, others may adopt |
| b | New code or a port of claude-soma-lite? | greenfield; port | Greenfield. Its protocols and lessons carry over; most of its code is Claude Code specific | Greenfield |
| c | How much may a lead do? | (1) sandbox, no network, own branch only, shared git object store; (2) same, but a separate clone per lead; (3) network on per repo | (1). Option 2 removes the shared store at the cost of an import step | Option 1, with web search and ChatGPT connectors off |
| d | When does a GitHub repo exist, and when do draft PRs turn on? | now; after the smoke run; never | After the smoke run passes | Local only, branch-only results |
| e | Default lead model and effort | gpt-6.3-astra high; gpt-6.2-sol; gpt-6-luna | gpt-6.3-astra at high. We have no cost data for it: only gpt-6-luna at low has been run | gpt-6.3-astra high for real work, gpt-6-luna low for smoke runs |
| f | May the runner install dependencies? (new) | never; one operator-written `setup` command per repo | Yes. A fresh worktree has no `node_modules`, and a lead has no network to install it | Key exists, empty by default |

On (f): `repos.<key>.setup` is an argv array from the config file only. It runs once per worktree, before turn 1 and outside the sandbox, on the base commit.

### 1.3 Fixed product decisions

| item | value | why |
|---|---|---|
| CLI | `codex-soma` (`bin/codex-soma.mjs`) | cannot be confused with the sibling's `soma` |
| State root | `CODEX_SOMA_HOME`, default `~/.codex-soma`, must be absolute | a relative root forks state per directory |
| tmux | socket `codex_soma` (`CODEX_SOMA_TMUX_SOCKET` overrides); sessions `lead-<id>`, `watchdog`, `orch` | other fleets live on other sockets |
| MCP server name | `codex_soma` | tools appear as `mcp__codex_soma__soma_*` |
| Branch | `soma/<id>` | ticket requirement. Admission refuses if the branch already exists and this row did not create it, because claude-soma-lite uses the same prefix |
| Runtime | Node >= 24, ES modules, `node:test`, zero npm dependencies | same as the sibling; nothing to install |
| Leads | `codex exec` only, never the TUI | the TUI stops on update, trust and hook prompts, and writes to `config.toml` (LIVE) |

### 1.4 What this plan changes from the design brief

| # | brief | plan | reason |
|---|---|---|---|
| C1 | `soma_ask` blocks up to 900 s, tool timeout 1800 s | blocks 20 s (hard maximum 25), tool timeout 120 s, then the lead ends its turn | Codex hands a running tool call back to the model after 31 s, and the model then polls. A 71 s wait cost 2 extra requests of about 29k input tokens (LIVE). The Codex report said waiting was free; that was wrong and is corrected. If the model itself adds a yield setting to the call, one 960 s wait cost a single extra request (OFFLINE), but a resume also costs one request and does not depend on the model |
| C2 | trust the repo inline, write `.codex/rules/soma.rules`, refuse repos with a tracked `.codex/` | leads run **untrusted** with `--ignore-rules`; no rules file, no refusal, no `allow_project_codex` | A user-level `allow` rule ran its command outside the sandbox, even with `--ignore-user-config` (OFFLINE). Trust also started an MCP server defined by the repo (OFFLINE). Untrusted leads work normally. We lose only a nicer error on `git push`, which the sandbox still blocks |
| C3 | writable root `refs/heads/soma` | only this lead's ref file, its `.lock` and its reflog | with the shared folder a lead moved another lead's branch (OFFLINE) |
| C4 | disable a multi-agent *feature* | `-c agents.enabled=false` | `--disable multi_agent` left the sub-agent tools in place (OFFLINE) |
| C5 | network off covers exfiltration | also `--disable apps --disable plugins`, `web_search="disabled"` | by default a lead is offered Gmail, Drive and Calendar tools (LIVE), and the rendered prompt lists computer use too (OFFLINE). They are not shell commands, so turning the network off does not stop them (GUESS). `--ignore-user-config` alone was not shown to remove them |
| C6 | runner SIGTERMs codex | SIGINT, wait 10 s, then SIGKILL and sweep recorded child processes | after SIGTERM or SIGKILL the lead's running command survived as an orphan; it has its own process group, so a group kill misses it. SIGINT cleaned it up (OFFLINE) |
| C7 | bus mounted | bus mounted with `required=true` | a broken or slow (3 s) optional bus is skipped silently and the lead runs mute. With `required=true` Codex waits, or fails before spending anything (OFFLINE) |
| C8 | `/tmp` writable (Codex default) | `/tmp` read-only, private `TMPDIR` per lead | the tmux sockets of every fleet live under `/tmp`; a lead tidying `/tmp` would cut them off |
| C9 | wake an adopted session by send-keys | only if the bus's parent process has the same tty as the pane; otherwise toast and pull | two Codex TUIs on the shared daemon both reported the first one's pane, so a wake would have typed into the wrong session (OFFLINE) |
| C10 | `init --register` wraps `codex mcp add` and passes `env_vars` | `codex mcp add`, then the app-server's `config/batchWrite` for `env_vars` and timeouts | `codex mcp add` has no option for them (OFFLINE) |
| C11 | O_EXCL lock | lock published with `link(2)` | the sibling measured 60 of 60 contended runs failing with open-then-write |
| C12 | unique event ids, one cursor | ids minted under the stream's lock, one cursor **per stream** | with one cursor across streams, an event written slightly late in a quiet stream is skipped for good (GUESS, by reasoning) |
| C13 | never double-deliver | at least once, with message ids | a message claimed in a turn that then crashes would otherwise be lost |
| C14 | backpressure on the primary window | both windows, primary (5 h) and secondary (weekly) | an exhausted weekly window does not show in the primary one |
| C15 | verify with `-P :workspace` | a custom profile that also makes `/tmp` read-only | same reason as C8 (OFFLINE) |
| C16 | orchestrator uses the same machinery | plus `--skip-git-repo-check` on start and resume | its directory is not a git repo, and exec refuses to start there without the flag (OFFLINE) |
| C17 | transient failures back off | also `--disable unbounded_connection_retries`; network errors retry without an attempt limit | by default Codex had not given up after 75 s of refused connections; with the switch it fails after 24 s and the runner decides (OFFLINE) |
| C18 | failed rows can be re-queued | the branch-exists check applies only to rows that never created their branch | otherwise a re-queued row refuses itself |
| C19 | runner events in `events/<lead>.ndjson` or fleet, unstated | only the lead's bus writes its stream; runner, watchdog and CLI write `events/fleet.ndjson` | keeps the single-writer rule true |

---

## 2. Mechanism map

| mechanism | claude-soma-lite | Codex | verdict |
|---|---|---|---|
| State root, config, atomic JSON | `~/.soma`, frozen defaults plus overlay | same | carries over |
| File lock | `link(2)` publish, stale-pid takeover | same | carries over |
| Fleet checkpoint | one JSON file, locked read-modify-write | same, new status set (§4) | carries over |
| Event log and cursors | NDJSON per stream, one cursor per role | per-stream cursors, ids minted under lock | changes |
| Queue pause | flag file | same | carries over |
| Lease and promotion | session id plus `TMUX_PANE`; `/soma-promote` skill | holder id plus tty check; `soma_adopt` returns the contract text | changes |
| Install and registration | `claude mcp add` | leads get the bus by `-c`; optional `--register` for interactive use | changes |
| Bus roles and wire | role from env, newline JSON-RPC | same; must answer Codex's `server/discover` probe with -32601 (LIVE) | carries over |
| Lead report tools | report, task, checkpoint | same, plus `soma_ask` | carries over |
| Wake by send-keys | types into the lease pane | headless orchestrator needs none; interactive only after the tty check | changes |
| Inbox fold | reading mail flips rows to done and frees slots | the watchdog flips rows; reading mail changes nothing | changes |
| Orchestrator controls | tools plus send-keys to the lead | tools plus a mailbox file | changes |
| Harness registry | H1–H6 with team plans | H1–H6 without teams | carries over |
| `--append-system-prompt` standing brief | per-lead file, re-sent every turn | `-c developer_instructions`; one copy in the history after a resume (OFFLINE) | substitute |
| CLAUDE.md | loaded by Claude Code | the AGENTS.md chain loads by itself, including the operator's global one (OFFLINE) | carries over |
| Spawner and argv | interactive `claude` in tmux | runner plus `codex exec` / `exec resume` | substitute |
| Env scrub | `env -i` allowlist | same; the login is found with only PATH set (OFFLINE) | carries over |
| Pre-trust | writes the trust mark | exec has no trust prompt; leads stay untrusted on purpose | dropped, not needed |
| Worktree per task | reuse or `-rN` branches | one branch, refuse on conflict | changes |
| Lead MCP config, personal-MCP deny | `--strict-mcp-config` plus denies | `--ignore-user-config` plus connectors off | substitute |
| Deny rules and PreToolUse gate | 95 deny rules plus a hook script | the OS sandbox; hooks and rules not used in P0 | substitute |
| Claude Code hooks: heartbeat, Stop, inject | hooks per tool call and turn | the runner owns the process and sees every event | no equivalent needed |
| PostCompact re-orient | built, never registered | developer instructions are passed every turn; behaviour across compaction **UNVERIFIED** | dropped from P0 |
| Session identity | uuid minted at launch | thread id from the first `thread.started` event | changes |
| Agent teams in split panes | up to 3 teammates | no equivalent; sub-agents switched off | dropped; the watchdog's own verify run is the second pair of eyes |
| Remote control, workflows | optional | none | dropped from P0 |
| tmux layer | private socket, exact targets | same | carries over |
| Pane census | reads screens for dialogs | exec shows no dialogs; liveness comes from `runner.json` | dropped, not needed |
| Tick loop, reconcile, revival | 3 attempts with no cooldown | cooldown 60, 300, 900 s; always resume the thread | changes |
| Transcript metering and breaker | sums Claude transcripts; a hook denies tools | rollout `token_usage_record`; the runner stops the process | substitute |
| Blocked slot | `blocked` has no way back | `parked` re-acquires a slot and continues | changes |
| Backpressure | detector never built | real `rate_limits` data from the rollout | changes |
| Version gate and canary | closes the queue; canary never ran | doctor warns; contract tests against the real binary, offline and free | substitute |
| Settlement, notify, status, digest | digest never built | built | carries over |
| Draft PR and writeback | `gh pr create --draft`, comments | branch-only ledger; the rest designed, off | dropped until (d) |
| Seats and rotation | several accounts | one ChatGPT account | dropped from P0 |

---

## 3. Architecture

```mermaid
flowchart TB
  op([operator]) -->|codex-soma CLI| st[(CODEX_SOMA_HOME)]
  subgraph T["tmux socket codex_soma"]
    wd[watchdog session]
    or[orch session: orch-runner]
    r1[lead-a session: runner]
    r2[lead-b session: runner]
  end
  wd <-->|fleet.json, events, flags| st
  wd -->|admit, revive, kill| r1 & r2
  wd -->|sandboxed verify| wt
  r1 -->|codex exec / exec resume| c1[codex, thread A]
  or -->|codex exec / exec resume| co[codex, orchestrator]
  c1 -->|sandboxed shell| wt[(worktree, branch soma/a)]
  c1 -->|MCP stdio| b1[bus, role lead]
  co -->|MCP stdio| b2[bus, role orch]
  b1 & b2 & or <--> st
  c1 -.->|rollout JSONL| r1
```

| flow | path |
|---|---|
| Work in | CLI or `soma_enqueue` → `fleet.json` → watchdog admission → worktree, setup, runner |
| Lead speaks | bus → `events/<id>.ndjson` → runner (own lead) and `soma_inbox` (orchestrator) |
| Orchestrator speaks | `soma_answer`, `soma_send` → `leads/<id>/mailbox.ndjson` → next tool reply, or the next `exec resume` |
| Spend | rollout → runner → `usage.json` → watchdog → verdict → `BUDGET_TRIPPED` → runner stops codex |
| Work out | COMPLETED → `completing` → watchdog checks branch and verify → `done` plus a WRITEBACK event |

**State layout** (relative to the root; every write is atomic or a locked append):

| path | writer | reader |
|---|---|---|
| `codex-soma.json` | operator, `init` | everyone, re-read each tick |
| `state/fleet.json` | CLI, orch bus, runner, watchdog, under `fleet.lock` | everyone |
| `state/orch.lease` | bus, orch-runner, under `fleet.lock` | bus, watchdog, CLI |
| `state/queue.paused` | CLI, orch bus | watchdog |
| `state/backpressure.json`, `state/watchdog.json` | watchdog | CLI, bus |
| `state/cursors.json` | `soma_inbox`, orch-runner, digest, under a lock | same |
| `events/<lead>.ndjson` | that lead's bus only | runner, inbox, digest |
| `events/fleet.ndjson` | runner, watchdog, CLI, orch bus, under a lock | inbox, digest |
| `leads/<id>/task.json`, `instructions.md` | watchdog at admission | bus, runner |
| `leads/<id>/runner.json` | runner: pid and start time, codex pid and start time, children, phase, turn, heartbeat | watchdog |
| `leads/<id>/usage.json` | runner | watchdog, bus, CLI |
| `leads/<id>/mailbox.ndjson`, `delivered.json` | orch bus, CLI, watchdog; claims by bus and runner, under `mailbox.lock` | bus, runner |
| `leads/<id>/turns.jsonl` | runner (raw `--json` events) | `soma_transcript`, CLI |
| `leads/<id>/BUDGET_TRIPPED`, `STOP` | watchdog; CLI and orch bus | runner |
| `leads/<id>/tmp/` | the lead (its `TMPDIR`) | — |
| `worktrees/<repo>/<id>/` | git, setup, the lead | everyone |
| `logs/`, `digests/YYYY-MM-DD.md` | tmux pipe, watchdog | operator |

**Config defaults** (`codex-soma.json`; numbers marked GUESS are uncalibrated):

```json
{
  "max_leads": 2, "tick_ms": 5000, "admission_stagger_s": 15, "blocked_slot_minutes": 30,
  "ask_wait_s": 20, "freeze_at_percent": 95, "verify_timeout_s": 900,
  "lead": { "model": "gpt-6.3-astra", "effort": "high" },
  "orch": { "model": "gpt-6.3-astra", "effort": "high" },
  "revive": { "max": 3, "cooldown_s": [60, 300, 900] }, "nudge_max": 3,
  "budgets": {
    "research": { "tokens": 2000000, "requests": 300, "active_minutes": 120 },
    "standard": { "tokens": 4000000, "requests": 600, "active_minutes": 480 },
    "iterate":  { "tokens": 8000000, "requests": 600, "active_minutes": 720 },
    "review":   { "tokens": 5000000, "requests": 600, "active_minutes": 600 },
    "babysit":  { "tokens": 2000000, "requests": 0,   "active_minutes": 0 }
  },
  "repos": { "example": { "path": "/abs/repo", "base_branch": "main", "setup": [] } }
}
```

**The budget caps are guesses.** For scale: a trivial 5-step live prompt made 8 model requests and scored about 39k on our formula.

---

## 4. Lead lifecycle

### 4.1 Launch line

Start and resume use the same flags. This set ran OFFLINE for both, with a stub bus and gpt-6-luna: signed commit on the lead's own branch, forbidden writes denied, bus reachable, prompts starting with `-` delivered intact. With the real login and backend it is **UNVERIFIED** (U1).

```sh
codex exec [resume <thread_id>] --json --ignore-user-config --ignore-rules \
  --disable apps --disable plugins --disable goals --disable image_generation \
  --disable unbounded_connection_retries \
  -m <model> -c 'model_reasoning_effort="<effort>"' \
  -c 'sandbox_mode="workspace-write"' -c 'approval_policy="never"' \
  -c 'sandbox_workspace_write.writable_roots=["<gitdir>","<common>/objects","<common>/refs/heads/soma/<id>","<common>/refs/heads/soma/<id>.lock","<common>/logs/refs/heads/soma/<id>"]' \
  -c 'sandbox_workspace_write.exclude_slash_tmp=true' \
  -c 'shell_environment_policy.set={TMPPREFIX="<root>/leads/<id>/tmp/zsh"}' \
  -c 'allow_login_shell=false' -c 'agents.enabled=false' \
  -c 'web_search="disabled"' -c 'skills.include_instructions=false' \
  -c 'mcp_servers.codex_soma={command="<node>",args=["<pkg>/bin/codex-soma-bus.mjs"],env={CODEX_SOMA_HOME="<root>",CODEX_SOMA_ROLE="lead",CODEX_SOMA_LEAD_ID="<id>"},required=true,startup_timeout_sec=20,tool_timeout_sec=120,default_tools_approval_mode="approve"}' \
  -c 'developer_instructions="<instructions.md as a TOML basic string>"' \
  -- "<prompt>"
```

| detail | rule |
|---|---|
| cwd and stdin | cwd = worktree (exec refuses to start outside a git repo); stdin = `/dev/null` (exec reads any piped stdin to the end) |
| env | only `HOME PATH SHELL USER LOGNAME LANG TERM`, `CODEX_HOME` if set, and `TMPDIR=<root>/leads/<id>/tmp` |
| `<gitdir>`, `<common>` | ask git (`rev-parse --absolute-git-dir`, `--git-common-dir`); never build the path, git renames duplicates |
| ref format | refuse unless `rev-parse --show-ref-format` says `files`; the roots above do not fit reftable |
| `-c` syntax | dotted keys must not contain quoted segments; pass inline tables instead (OFFLINE) |
| prompt size | the switches cut the fixed prompt from 99k to 42k characters (OFFLINE) |
| known noise | each commit prints `Unable to create '…/packed-refs.lock'`; harmless, and `lead.md` says so |

### 4.2 Status machine

Slots are held by `running`, `waiting` and `completing`.

| from | to | by | when |
|---|---|---|---|
| — | `queued` | CLI, `soma_enqueue` | task validated |
| `queued` | `running` | watchdog | slot free; worktree and setup succeeded; runner started |
| `running` | `waiting` | runner | turn ended with an unanswered question |
| `waiting` | `running` | runner | answer or message arrived (slot still held) |
| `waiting` | `parked` (needs-input) | watchdog | waited longer than `blocked_slot_minutes`; frees the slot |
| `running` | `parked` (budget, usage-limit, stalled) | runner | see 4.3 |
| `parked` | `running` | runner | reason cleared **and** a slot re-acquired under `fleet.lock` |
| `running` | `completing` | runner | COMPLETED filed and the turn ended |
| `completing` | `done` | watchdog | branch facts and verify recorded |
| `running`, `waiting` | `failed` | runner, watchdog | ERROR filed, auth or config failure, revivals used up |
| any non-terminal | `killed` | CLI, `soma_kill` | STOP written, processes confirmed gone |
| `failed`, `killed`, `done` | `parked` (resume) | CLI, `soma_resume` | same thread; continues when a slot is free |
| `failed`, `killed` | `queued` | CLI `resume --fresh` | keeps worktree and branch, starts a new thread |

### 4.3 Runner turn loop

On start the runner takes `leads/<id>/runner.lock`, stops any codex process recorded by a dead predecessor, sweeps recorded children, and re-acquires a slot if the row is parked. After each turn it applies the **first** matching rule:

| # | condition | action |
|---|---|---|
| 1 | STOP exists | `killed`, exit |
| 2 | BUDGET_TRIPPED exists | `parked` (budget); wait for a raise |
| 3 | COMPLETED filed this turn | `completing`, exit |
| 4 | ERROR filed this turn | `failed`, exit |
| 5 | `turn.failed`, non-zero exit or a signal | classify (4.4) |
| 6 | open question, answer in the mailbox | resume with the answer |
| 7 | open question, no answer | `waiting`; poll the mailbox every second |
| 8 | undelivered messages | resume with them |
| 9 | clean exit, no terminal report | resume with a nudge; after `nudge_max`, `parked` (stalled) and a STALLED event |

- Exit code 0 never means success: a run in which every step failed still exited 0 (LIVE).
- Progress events (HARNESS, MILESTONE) reset the nudge counter.
- **Stopping codex:** SIGINT, up to 10 s, SIGKILL, then kill every recorded child whose pid and start time still match. The runner refreshes that child list every 5 s.
- Codex itself refuses a second process on a thread ("already has an active writer", OFFLINE), so a missed sweep fails safely.
- Resuming after SIGINT, SIGTERM or SIGKILL in the middle of a command works; the model sees that call as aborted (OFFLINE).

### 4.4 Failure classes

An `error` event alone is not a failure: retries arrive as `error` too ("Reconnecting... 1/5"). Only `turn.failed`, a non-zero exit or a signal counts.

| class | matched on | action |
|---|---|---|
| usage-limit | `hit your usage limit` | `parked` (usage-limit) until reset; freeze admission. `--json` carries only a sentence with a local time, so take `resets_at` from the newest `rate_limits` record, else retry in 30 min. **UNVERIFIED** with the real backend (U2) |
| auth | `401 Unauthorized`, `sign in again` | `failed`, AUTH event, toast, freeze admission. Wording under ChatGPT login **UNVERIFIED** (U3) |
| network | `Connection failed`, `waiting for network` | wait 30 s, 2 min, then every 10 min, with no attempt limit |
| transient | `high demand`, `last status: 429`, and any text no other class matches | wait 30 s, 2 min, 10 min, then `failed` |
| thread-busy | stderr `already has an active writer` | stop the old process, retry once |
| bus | stderr `required MCP servers failed to initialize` | `failed` at once |
| config | exit 2, or exit 1 with no `thread.started` | `failed` at once |
| crash | any other signal or exit 101 | exit the runner; the watchdog revives |

---

## 5. Bus

### 5.1 Roles and wire

| role | set by | tools |
|---|---|---|
| `lead` | `CODEX_SOMA_ROLE=lead` and `CODEX_SOMA_LEAD_ID` | the four lead tools only |
| `orch` | anything else | all orchestrator tools, always listed. Everything except `soma_adopt` and `soma_status` refuses a caller that does not hold the lease |

- Newline-delimited JSON-RPC 2.0 on stdio; diagnostics on stderr. Echo the client's `protocolVersion`.
- Unknown methods get error -32601. Codex 0.174 sends `server/discover` before `initialize`, and that answer is enough (LIVE).
- Results are `{content:[{type:"text",text:<JSON>}]}`. Expected failures are `{ok:false,error:{code,message}}`, never a protocol error. Codes: `NOT_HOLDER`, `LEAD_FORBIDDEN`, `UNKNOWN_LEAD`, `BAD_ARGUMENT`, `BAD_STATE`, `LOCK_TIMEOUT`, `CORRUPT_STATE`.
- The bus runs outside the sandbox. It never executes anything and never accepts a path or a lead id from a lead.
- It exits on stdin end or SIGTERM; killing codex does not kill it (OFFLINE).
- Clamps: strings 2000, question 1000, arrays 20 items of 512, payload 8 KiB.

### 5.2 Lead tools

```jsonc
// Every successful lead reply also carries:
//   "messages": [{ "id", "kind": "answer"|"message"|"budget", "text", "question_id": null }]
soma_task       {} → { ok, id, title, brief, repo, worktree, branch, base_branch, base_sha, verify,
                       harness, budget: { class, tokens, requests, active_minutes, used }, messages }
soma_report     { type: "STARTED"|"HARNESS"|"MILESTONE"|"NEEDS_INPUT"|"COMPLETED"|"ERROR", payload: {…} }
                → { ok, event_id, clamped, messages }
soma_checkpoint { note } → { ok, event_id, messages }            // MILESTONE with checkpoint: true
soma_ask        { question, options?: string[], recommendation?: string }
                → { ok, question_id, status: "ANSWERED", answer, messages }
                → { ok, question_id, status: "NO_ANSWER_YET",
                    instruction: "End your turn now. You will be resumed with the answer.", messages }
```

| type | payload (★ required) | checks |
|---|---|---|
| STARTED | `note` | — |
| HARNESS | `harness_id`★ `budget_class`★ `max_iterations` `autonomy` `verify_command` `plan_summary` | id is H1–H6; class equals the harness's own; iterations within its cap |
| MILESTONE | `note`★ | — |
| NEEDS_INPUT | `question`★ `options` `recommendation` | one open question at a time; a new one replaces it |
| COMPLETED | `summary`★ `paths` `followups` | — |
| ERROR | `message`★ `tried` | — |

### 5.3 Orchestrator tools

| tool | input (★ required) | reply (besides `ok`) |
|---|---|---|
| `soma_adopt` | `force` | `lease_seq`, `wake` (tmux or pull), `stolen_from`, `contract` (text of `orchestrator.md`), `unread` |
| `soma_release` | — | `released` |
| `soma_status` | `lead` | `leads[]`, `counts`, `slots`, `paused`, `frozen_until`, `watchdog_alive`, `lease` |
| `soma_inbox` | `limit` (50), `mark_read` (true) | `events[]`, `remaining` |
| `soma_enqueue` | `tasks`★ `[{id★, title★, repo★, brief★, verify, base_branch, budget_class, source}]` | `added[]`, `skipped[{id,reason}]` |
| `soma_answer` | `lead`★ `answer`★ `question_id` | `message_id`; refuses if no question is open or the id differs |
| `soma_send` | `lead`★ `message`★ | `message_id` |
| `soma_kill` | `lead`★ `reason`★ | `status` |
| `soma_resume` | `lead`★ `note` | `status` |
| `soma_budget` | `lead`★ `action`★ (raise, clear) `tokens` | `budget`; `clear` needs caps that no longer trip |
| `soma_queue` | `action`★ (pause, resume, status) | `paused` |
| `soma_transcript` | `lead`★ `lines` (80, max 400) | `text`, at most 40k characters |
| `soma_digest` | — | `markdown` |
| `soma_writeback` | `task`★ `target`★ `ok`★ `ref` `error` | `event_id` |

### 5.4 NEEDS_INPUT round trip

| step | who | what |
|---|---|---|
| 1 | lead | calls `soma_ask` |
| 2 | bus | appends NEEDS_INPUT, then polls the mailbox for `ask_wait_s` |
| 3a | bus | answer in time → returns `ANSWERED` in the same turn |
| 3b | bus | otherwise returns `NO_ANSWER_YET`; the lead ends its turn |
| 4 | runner | row → `waiting`; codex is not running, so nothing is spent |
| 5 | orchestrator | woken by the event, calls `soma_answer` |
| 6 | runner | claims the answer, `exec resume <thread> "ANSWER to <question_id>: …"`, row → `running` |

If a lead ignores step 3b and keeps polling, rule 7 still applies when the turn ends; the budget meter bounds the cost. Whether models follow the instruction is **UNVERIFIED** (U5).

**Delivery.** `claim` marks messages with the turn that takes them; `confirm` runs when that turn completes; a turn that dies returns its claims to pending. A message can therefore arrive twice, never zero times, and carries an id so the lead can ignore a repeat.

### 5.5 Lease

| rule | detail |
|---|---|
| record | `{seq, holder_id, kind: "headless" or "session", pid, pid_start, wake: {socket, pane} or null, heartbeat_at}` |
| holder id | headless: a stable id in the runner's env. Session: random per bus process, so a restarted bus must adopt again |
| grant | no lease, stale lease (holder process gone or heartbeat older than 10 min), or `force` |
| steal | `seq + 1` and a DEMOTED event; the old holder's next call gets `NOT_HOLDER` |
| heartbeat | headless: the orch-runner, every 30 s, also between turns. Session: any orchestrator call |
| wake pane | recorded only if `ps -o tty= -p <ppid>` equals the pane's `#{pane_tty}`. Works for `codex --no-daemon`; the shared daemon has no tty and gets pull plus toast (OFFLINE) |
| leads | a process with `CODEX_SOMA_LEAD_ID` can never adopt |

---

## 6. Watchdog

One tick every `tick_ms`, single instance by lock. Each phase runs per lead in its own try; a failure is one WATCHDOG_ERROR event and the tick goes on.

| # | phase | does |
|---|---|---|
| 1 | census | reads config, fleet, `runner.json` files and the tmux session list. If tmux cannot be read it skips phases 2 and 3 |
| 2 | reconcile | find `running`, `waiting` and `parked` rows with no live runner (pid and start time). `completing` rows have none on purpose |
| 3 | revive | see below |
| 4 | budget | warn and trip |
| 5 | park | `waiting` older than `blocked_slot_minutes` → `parked` (needs-input), BLOCKED event |
| 6 | backpressure | freeze or thaw admission |
| 7 | complete | `completing` → branch facts → verify → `done`, WRITEBACK_OK |
| 8 | admit | oldest `queued` row if not paused, not frozen, a slot is free and the stagger has passed; one per tick |
| 9 | settle | nothing left to run → FLEET_DRAINED once, digest file |
| 10 | notify | toasts for urgent events, plus NEEDS_INPUT and ERROR from leads |

**Revive.** Attempts count only when the runner died while `running`. Relaunch after 60, 300 and 900 s; the fourth death is GAVE_UP and `failed`. A runner that died while `waiting` or `parked` is relaunched without using an attempt. The new runner always resumes the recorded thread; with no thread id yet, it starts over.

**Meter** (runner, every 5 s while a turn runs):

```
usage       = last token_usage_record.thread_token_usage in the thread's rollout   (cumulative, survives resume)
est_tokens  = (input - cached) + output + 0.1 * cached
requests    = number of token_usage_record lines
active_min  = sum of codex process run times
```

- The rollout is `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread_id>.jsonl`.
- No rollout while a turn runs → use `turn.completed.usage` (also cumulative) and emit METER_BLIND once. Never report zero silently.

**Budget verdict** (watchdog): `pct = max(est_tokens / tokens, requests / requests_cap, active_min / active_cap)`, ignoring caps set to 0.

| pct | action |
|---|---|
| >= 0.8 | once: BUDGET event and a mailbox warning |
| >= 1.0 | BUDGET_TRIPPED file, BUDGET event, toast; the runner stops codex and parks. Only `soma_budget` clears it |

The class comes from the row's harness, else the enqueued `budget_class`, else `standard`. A class with all three caps off is refused at load.

**Backpressure.** For each window in the newest `rate_limits` of any lead: if `used_percent >= freeze_at_percent`, freeze admission until its `resets_at` (epoch **seconds**). With both frozen, take the later. Usage-limit and auth failures freeze too. Running leads are not stopped.

**Verify.** `codex sandbox -P somaverify -c 'permissions.somaverify={extends=":workspace",filesystem={":slash_tmp"="read"}}' -C <wt> -- /bin/sh -c '<verify>'` with the lead's `TMPDIR` and a timeout. No network, no model, and the command's exit code comes through (OFFLINE).

| result | effect |
|---|---|
| pass | `done` |
| fail, timeout | `done` with the result on the row, plus an urgent VERIFY_FAILED event; the orchestrator decides whether to resume |
| 0 commits ahead | `done` flagged `empty`, urgent VERIFY_FAILED with `ahead: 0` |
| no verify command | `done`, shown as "not verified" everywhere |

**Fleet events** (`events/fleet.ndjson`; urgent ones raise a toast and wake the orchestrator):

| type | payload | urgent |
|---|---|---|
| SPAWNED, REVIVED, RESUMED | `{branch, attempt, by, fresh}` | no |
| LEAD_DEAD | `{attempt, exit_code, signal, tail}` | no |
| GAVE_UP, STALLED | `{attempts or nudges, reason}` | yes |
| LEAD_FAILED, AUTH | `{class, message}` | yes |
| BUDGET | `{pct, by, used, caps}` | at 100 % |
| METER_BLIND, NETWORK, BLOCKED | `{thread_id}`, `{attempt}`, `{question_id, waited_s}` | no |
| BACKPRESSURE | `{window, used_percent, until, active}` | no |
| VERIFY_FAILED | `{status, exit_code, tail, ahead}` | yes |
| WRITEBACK_OK, WRITEBACK_FAILED | `{task, target, ref, head, ahead, verify}`, `{task, target, error}` | no |
| KILLED, DEMOTED, WATCHDOG_ERROR | `{reason, by}`, `{from, to, seq}`, `{phase, error}` | no |
| FLEET_DRAINED | `{counts}` | yes |

---

## 7. Safety model

The boundary is the macOS sandbox around the lead's shell commands. Prompts are not a boundary.

| a lead can | evidence |
|---|---|
| read any file the operator can read, credentials included | LIVE (`/` is readable in the turn's permission profile) |
| write its worktree, its git metadata, its own branch and its private `TMPDIR` | OFFLINE |
| add objects to the repo's shared object store | OFFLINE |
| run any installed program offline, and call the bus | OFFLINE |

| a lead cannot | evidence |
|---|---|
| write elsewhere in the home folder, `/tmp` or the state root | OFFLINE |
| move `main`, another `soma/*` branch, or create a new branch | OFFLINE |
| change the repo's `.git/config`, or `.codex/` in the worktree | OFFLINE |
| change `.git/hooks` | OFFLINE (same policy, earlier probe) |
| reach the network, push, or talk to the fleet's tmux server | OFFLINE |
| ask for more rights: `approval_policy="never"` and no rules are loaded | OFFLINE |
| start sub-agents | OFFLINE |
| use the operator's MCP servers | OFFLINE |
| use ChatGPT connectors | tools gone from the rendered prompt on the real login; in a real exec run **UNVERIFIED** (U1) |

**Residual risks**

| risk | handling |
|---|---|
| A lead can read secrets, and whatever it reads is sent to the model provider | accepted for (c); no credentials in the lead's env |
| The shared object store and the worktree's git metadata are lead-writable, which lifts a protection Codex applies on purpose | the watchdog runs git in worktrees with hooks and fsmonitor off; option 2 of (c) removes the shared store |
| `verify` runs code the lead may have changed | sandboxed, no network; a pass means "the command passed", not "the work is right" |
| `setup` runs outside the sandbox | operator-written, config file only, runs on the base commit before the lead starts |
| Backlog text and repo files are untrusted input to a model | sandbox; briefs are quoted as data in the prompt |
| The operator's global `AGENTS.md` still reaches leads | doctor reports it |
| Codex updates change behaviour | doctor warns off 0.174.x; contract tests (§9) re-prove this table |

**Standing rules in code:** no bypass flag anywhere in the source (a test greps for them); no push, merge or PR command; `~/.codex` is written only by `init --register`.

---

## 8. Modules: the TDD contract

**Conventions.** Pure functions where possible. Anything touching time, processes, files outside the root, tmux or git takes `deps`; a missing dep throws `E_DEPS`. Unexpected conditions throw `SomaError` with a `code`. Times are epoch ms unless a name ends in `_s`.

```ts
Row   = { id, title, repo, brief, verify, base_branch, source, budget_class, status, reason, harness,
          thread_id, worktree, branch, base_sha, attempts, nudges, question: {id, asked_at} | null, not_before,
          budget_extra_tokens, facts, verify_result, created, updated, started_at, finished_at }
Event = { id, ts, type, lead: string | null, payload }
Msg   = { id, ts, kind: "answer" | "message" | "budget", text, question_id, from }
Usage = { input, cached, output, requests, est_tokens }
Rate  = { at, primary: Window | null, secondary: Window | null }   Window = { used_percent, window_minutes, resets_at_s }
```

### 8.1 Core (`lib/`)

| module | exports | errors and rules |
|---|---|---|
| paths | `resolveHome(env)`, `paths(home)` with `.lead(id)`, `ensureTree(home)`, `isValidId(s)` | `E_HOME_RELATIVE`; `.lead` throws `E_BAD_ID`. Ids match `^[a-z][a-z0-9-]{0,63}$` and are not `orch`, `watchdog` or `fleet` |
| config | `DEFAULTS`, `loadConfig(home) → {config, warnings}` | missing file → defaults; `E_CONFIG_JSON`; `E_CONFIG_INVALID` names the key. Enforces `ask_wait_s <= 25`, no all-off budget class, absolute repo paths |
| fsutil | `readJson(file, {missing})`, `writeJsonAtomic(file, value)`, `withLock(file, fn, {timeoutMs, deps})`, `appendNdjson(file, obj)`, `readNdjson(file, {fromOffset}) → {records, nextOffset, skipped}` | `E_CORRUPT` for bad JSON, never "empty"; `E_LOCK_TIMEOUT`. Lock published with `link(2)`; taken over only when the recorded pid is dead or its start time differs; an unreadable lock is never stolen. A torn last line is left for the next read |
| events | `appendEvent(home, stream, {type, lead, payload}, deps) → Event`, `readStream(home, stream, {sinceId})`, `unread(home, consumer, {limit}) → {events, cursors, remaining}`, `commitCursors(home, consumer, cursors)`, `clampPayload(type, payload) → {payload, clamped}`, `URGENT` | id `<13-digit ms>-<4-digit seq>-<pid36>`, minted under the stream lock and greater than that stream's last id. One cursor per stream; a cursor moves only to the last event returned |
| fleet | `readFleet(home)`, `updateFleet(home, fn) → {fleet, result}`, `validateTask(input, config) → {ok, row}` or `{ok:false, reason}`, `enqueue(fleet, inputs, config, now) → {added, skipped}`, `transition(row, to, {reason, now, patch})`, `slotsUsed(fleet)`, `tryAcquireSlot(fleet, id, config)`, `nextQueued(fleet)` | `E_TRANSITION` for any edge not in 4.2. Reasons: `invalid-id`, `duplicate`, `unknown-repo`, `brief-too-long` (16 KiB), `bad-budget-class`. No write when nothing changed |
| backlog | `parseBacklog(markdown, {repo}) → {tasks, errors: [{line, message}]}` | `- [ ] id: title`, indented lines are the brief, `verify:` line optional; `[x]` items are skipped |
| lease | `readLease(home)`, `acquire(home, holder, {force, deps})`, `heartbeat(home, holder_id, deps)`, `release(home, holder_id)`, `isStale(lease, deps)` | `acquire` returns `{ok, lease, stolen_from}` or `{ok:false, holder}`; the others throw `E_NOT_HOLDER` |
| harness | `loadRegistry()`, `resolveHarness(idOrName)`, `validateHarness(payload) → {ok, harness}` or `{ok:false, error}`, `budgetFor(row, config) → {class, tokens, requests, active_minutes, source}` | content from the harness registry without the team and primitive fields: six entries, iteration caps H2 and H3 = 10, H4 = 3. `budgetFor` adds `budget_extra_tokens` |
| usage | `findRollout(codexHome, threadId)`, `createTail(path) → {poll() → {usage, rate}}`, `parseRolloutLine(line)`, `estTokens(u)`, `budgetVerdict(usage, activeMin, budget) → {state: "ok" or "warn" or "trip", by, pct}`, `pressure(rates, {freezeAt, now}) → {freeze, until, window}` | unknown line types are ignored; a file that shrinks restarts the tail |
| mailbox | `post(home, lead, msg)`, `pending(home, lead)`, `claim(home, lead, {turn, by}) → Msg[]`, `confirm(home, lead, turn)`, `unclaim(home, lead, turn)` | under `mailbox.lock`; two claimers never get the same message at the same time |
| bus | `createBus({role, home, lead, deps}) → {handle(message) → response or null, close()}`, `serve(bus, {input, output})` | `handle` never throws; `soma_ask` uses `deps.sleep`, so tests do not wait |

### 8.2 Runtime (`lib/`)

| module | exports | errors and rules |
|---|---|---|
| codex | `tomlString(s)`, `leadArgv({threadId, prompt, model, effort, roots, instructions, ids})`, `orchArgv(…)`, `leadEnv(env, {tmp})`, `parseEvent(line)`, `renderEvent(ev)`, `classifyFailure({exitCode, signal, failedMessage, stderr, rate, now}) → {class, until}`, `runCodex({argv, env, cwd, onEvent, deps}) → {pid, stop(), done}`, `descendants(pid, deps)`, `sweep(children, deps)` | `tomlString` is `JSON.stringify` plus escapes for DEL and lone surrogates. `stop()` follows 4.3. No sandbox or approval bypass flag can be produced |
| worktree | `prepare({repo, id, base, home, deps}) → {dir, branch, base_sha, gitdir, common}`, `writableRoots({gitdir, common, branch})`, `runSetup({dir, argv, deps})`, `branchFacts({dir, base_sha, deps}) → {head, ahead, dirty, signed}` | `E_BRANCH_EXISTS`, `E_REF_FORMAT`, `E_BASE_MISSING`, `E_DIR_EXISTS`, `E_SETUP_FAILED`. Under a per-repo lock; no fetch in P0. Git runs in worktrees with `core.hooksPath=/dev/null` and `core.fsmonitor=false` |
| tmux | `createTmux({socket, run}) → {newSession({name, cwd, env, argv}), list(), kill(name), sendLine(pane, text), paneTty(pane)}` | never the default socket. `list()` returns `null` when unreadable, which is not "empty". Exact `=name` targets; text and Enter are separate calls; read everything back |
| runner | `decideAfterTurn({row, turn, events, pending, flags, config}) → {action, status, reason, prompt, wait_ms}` (pure, the rules of 4.3), `runLead({home, id, deps})` | the pure function gets one test per row of 4.3 and 4.4 |
| orch-runner | `shouldWake(events, tells) → boolean`, `orchPrompt(events, tells)`, `runOrch({home, deps})` | wakes on NEEDS_INPUT, ERROR, GAVE_UP, BUDGET trip, STALLED, VERIFY_FAILED, FLEET_DRAINED or `tell`; batches for 5 s |
| watchdog | `tick(deps) → {actions, errors}`, `loop(deps)` | phases in the order of §6; a corrupt `fleet.json` stops all actions and raises a toast |
| verify | `runVerify({dir, command, tmp, timeoutMs, deps}) → {status, exit_code, secs, tail}` | status is `pass`, `fail`, `timeout`, `none` or `error` |
| notify | `toast({title, body}, deps)`, `wake({lease, text, deps}) → {delivered, why}` | re-checks the tty before every keystroke; 30 s debounce |
| digest | `composeDigest({fleet, events, now}) → markdown`, `writeDigest(home, markdown, now) → path` | includes a paste-ready checklist; backlog files are never edited |

### 8.3 CLI

`init [--register]`, `doctor`, `up`, `down [--all]`, `orch "<instruction>"`, `orch --stop`, `tell`, `enqueue --file tasks.json`, `enqueue --markdown backlog.md --repo KEY`, `status [--json]`, `digest [--write]`, `events [--follow]`, `answer`, `send`, `kill`, `resume [--fresh]`, `budget`, `queue`, `peek`, `attach`; internal: `runner`, `watchdog`, `orch-runner`.
Exit codes: 0 ok, 1 usage, 2 this machine cannot run it, 3 refused because of fleet state. `up` prints the worst-case spend (`max_leads` × the largest class) before starting.

---

## 9. Test plan

| level | drives | needs | runs |
|---|---|---|---|
| unit | every export in §8, one file per module | nothing | `npm test` |
| integration | the real runner, watchdog, bus and CLI with `test/fixtures/fake-codex.mjs` | git | `npm test` |
| tmux | sessions, revive, attach on a throwaway socket | tmux; skipped when missing | `npm test` |
| contract | the **real** `codex` binary with `test/fixtures/fake-provider.mjs` | codex 0.174; skipped when missing | `npm run test:contract` |

**`fake-codex.mjs`** parses our argv, starts the bus it was given, follows a script (tool calls, a commit, a sleep, a chosen exit code or failure text) and writes a rollout with token and rate-limit records. It exits 2 on any flag the real CLI does not have.

**`fake-provider.mjs`** is a small localhost server that streams scripted Responses API replies. Codex runs with a scratch `CODEX_HOME`, needs no login and finishes in under a second. It is how every OFFLINE claim here was checked; the prototype is `<scratch>/fake/server.mjs`. The contract tests must assert:

| # | assertion |
|---|---|
| K1 | the launch line of 4.1 works for start and for resume; instructions appear once |
| K2 | a commit on `soma/<id>` succeeds; writes to other refs, `.git/config`, `/tmp` and home fail; no DNS |
| K3 | a user-level allow rule has no effect |
| K4 | the user config's MCP servers, notify and trusted hooks do not run; a repo's `.codex/config.toml` server does not start |
| K5 | a bus that starts slowly is present in the first request; a broken bus fails before any request |
| K6 | a 20 s `soma_ask` returns within one model request |
| K7 | SIGINT leaves no child process; resume works after SIGKILL |
| K8 | usage-limit, 401, 429, 5xx and refused connections classify as in 4.4 |
| K9 | a second process on a live thread is refused |
| K10 | Codex adds nothing to `config.toml` |

**Rules:** tests set `CODEX_SOMA_HOME`, `CODEX_HOME` and `CODEX_SOMA_TMUX_SOCKET` to temporary values and fail if any resolves to `~/.codex-soma`, `~/.codex` or `~/.soma`, or to a socket in use by a real fleet.

---

## 10. Live smoke plan

All runs use gpt-6-luna at low effort in a throwaway repo under `<scratch>/`. Evidence goes to `docs/smoke/`.

| step | what | passes when |
|---|---|---|
| S0 | one lead, one commit, one `soma_report`, through the real runner | the thread starts with the real login; the commit is signed; `usage.json` matches the rollout; a grep of the rollout finds no connector tools; `~/.codex/config.toml` keeps its hash |
| S1 | `enqueue --markdown` with 2 items, `up`, `orch "answer from the backlog's notes section"` | two leads overlap in time |
| S2 | item 2 must ask a question whose answer is in the notes | NEEDS_INPUT, `soma_answer`, the lead resumes and uses the answer |
| S3 | both finish | two branches, each with a commit, verify `pass`, two WRITEBACK_OK, FLEET_DRAINED, digest written |
| S4 (optional) | SIGKILL one runner mid-turn | LEAD_DEAD, cooldown, REVIVED on the same thread, no orphan process |

Stop after S0 if anything in it fails.

---

## 11. Scope, risks and open points

### 11.1 In P0 and later

| P0 | later |
|---|---|
| everything in §4–§9, headless orchestrator, markdown and JSON intake, branch-only results | GitHub and Jira comments, draft PRs, fetch before branching |
| `soma_adopt` from an interactive session, wake after the tty check | `codex app-server` leads with true mid-turn steering |
| offline contract tests | a clone per lead, several accounts, Linux |

### 11.2 Known risks

| risk | note |
|---|---|
| Budget numbers are guesses | start with `max_leads: 2`; recalibrate from `usage.json` after the smoke run |
| No mid-turn channel to a silent lead | messages ride on bus replies; a lead that calls no tool hears nothing until its turn ends |
| Tools that need caches in the home folder (npm, cargo, gradle) fail in the sandbox | use `setup`; extra writable roots per repo are a later option |
| One Codex account | one usage limit stops every lead at once; that is what backpressure is for |
| Codex offers its update in the operator's own TUI | an update changes the binary under the fleet; doctor warns, contract tests re-check |

### 11.3 UNVERIFIED: the build must prove these first

| # | point | proven by |
|---|---|---|
| U1 | the full launch line with the real login, including `--ignore-user-config` and connectors off | S0 |
| U2 | what a real usage-limit failure prints, and whether the rollout then has `resets_at` | first real occurrence; until then the 30 min fallback |
| U3 | wording of a real login failure | first real occurrence; unknown text falls into `transient`, then `failed` |
| U4 | developer instructions survive automatic compaction in a long thread | a long lead run, or a contract test with a small context window |
| U5 | leads end their turn on `NO_ANSWER_YET` instead of polling | S2 |
| U6 | cost and behaviour of gpt-6.3-astra at high | first real task; watch `usage.json` |
| U7 | two leads in parallel on one account | S1 |
| U8 | `init --register` against a real `config.toml` | operator opt-in; proven only in a scratch home |

---

## 12. File ownership for the build

| owner | files |
|---|---|
| core | `lib/{paths,config,fsutil,events,fleet,backlog,lease,harness,usage,bus,mailbox}.mjs`, `bin/codex-soma-bus.mjs`, `prompts/harnesses.json`, `test/unit/<those>.test.mjs` |
| runtime | `lib/{codex,worktree,tmux,runner,orch-runner,watchdog,verify,notify,digest}.mjs`, `bin/codex-soma.mjs`, `prompts/{lead,orchestrator}.md`, `package.json`, `README.md`, `RUNBOOK.md`, `test/unit/<those>.test.mjs` |
| the test author | `test/helpers.mjs`, `test/fixtures/` (both fakes), `test/integration/`, `test/contract/` |

Nobody edits another owner's files. A change to a signature in §8 goes through the lead first.

**`prompts/lead.md` must say:** take orders from `soma_task`; report HARNESS before editing; ask with `soma_ask` and end the turn on `NO_ANSWER_YET`; commit early on the current branch; add no co-author or "generated with" lines; never push or open a PR; there is no network; the packed-refs message is harmless; finish with COMPLETED or ERROR.

**`prompts/orchestrator.md` must say:** answer from the operator's instructions or the backlog; if neither covers a question, leave it open and say so, never invent a decision; never edit repos or backlog files.
