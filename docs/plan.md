# codex-soma-lite: plan and spec

This describes the first version ("P0") as it is built, 23 December 2026. "P1" is what may come next (§11.1). §8.4 lists what changed since the first draft.
Tested against `codex-cli 0.174.0`, Node 24.14, git 2.56, tmux 3.6a, macOS arm64.
Inputs: `docs/research/codex-cli-0.174.md` (the "Codex report") and `prompts/`. "The sibling" is claude-soma-lite, which does the same for Claude Code; §2 compares the two. The **operator** is the person who runs the fleet, and a **lead** is a Codex thread that works on one task.

**Evidence tags.** Every claim about Codex carries one of these:

| tag | meaning |
|---|---|
| LIVE | seen in a real model run |
| OFFLINE | seen with the real `codex` binary but no model and no quota: against a fake model server on localhost with a scratch `CODEX_HOME`, or through Codex's own inspection commands |
| DOC | from help text, official docs or the binary's strings |
| GUESS | our own estimate or inference |
| **UNVERIFIED** | nobody has seen it yet; §11.3 says what will show it |

---

## 1. Summary and decisions

### 1.1 Summary

One operator queues work. A deterministic watchdog admits it, one Codex lead per task, each in its own tmux session and git worktree on branch `soma/<id>`. A small Node **runner** owns its lead's worktree, the repo's setup command and the turns. A turn is one `codex exec`; every later message is a `codex exec resume` on the same thread. Leads report through a zero-dependency stdio MCP bus. An orchestrator answers questions and can veto a lead's approach. The watchdog revives dead runners, controls admission, and checks finished work before it counts as done. Nothing pushes, merges or opens a PR in P0.

### 1.2 Basic decisions

| # | question | decision |
|---|---|---|
| a | Who may be the orchestrator? | Any session that mounts the bus, held by one lease. The headless Codex orchestrator is the default |
| b | New code or a port of claude-soma-lite? | New code. Its protocols and lessons carry over |
| c | How much may a lead do? | It works in a sandbox and can write its own branch only. Connectors, plugins and computer use are always off. **Internet and web search are switches per repository, off by default.** A lead that reads everything and can also send something out is the dangerous pair. So the places with keys and logins are closed to every lead, and with internet or web search on, the whole home is. For now both switches are locked, until it is proven that a lead can't get at passwords in the macOS keychain (§7) |
| d | What becomes of the results? | They are branches in the operator's repository. Nothing is pushed or merged, and there are no pull requests in P0 |
| e | Default lead model and effort | gpt-6.3-astra at high, two leads at a time. gpt-6-luna at low for smoke runs. `status` shows how much of the five-hour and weekly limits is used |
| f | May a repo have a `setup` command that runs outside the sandbox? | Yes, one per repository, written by the operator, empty by default |

Two more rules. This repository is public, so no file, fixture or commit message has personal paths, private project names, machine names or addresses. And every probe and test has a `CODEX_HOME` of its own; the only exception is a live smoke run (§10), which needs the real login and compares a hash of `config.toml` before and after.

### 1.3 Fixed product decisions

| item | value | why |
|---|---|---|
| CLI | `codex-soma` (`bin/codex-soma.mjs`) | cannot be confused with the sibling's `soma` |
| State root | `CODEX_SOMA_HOME`, default `~/.codex-soma`, must be absolute | with a relative one, every folder that a command is run in would get a fleet of its own |
| tmux | socket `codex_soma` (`CODEX_SOMA_TMUX_SOCKET` overrides); sessions `lead-<id>`, `watchdog`, `orch` | other fleets live on other sockets |
| MCP server name | `codex_soma` | tools appear as `mcp__codex_soma__soma_*` |
| Branch | `soma/<id>` | one per task, and named after it, so that its result is easy to find. A new task is refused if the branch exists, because claude-soma-lite uses the same prefix |
| Runtime | Node >= 24, ES modules, `node:test`, zero npm dependencies | nothing to install |
| Leads | `codex exec` only, never the TUI | the TUI stops on update, trust and hook prompts, and writes to `config.toml` (LIVE) |
| Setup | optional `repos.<key>.setup`, written by the operator, run unsandboxed before the lead starts | a fresh worktree has no `node_modules`, and a lead has no network to install it |
| Completion gate | commits, clean tree, no forbidden trailers, verify command; one fix round | "done" is what the checks say, not what the lead says |

### 1.4 First ideas that did not hold

| # | first idea | how it is now | why |
|---|---|---|---|
| D1 | mark each worktree as trusted on the command line, so that Codex doesn't write the trust into `config.toml` | leads run **untrusted**, with `--ignore-rules` and no rules file | only the app-server's `thread/start` saves trust there; `codex exec` never does (OFFLINE). And trust does harm: it starts MCP servers that a repo defines, and a user-level `allow` rule runs its command outside the sandbox (both OFFLINE) |
| D2 | leads can move each other's branches; rename to `soma/<id>/work` | keep `soma/<id>`; writable refs are only the lead's own ref file, its `.lock` and its reflog | closes the same hole without a rename. Other `soma/*` branches, new branches and `main` were denied; commit, amend and soft reset worked (OFFLINE) |
| D3 | spawner runs setup, watchdog runs the checks | the runner runs setup; the watchdog starts the checks in a worker process and acts on the result in a later tick | either can take 15 minutes, and a tick that waits cannot revive, meter or admit |
| D4 | a parked lead re-acquires a slot | parking ends the runner; once the reason clears, the row is `queued` with `resume: true` | one way into a slot, no idle processes, and it matches the `soma_resume` rule |
| D5 | `soma_ask` blocks up to 900 s | blocks 20 s (hard maximum 25), then the lead ends its turn | after 31 s Codex makes the model poll; a 71 s wait cost 2 extra requests of about 29k input tokens (LIVE). A resume costs one request |
| D6 | verify with `-P :workspace` | our own profile, the same but with `/tmp` read-only | see D11 (OFFLINE) |
| D7 | interactive lease: the pane decides | the holder is the Codex `thread_id` that comes with every tool call; the pane is used only if its tty matches | two TUIs on the shared daemon had different thread ids but reported the same pane (OFFLINE) |
| D8 | STALLED after three empty turns | also when a running turn is silent for `stall_minutes` | the orchestrator prompt already covers a hung lead, and nothing else would notice one before the time cap |
| D9 | network off is enough | also connectors, plugins, web search and sub-agents off | leads are offered Gmail, Drive and Calendar tools by default (LIVE). Sub-agents go away with `agents.enabled=false`; `--disable multi_agent` leaves them (OFFLINE) |
| D10 | runner SIGTERMs codex | SIGINT, wait 10 s, SIGKILL, then sweep recorded children | after SIGTERM or SIGKILL the lead's running command lives on, in its own process group; SIGINT cleans it up (OFFLINE) |
| D11 | `/tmp` writable | `/tmp` read-only, a private `TMPDIR` per lead | every fleet's tmux sockets live under `/tmp` |
| D12 | bus mounted | bus mounted with `required=true` | a broken or slow (3 s) optional bus is skipped silently and the lead runs mute (OFFLINE) |
| D13 | `init --register` wraps `codex mcp add` | plus the app-server's `config/batchWrite` for `env_vars` and timeouts | `codex mcp add` has no option for them (OFFLINE) |
| D14 | O_EXCL lock; one cursor; never deliver twice | lock published with `link(2)`; one cursor per stream; at least once, with message ids | a lock file that is opened first and written then is empty for a moment, and whoever waits takes it for a dead one: with that, 60 of 60 contended runs failed in the sibling. One cursor across streams can skip a late event (GUESS). "Never twice" loses messages when a turn crashes |
| D15 | backpressure on the primary window | on both windows, 5 h and weekly | an exhausted week does not show in the 5 h window |
| D17 | the worktree's git folder is writable | only the single files a commit needs are | with the whole folder writable, a lead could change where git finds a repository's settings. Our checks, the operator's git and codex's own `git status` would then have run the lead's programs outside the sandbox (tried out, and it did) |
| D16 | transient failures back off | also `--disable unbounded_connection_retries`; network errors retry without a limit | by default Codex had not given up after 75 s offline; with the switch it fails after 24 s and the runner decides (OFFLINE) |

---

## 2. Mechanism map

| mechanism | claude-soma-lite | Codex | verdict |
|---|---|---|---|
| State root, config, atomic JSON, locks | `~/.soma`, `link(2)` locks | same | carries over |
| Fleet checkpoint, queue pause | one JSON file, flag file | same, new status set (§4.2) | carries over |
| Event log and cursors | NDJSON, one cursor per role | one cursor per stream, ids minted under lock | changes |
| Lease and promotion | session id plus pane; `/soma-promote` skill | thread id or env id; `soma_adopt` returns the contract text | changes |
| Install and registration | `claude mcp add` | leads get the bus by `-c`; `--register` is optional | changes |
| Bus roles and wire | role from env, newline JSON-RPC | same; answer Codex's `server/discover` probe with -32601 (LIVE) | carries over |
| Lead report tools | report, task, checkpoint | same, plus `soma_ask` | carries over |
| Wake by send-keys | types into the lease pane | headless needs none; interactive only after the tty check | changes |
| Inbox fold | reading mail flips rows and frees slots | runner and watchdog flip rows; reading mail changes nothing | changes |
| Orchestrator controls | tools plus send-keys to the lead | tools plus a mailbox file | changes |
| Harness registry | H1–H6 with team plans | H1–H6 without teams, H5 disabled | carries over |
| `--append-system-prompt` brief | per-lead file, re-sent every turn | `-c developer_instructions`; still one copy after a resume (OFFLINE) | substitute |
| CLAUDE.md | loaded by Claude Code | the AGENTS.md chain, including the operator's global one (OFFLINE) | carries over |
| Spawner and argv | interactive `claude` in tmux | runner plus `codex exec` / `exec resume` | substitute |
| Env scrub | `env -i` allowlist | same; the login is found with only PATH set (OFFLINE) | carries over |
| Pre-trust | writes the trust mark | exec has no trust prompt; leads stay untrusted on purpose | dropped, not needed |
| Worktree per task | reuse or `-rN` branches | one branch, refuse on conflict, optional setup | changes |
| Lead MCP config, personal-MCP deny | `--strict-mcp-config` plus denies | `--ignore-user-config` plus connectors off | substitute |
| Deny rules and PreToolUse gate | 95 deny rules plus a hook script | the OS sandbox; no hooks or rules in P0 | substitute |
| Claude Code hooks: heartbeat, Stop, inject, PostCompact | a hook per tool call and turn | the runner sees every event; instructions are passed every turn, across compaction **UNVERIFIED** | no equivalent needed |
| Agent teams in split panes | up to 3 teammates | none; sub-agents off | dropped; the completion gate is the independent check |
| Remote control, workflows, seats | optional | none | dropped from P0 |
| tmux layer | private socket, exact targets | same | carries over |
| Pane census | reads screens for dialogs | exec shows no dialogs; liveness comes from `runner.json` | dropped, not needed |
| Tick, reconcile, revival | 3 attempts, no cooldown | cooldown 60, 300, 900 s; always the same thread | changes |
| Transcript metering and breaker | sums Claude transcripts; a hook denies tools | rollout `token_usage_record`; the runner stops the process | substitute |
| Blocked slot | `blocked` has no way back | `parked` returns through the queue | changes |
| Backpressure | detector never built | real `rate_limits` from the rollout | changes |
| Version gate and canary | closes the queue; canary never ran | doctor warns; contract tests against the real binary | substitute |
| Settlement, notify, status, digest | digest never built | built | carries over |
| Draft PR and writeback | `gh pr create --draft`, comments | a record of the branch, nothing else | dropped from P0 |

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
  wd -->|admit, revive| r1 & r2
  r1 -->|setup command, unsandboxed| wt
  r1 -->|codex exec / exec resume| c1[codex, thread A]
  wd -->|start| g[gate worker] -->|sandboxed verify| wt
  or -->|codex exec / exec resume| co[codex, orchestrator]
  c1 -->|sandboxed shell| wt[(worktree, branch soma/a)]
  c1 -->|MCP stdio| b1[bus, role lead]
  co -->|MCP stdio| b2[bus, role orch]
  b1 & b2 & or & r1 <--> st
  c1 -.->|rollout JSONL| r1
```

| flow | path |
|---|---|
| Work in | CLI or `soma_enqueue` → `fleet.json` → watchdog admission → runner → worktree, setup, turn 1 |
| Lead speaks | bus → `events/<id>.ndjson` → its runner, and `soma_inbox` |
| Orchestrator speaks | `soma_answer`, `soma_send` → `leads/<id>/mailbox.ndjson` → next bus reply, or the next resume |
| Spend | rollout → runner → `usage.json` → watchdog → `BUDGET_TRIPPED` → runner stops codex |
| Work out | COMPLETED → `completing` → gate worker → watchdog: `done` plus WRITEBACK_OK, or a fix round |

**State layout** (relative to the root; every write is atomic or a locked append):

| path | writer | reader |
|---|---|---|
| `codex-soma.json` | operator, `init` | everyone; re-read each tick |
| `state/fleet.json` | CLI, orch bus, runner, watchdog, under `fleet.lock` | everyone |
| `state/orch.lease` | bus, orch-runner, under `fleet.lock` | bus, watchdog, CLI |
| `state/queue.paused` | CLI, orch bus, runner (login failure) | watchdog |
| `state/halted.json` | `down --all`, until the next start | runner and gate worker: whatever is just being started ends again |
| `state/backpressure.json`, `state/watchdog.json` | watchdog | CLI, bus |
| `state/cursors.json` | `soma_inbox`, orch-runner, digest, under a lock | same |
| `events/<lead>.ndjson` | that lead's bus only | runner, inbox, digest |
| `events/fleet.ndjson` | runner, watchdog, CLI, orch bus, under a lock | inbox, digest |
| `leads/<id>/task.json`, `instructions.md` | runner, before turn 1 | bus, runner |
| `leads/<id>/tree.json` | runner, right after making the worktree: its folders, branch and base, and the files that say where git looks | runner, gate worker, `clean` |
| `leads/<id>/setup-files.json`, `aside/` | runner after `setup`; gate worker | whoever checks, or puts files back: gate worker, runner, `kill`, `down`, `clean`, one at a time under `gate.lock` (4.5) |
| `leads/<id>/runner.json` | runner: own pid and start time, codex pid and start time, children, phase, turn, last event time, last sign of life (`beat`) | watchdog, and whoever tidies up |
| `leads/<id>/usage.json` | runner | watchdog, bus, CLI |
| `leads/<id>/mailbox.ndjson`, `delivered.json` | orch bus, CLI, watchdog; claims by bus and runner, under `mailbox.lock` | bus, runner |
| `leads/<id>/turns.jsonl`, `stderr.log` | runner | `soma_transcript`, CLI |
| `leads/<id>/BUDGET_TRIPPED` | runner; watchdog as a backup (created with O_EXCL, and the creator writes the event) | runner, watchdog |
| `leads/<id>/STOP` (`{by, reason, at}`) | CLI, orch bus | runner; the watchdog when no runner is left |
| `leads/<id>/gate.json` | watchdog (starting), gate worker (running, stopped, done, error) | watchdog |
| `orch/` | orch-runner: the same files as a lead, for the headless orchestrator. `runner.json` also has `owed`: news that a turn was given and did not get to the end of | bus, CLI |
| `leads/<id>/tmp/` | the lead (its `TMPDIR`) | — |
| `worktrees/<repo>/<id>/` | git, setup, the lead | everyone |
| `logs/<name>.log`, `logs/<id>.setup.log`, `digests/` | tmux pipe, runner, watchdog | operator |

**Config defaults** (`codex-soma.json`; all limits and times are GUESSes, and the live runs were too small to set them by):

```json
{
  "max_leads": 2, "tick_ms": 5000, "admission_stagger_s": 15, "blocked_slot_minutes": 30, "stall_minutes": 30,
  "ask_wait_s": 20, "freeze_at_percent": 95, "setup_timeout_s": 900, "verify_timeout_s": 900,
  "forbid_trailers": true, "nudge_max": 3, "orch_wake_on": "urgent", "orch_coalesce_s": 10, "toast_batch_s": 10,
  "retry_delays_s": [30, 120, 600], "usage_limit_fallback_s": 1800, "meter_interval_s": 5, "stop_grace_s": 10,
  "mailbox_poll_ms": 1000, "blind_after_s": 30, "launch_grace_s": 15, "wake_debounce_s": 30, "lease_stale_s": 600,
  "lead": { "model": "gpt-6.3-astra", "effort": "high" },
  "orch": { "model": "gpt-6.3-astra", "effort": "high", "tokens": 3000000 },
  "revive": { "max": 3, "cooldown_s": [60, 300, 900] },
  "budgets": {
    "research": { "tokens": 2000000, "requests": 300, "active_minutes": 120 },
    "standard": { "tokens": 4000000, "requests": 600, "active_minutes": 480 },
    "iterate":  { "tokens": 8000000, "requests": 600, "active_minutes": 720 },
    "review":   { "tokens": 5000000, "requests": 600, "active_minutes": 600 },
    "babysit":  { "tokens": 2000000, "requests": 0,   "active_minutes": 0 }
  },
  "deny_read": ["~/.ssh", "~/.config", "~/**/.env*", "…"],
  "repos": { "example": { "path": "/abs/repo", "base_branch": "main", "setup": "npm ci", "env": [], "internet": false, "hosts": [], "web_search": false } }
}
```

`deny_read` adds to a built-in list (`lib/config.mjs`); `false` switches the list off, which is an error while any repository has internet or web search on. Per repository, `env` names variables of the operator that `setup`, the lead and the checks get, never values, and nothing that looks like a secret. `home` is "open" or "closed" and `read` adds paths for a closed lead (§7). `internet` needs `hosts`. Both `internet` and `web_search` are refused for now: one constant in `lib/config.mjs` is the single switch.

Every wait is a key, and fractions are accepted, so tests can shrink them. A repo entry may also override `model` and `effort`.

For scale: the four small tasks of the live runs (§10) took 7 to 13 model requests each and 25k to 42k tokens on our formula.

---

## 4. Lead lifecycle

### 4.1 Launch line

Start and resume use the same flags. This set ran OFFLINE for both, with our bus and gpt-6-luna: signed commit on the lead's own branch, forbidden writes denied, the soma tools offered in the first request, prompts starting with `-` delivered intact. With the real login and backend it has started four leads and an orchestrator, and resumed three of them (LIVE, U1).

```sh
codex exec [resume <thread_id>] --json --ignore-user-config --ignore-rules \
  --disable apps --disable plugins --disable goals --disable image_generation \
  --disable sleep_tool --disable unbounded_connection_retries \
  -m <model> -c 'model_reasoning_effort="<effort>"' \
  -c 'approval_policy="never"' -c 'default_permissions="soma"' \
  -c 'permissions.soma={extends=":workspace",filesystem={":slash_tmp"="read","~/.ssh"="deny",…,"~/.config/git"="read","<gitdir>/index"="write",…,"<common>/objects"="write","<common>/objects/pack"="read",…}}' \
  -c 'shell_environment_policy.set={TMPPREFIX="<root>/leads/<id>/tmp/zsh",HF_TOKEN_PATH="<root>/leads/<id>/tmp/no-huggingface-login",GIT_CONFIG_COUNT="5",…}' \
  -c 'allow_login_shell=false' -c 'agents.enabled=false' \
  -c 'web_search="disabled"' -c 'skills.include_instructions=false' \
  -c 'features.code_mode.direct_only_tool_namespaces=["mcp__codex_soma"]' \
  -c 'tools.experimental_request_user_input.enabled=false' \
  -c 'mcp_servers.codex_soma={command="<node>",args=["<pkg>/bin/codex-soma-bus.mjs"],env={CODEX_SOMA_HOME="<root>",CODEX_SOMA_ROLE="lead",CODEX_SOMA_LEAD_ID="<id>"},required=true,startup_timeout_sec=20,tool_timeout_sec=120,default_tools_approval_mode="approve"}' \
  -c 'developer_instructions="<instructions.md as a TOML basic string>"' \
  -- "<prompt>"
```

| detail | rule |
|---|---|
| cwd and stdin | cwd = worktree (exec refuses to start outside a git repo); stdin = `/dev/null` (exec reads any piped stdin to the end) |
| env | only `HOME PATH SHELL USER LOGNAME LANG TERM`, `CODEX_HOME` if set, and `TMPDIR=<root>/leads/<id>/tmp`. What `repos.<key>.env` names goes into `shell_environment_policy.set`, with the values that the operator's shell had at `up`; the checks and `setup` get it too |
| `HF_TOKEN_PATH` | a file that isn't there. The real login is closed to leads, and huggingface_hub takes only "there is none" for an answer: on a file that it can't open it ends, also when the model is on the disk (OFFLINE). Codex leaves out variables whose names look like secrets, so this one is set explicitly |
| `<gitdir>`, `<common>` | asked from git once, right after `git worktree add`, and recorded in `tree.json`; git renames duplicates, so the path is never built. Never asked from the worktree again: a forged answer would also widen the sandbox of the next turn |
| writable in `<gitdir>` | `index(.lock)`, `HEAD.lock`, `logs/HEAD`, `COMMIT_EDITMSG`, `ORIG_HEAD(.lock)`, `AUTO_MERGE(.lock)`, `MERGE_HEAD`, `MERGE_MODE`, `MERGE_MSG(.lock)`, `SQUASH_MSG`, `CHERRY_PICK_HEAD(.lock)`, `REVERT_HEAD(.lock)`: enough to commit, amend, reset, merge, revert and cherry-pick. Not `HEAD`, so a lead can't leave its branch; not `commondir`, `gitdir`, `config.worktree` or anything new. `git commit <file>`, stash and rebase need more and fail (OFFLINE) |
| writable in `<common>` | `refs/heads/soma/<id>(.lock)`, its log, `objects` without `objects/pack` and `objects/info`, and `lfs` where Git LFS is used. The operator's `git push` takes large files from there. Also `packed-refs.lock`, but not `packed-refs`: without it git can't end a cherry-pick, and gives its author to the next commits (OFFLINE) |
| git settings for the lead's shell | `gc.auto=0`, `maintenance.auto=false`, `core.fsmonitor=false`: a lead must not tidy up the operator's repository. `commit.gpgsign=false`, `tag.gpgsign=false`: it can't read the key (§4.5) |
| permission profile | it replaces `sandbox_mode` and the writable roots, and has to be passed on every resume. What is in it: §7 |
| internet | `network={enabled=true,mode="limited",domains={"<host>"="allow",…}}`, always with `--enable network_proxy`. Without the proxy codex ignores the list and lets everything out, local sockets included (OFFLINE). `leadArgv` and `orchArgv` refuse to build anything else |
| the soma tools | without `direct_only_tool_namespaces` the model only learns that a server exists and has to look its tools up; the other two settings remove a question tool that nobody answers and a sleep tool (OFFLINE) |
| ref format | refuse unless `rev-parse --show-ref-format` says `files`; the roots above do not fit reftable |
| `-c` syntax | dotted keys must not contain quoted segments; pass inline tables instead (OFFLINE) |
| orchestrator | same line with a profile that extends `:read-only`, with the same `deny_read`, nothing writable and no network, `--skip-git-repo-check`, cwd = the state root, role `orch` and `CODEX_SOMA_ORCH_SESSION` in the bus env |

### 4.2 Statuses

Slots are held by `running`, `waiting` and `completing`. A runner process exists only for the first two. Finished work whose repository isn't in the settings any more holds none: nobody knows then what its check may read. It stays `completing` with the reason `unknown-repo`, a person is told once, and it is checked when the entry is back.

| from | to | by | when |
|---|---|---|---|
| — | `queued` | CLI, `soma_enqueue` | task validated |
| `queued` | `running` | watchdog | a slot is free; rows with `resume: true` go first, then oldest first |
| `running` | `waiting` | runner | turn ended with an unanswered question |
| `waiting` | `running` | runner | answer or message arrived |
| `waiting` | `parked` (needs-input) | runner | waited `blocked_slot_minutes` |
| `running` | `parked` (budget, usage-limit, stalled, unmeasured) | runner | see 4.4 |
| `parked` | `queued`, `resume: true` | watchdog, `soma_resume` | the reason cleared (§6), or someone resumed it |
| `running` | `completing` | runner | COMPLETED filed and the turn ended |
| `completing` | `done` | watchdog | the gate passed |
| `completing` | `running` | watchdog | first gate failure: reasons go to the mailbox, the runner is relaunched. Not a revival |
| `completing` | `running` | watchdog | the gate passed, but a message came while the checks ran: the lead reads it and files COMPLETED again |
| `completing` | `failed` | watchdog | second gate failure |
| `running` | `failed` | runner | setup failed, ERROR filed, a failure class that ends the task, or its spending could not be measured three times in a row |
| `running`, `waiting` | `failed` | watchdog | revivals used up |
| any non-terminal | `killed` | CLI and `soma_kill` when no process is left; else the runner or the watchdog, on STOP | processes confirmed gone. The row keeps the given reason |
| `failed`, `killed` | `queued`, `resume: true` | `soma_resume` | same thread and worktree; `gate_rounds` restarts at 0 |

`done` is final. A new attempt at finished work is a new task with a new id.

### 4.3 Before the first turn

| step | what | on failure |
|---|---|---|
| 1 | take `runner.lock`; end what a dead predecessor left: the recorded codex and children, and orphans that work in the worktree | exit |
| 2 | if the row has no worktree: check the ref format and base branch, refuse if `soma/<id>` exists, record branch and base in the row, then `git worktree add`. After a crash in the middle, that record shows that the half-made tree is ours: it is cleared and made again, unless the branch has commits | SETUP_FAILED, `failed` |
| 3 | if the repo has `setup` and it has not succeeded here yet: `/bin/sh -c "<setup>"` in the worktree, outside the sandbox, with a timeout, output to `logs/<id>.setup.log`. While no turn has run, the tree is reset first, so that a failed setup can be tried again | SETUP_FAILED, `failed` |
| 4 | the setup must not have changed or added files that git sees; what a lead had left uncommitted before does not count | SETUP_FAILED `dirty-tree` with the files. `npm ci` is safe; `npm install` may rewrite the lockfile |
| 4b | COMPLETED or ERROR was filed after the row last moved, by a runner that died before it could act on it: act on it now, without a turn | |
| 5 | thread recorded: resume with pending messages, or with "you were interrupted". Otherwise start with the task prompt | 4.6 |

Steps 3 and 4 happen only before the first turn. A `setup` that the operator adds later would run scripts that the lead may have changed, outside the sandbox: it is skipped, and the log and `status` say so. After every turn, and before every check, the git folder is put in order. The files that say where git looks are as they were: a lead can't write them, so this is for the day when that turns out to be wrong. Where a lead may write a file there is a file, and not a link, a pipe or a folder: codex starts no sandbox when a writable path goes through a link, and git follows it (OFFLINE). And the folder `refs/heads/soma` exists: git deletes it when it packs the last ref in it, which it does by itself after a fetch, and a lead can't make it again. A file named `_.lock` keeps it there, and goes with the last worktree.

### 4.4 After each turn: the first matching rule wins

| # | condition | action |
|---|---|---|
| 1 | STOP exists | `killed`, exit |
| 2 | COMPLETED filed this turn | `completing`, exit |
| 3 | ERROR filed this turn | `failed`, exit |
| 4 | BUDGET_TRIPPED exists | `parked` (budget), exit |
| 4b | the runner stopped codex because nobody could see what it used (§6) | `parked` (unmeasured), exit; the third time in a row `failed` |
| 5 | the runner did not stop codex itself, and there was a `turn.failed`, a non-zero exit or a signal | classify (4.6) |
| 6 | open question with an answer in the mailbox | resume with the answer |
| 7 | open question, no answer | `waiting`; poll the mailbox |
| 8 | undelivered messages | resume with them |
| 9 | none of the above | resume with a nudge; after `nudge_max`, STALLED and `parked` (stalled) |

- A lead that finishes on its last token is complete, not parked. COMPLETED and ERROR close any open question.
- The events that belong to a move are written before the row moves. A crash in between repeats them instead of losing them.
- Exit code 0 never means success: a run in which every step failed still exited 0 (LIVE).
- HARNESS and MILESTONE reset the nudge counter.
- A turn with no event for `stall_minutes` raises STALLED once. Time the machine slept does not count, here or in the meter: the time between two looks counts for at most a minute. Nothing is stopped: it may be a long build, and the orchestrator decides.
- The runner enforces the budget itself, with the same function as the watchdog, so a lead has a breaker even when the watchdog is down.
- After every resume the `thread.started` id must equal the row's. `exec resume` with something that is not a UUID exits 0 and silently starts an empty thread (OFFLINE).
- **Stopping codex:** SIGINT, up to 10 s, SIGKILL, then kill every recorded child whose pid and start time still match. The runner refreshes that list on every meter pass, and keeps all that codex ever started. When a runner is in trouble itself, for example because it can't write or read any more, it stops its codex first, from what it remembers: nobody else would count what that uses. Then it ends what else is left (§7), and writes LEAD_DEAD if it still can. The runner also remembers that it stopped codex: after SIGINT the exit code is 1, with neither `turn.failed` nor `turn.completed` (OFFLINE).
- Codex runs in a session of its own. When its runner dies, it goes on until it next prints an event, and then ends with exit code 101 (OFFLINE). So the next runner stops the recorded codex, and what it started, before it resumes the thread.
- Resuming after any of these signals in the middle of a command works; the model sees that call as aborted. Codex refuses a second process on a live thread ("already has an active writer") (both OFFLINE).

### 4.5 Completion gate

`codex-soma gate <id>` runs the checks as a separate process and writes `gate.json`; the watchdog starts it and acts on the result. All checks run every time, so the one fix round gets every reason at once.

| check | fails when |
|---|---|
| commits | no commit on the branch since `base_sha` |
| clean tree | `git status --porcelain` prints anything, ignoring files that an earlier verify run of ours created. It runs inside the verify sandbox with the recorded folders, because git starts the filters that a repository's settings name |
| own branch | the branch ref is a link of git's to another branch (`ref: …`). A lead can write its ref file. A symbolic link never gets here: it was replaced by a branch at the same commit |
| trailers | `forbid_trailers` is on and a commit of the lead has a `Co-Authored-By:` or "Generated with" line, in any case |
| verify | the command exits non-zero or times out |

The commits of a lead are those since `base_sha` that are in neither the base branch nor a remote branch. It may merge a newer base branch, and what comes with that is somebody else's: it is not held against the lead, and it is not signed again, which would make copies of it.

The verify command sees what whoever takes the branch would have: what is committed, and what `setup` has made. After `setup` its files are written down with size and time (`setup-files.json`). They stay, whatever is in them by then: a test database changes each time the tests run. The verdict counts those that changed (`setup_changed`), and the digest says so. Before the command runs, everything else in the worktree is moved to `leads/<id>/aside/`, and back afterwards. It is moved inside the sandbox, because a link that the lead has left in the way would lead out of the worktree. The list of names is written first, so after a crash whoever comes next puts everything back: the next check or runner, `kill`, `down` or `clean`. A check that has to stop is asked first, and does so itself. When it was killed, the watchdog has another worker do it before the task is said to be over (`codex-soma gate ID --put-back`), and says where the files are if that fails. Only one process at a time checks or puts back (`gate.lock`): what one has just put back, another would take for something that the check has made. When the command fails, the reason names what it ran without. `setup` is never run again: by then the scripts it calls may be the lead's.

The verify command is the task's `verify_hint` (source `task`), else the last HARNESS's `verify_command` (source `lead`), else nothing (source `none`, check skipped).

It runs as `codex sandbox -P soma -c 'permissions.soma={extends=":workspace",filesystem={":slash_tmp"="read","~/.ssh"="deny",…}}' -C <worktree> -- /bin/sh -c '<command>'` with the lead's `TMPDIR`: no network, no model, and the exit code comes through (OFFLINE). Killing `codex sandbox` leaves the command running, so it gets its own process group and a timeout kills the whole group (OFFLINE).

| outcome | effect |
|---|---|
| pass | the commits are signed if the operator's git signs: each is made again with `git commit-tree -S` from the same files, message, names and dates, in the operator's repository, and the branch moves to them if it still is where it was. Moving it is the one step that writes files a lead can write too, so it happens inside the sandbox. If that fails, the task is done and says so. VERIFY, WRITEBACK_OK, `done`; a toast with branch, commits and verify result, batched over `toast_batch_s` |
| first failure | VERIFY, GATE_FAILED `final: false`; a mailbox message of kind `gate` with the exact reasons; row → `running`; runner relaunched |
| second failure | VERIFY, GATE_FAILED `final: true`, `failed` |
| the worker dies three times | treated as a final failure with that as the reason |

The row keeps `gate_rounds` and the last `gate_result`. Rounds start again after a resume, so a verdict also carries the row's `launched_at` and counts only while both match. Without that, an old pass would let through commits that nobody checked.

When `codex sandbox` itself ends by a signal, something outside stopped the check: that is an error and is tried again, not a failure of the lead. A signal inside the sandbox arrives as exit code 128 + n (OFFLINE).

### 4.6 Failure classes

An `error` event alone is not a failure: retries arrive as `error` too ("Reconnecting... 1/5"). Only `turn.failed`, a non-zero exit or a signal counts.

| class | matched on | action |
|---|---|---|
| usage-limit | `hit your usage limit` | `parked` (usage-limit) until every window that the rollout's newest `rate_limits` show as full (95 % or more) has reset. When none is full, or its reset has passed, the numbers don't explain the limit: 30 min. The other window may have a week to go. The rollout records those numbers even on this failure if the server sends them (OFFLINE); the real backend is **UNVERIFIED** (U2) |
| auth | `401 Unauthorized`, `sign in again` | `failed`, LEAD_FAILED, and the queue is paused until the operator logs in and runs `queue resume`. Real wording **UNVERIFIED** (U3) |
| network | `Connection failed` | wait 30 s, 2 min, then every 10 min, with no attempt limit |
| transient | `high demand`, `last status: 429`, and any text no other class matches | wait 30 s, 2 min, 10 min, then `failed` |
| thread-busy | stderr `already has an active writer` | stop the old process, retry once |
| thread | the stored id is not a UUID, the `thread.started` id differs after a resume, or stderr `no rollout found for thread id` | stop codex, `failed` at once |
| bus | stderr `required MCP servers failed to initialize` | `failed` at once |
| config | exit 2, or exit 1 with no `thread.started` | `failed` at once |
| crash | any other signal, or exit 101 | the runner exits; the watchdog revives |

A bus that dies in the middle of a turn is not restarted; every later call fails with "Transport closed" (OFFLINE). The turn then ends without a report, and the nudge starts a new one with a new bus.

Every `failed` from this table writes LEAD_FAILED with the class.

---

## 5. Bus

### 5.1 Roles and wire

| role | set by | tools |
|---|---|---|
| `lead` | `CODEX_SOMA_ROLE=lead` and `CODEX_SOMA_LEAD_ID` | the four lead tools only |
| `orch` | anything else | all orchestrator tools, always listed. Everything but `soma_adopt` and `soma_status` refuses a caller that does not hold the lease |

- Newline-delimited JSON-RPC 2.0 on stdio; diagnostics on stderr. Echo the client's `protocolVersion`.
- Unknown methods get error -32601. Codex 0.174 sends `server/discover` before `initialize`, and that answer is enough (LIVE).
- Results are `{content:[{type:"text",text:<JSON>}]}`. Expected failures are `{ok:false,error:{code,message}}`, never a protocol error. Codes: `NOT_HOLDER`, `LEAD_FORBIDDEN`, `UNKNOWN_LEAD`, `BAD_ARGUMENT`, `BAD_STATE`, `LOCK_TIMEOUT`, `CORRUPT_STATE`.
- The bus runs outside the sandbox. It never executes anything and never accepts a path or a lead id from a lead.
- It exits on stdin end and on SIGTERM; killing codex does not kill it (OFFLINE). It keeps no state in memory: a new bus starts with every turn.
- Clamps: strings 2000, question 1000, arrays 20 items of 512, payload 8 KiB.

### 5.2 Lead tools

```jsonc
// Every successful lead reply also carries:
//   "messages": [{ "id", "kind": "answer"|"message"|"budget", "text", "question_id": null }]
soma_task       {} → { ok, id, title, brief, repo, worktree, branch, base_branch, base_sha, verify_hint,
                       harness, budget: { class, tokens, requests, active_minutes, used }, messages }
soma_report     { type, payload } → { ok, event_id, clamped, messages }     // the six types of 5.4
soma_checkpoint { note } → { ok, event_id, messages }                       // MILESTONE with checkpoint: true
soma_ask        { question, options?: string[], recommendation?: string }
                → { ok, question_id, status: "ANSWERED", answer, messages }
                → { ok, question_id, status: "NO_ANSWER_YET",
                    instruction: "End your turn now. You will be resumed with the answer.", messages }
```

HARNESS is refused, naming the field, when the id is unknown or disabled (H5), the class is not that harness's own, `max_iterations` is over its cap, or it is not the first HARNESS and `supersedes` is not true. One question is open at a time; a new one replaces it.

### 5.3 Orchestrator tools

| tool | input (★ required) | reply (besides `ok`) |
|---|---|---|
| `soma_adopt` | `force` | `lease_seq`, `wake` (tmux or pull), `stolen_from`, `contract` (text of `orchestrator.md`), `unread` |
| `soma_release` | — | `released` |
| `soma_status` | `lead` | `leads[]`, `counts`, `slots`, `paused`, `frozen_until`, `watchdog_alive`, `lease` |
| `soma_inbox` | `limit` (50), `mark_read` (true) | `events[]`, `remaining` |
| `soma_enqueue` | `tasks`★ `[{id★, title★, repo★, brief★, verify_hint, base_branch, budget_class, source}]` | `added[]`, `skipped[{id,reason}]` |
| `soma_answer` | `lead`★ `answer`★ `question_id` | `message_id`; refuses if no question is open or the id differs |
| `soma_send` | `lead`★ `message`★ | `message_id` |
| `soma_kill` | `lead`★ `reason`★ | `status` |
| `soma_resume` | `lead`★ `note` | `status`; works on `failed`, `killed` and `parked` |
| `soma_budget` | `lead`★, at least one of `tokens` `requests` `active_minutes` | `budget`; works at any time, before or after a trip |
| `soma_queue` | `action`★ (pause, resume, status) | `paused` |
| `soma_transcript` | `lead`★ `lines` (80, max 400) | `text`, at most 40k characters |
| `soma_digest` | — | `markdown` |

`soma_budget` raises each given cap **to at least** that value: it takes the new cap, not the increase, and a repeated or lower value changes nothing. If the lead is tripped and the caps no longer trip, it is un-parked. The tool description must say so.

### 5.4 Events: the one list

`lib/events.mjs` exports this table as `EVENT_TYPES`. The bus, runner and watchdog refuse a type that is not in it, and a test checks every event name in `prompts/` against it. **Urgent** wakes the orchestrator (wakes within `orch_coalesce_s` are combined) and raises a toast. **Batched** waits for the next `soma_inbox`. Three readers keep their own cursors and never move another's: `orch` (`soma_inbox`), `orch-wake` (the orch-runner's wake decision) and `toast` (the watchdog).

| type | written by | payload (★ required) | class |
|---|---|---|---|
| STARTED | lead | `note` | batched |
| HARNESS | lead | `harness_id`★ `budget_class`★ `max_iterations` `autonomy` `verify_command` `plan_summary` `supersedes` | urgent, no toast |
| MILESTONE | lead | `note`★ `checkpoint` | batched |
| NEEDS_INPUT | lead | `question_id`★ `question`★ `options` `recommendation` | urgent |
| COMPLETED | lead | `summary`★ `paths` `verify_output` `followups` | batched |
| ERROR | lead | `message`★ `tried` `unblock` | urgent |
| TELL | CLI | `text`★ | urgent, no toast |
| SPAWNED | watchdog | `attempt` `resume` | batched |
| SETUP_FAILED | runner | `reason`★ (branch-exists, base-missing, ref-format, sandbox, exit, timeout, dirty-tree) `files` `exit_code` `log` | urgent |
| VERIFY | watchdog | `status`★ (pass, fail, timeout, none) `source`★ (task, lead, none) `exit_code` `secs` `setup_changed` | batched |
| GATE_FAILED | watchdog | `round`★ `final`★ `reasons`★ | urgent when `final`, else batched |
| WRITEBACK_OK | watchdog | `target` (branch) `ref` `head` `ahead` `signed` `verify` `verify_source` | batched, with toast |
| BUDGET | runner, watchdog, orch-runner | `pct`★ (80, 100) `by` `used` `caps`; `lead` is null for the orchestrator itself | 80 batched, 100 urgent |
| PARKED | runner | `reason`★ `until` `question_id` | batched |
| STALLED | runner, watchdog | `kind`★ (no-report, quiet, unknown-repo) `nudges` `minutes` `repo` | urgent |
| LIMITED | watchdog | `reason`★ (threshold, usage-limit) `window` `used_percent` `resets_at`★ | batched, with toast |
| LEAD_DEAD, REVIVED | watchdog; LEAD_DEAD also by a runner that can still say why it dies | `attempt`★ `tail` `error` | batched |
| GAVE_UP | watchdog | `attempts`★ `reason` | urgent |
| LEAD_FAILED | runner | `class`★ `message`★ | urgent |
| KILLED, RESUMED | CLI, orch bus | `by`★ `reason` or `note` | batched |
| DEMOTED | whoever takes the lease | `from`★ `to`★ `seq`★ | batched |
| METER_BLIND | runner, orch-runner | `thread_id`★ `stopped` `times` `note`; `lead` is null for the orchestrator itself | urgent when `stopped`, else batched |
| WATCHDOG_ERROR | watchdog | `phase`★ `error`★ | batched, with toast |
| FLEET_DRAINED | watchdog | `counts`★ | urgent |

### 5.5 NEEDS_INPUT round trip

| step | who | what |
|---|---|---|
| 1 | lead | calls `soma_ask` |
| 2 | bus | appends NEEDS_INPUT, then polls the mailbox for `ask_wait_s` |
| 3a | bus | answer in time: returns `ANSWERED` in the same turn |
| 3b | bus | otherwise returns `NO_ANSWER_YET`; the lead ends its turn |
| 4 | runner | row → `waiting`; codex is not running, so nothing is spent |
| 5 | orchestrator | woken by the event, calls `soma_answer` |
| 6 | runner | claims the answer, resumes with `ANSWER to question <question_id>: …`, row → `running` |

If the lead keeps polling instead of ending its turn, the meter bounds the cost. In the one live case so far, step 3b went as planned: the lead ended its turn, and the answer started it again (LIVE, U5).

**Delivery.** `claim` marks messages with the turn that takes them; `confirm` runs when that turn completes; a turn that dies returns its claims to pending. A message can arrive twice, never zero times, and carries an id so the lead can ignore a repeat. A veto or correction reaches a working lead only with its next bus reply.

### 5.6 Lease

| | headless orchestrator | interactive session |
|---|---|---|
| holder id | `CODEX_SOMA_ORCH_SESSION`, minted by `codex-soma orch`, the same for every turn | the caller's `thread_id`, from `_meta["x-codex-turn-metadata"]` on each tool call (OFFLINE). Hosts that send none: an id per bus process |
| adopt, heartbeat, release | the orch-runner process, every 30 s, also between turns; never the per-turn bus | the tool calls themselves |
| stale when | the runner's pid and start time are gone, or no heartbeat for 10 min | the matched pane is gone, or no heartbeat for 10 min |
| wake | the runner starts a turn | keystrokes if the pane matched, else toast and pull |

- Never key on a codex pid; it changes every turn.
- **Pane match:** `TMUX` and `TMUX_PANE` arrive through `env_vars` and count only if `ps -o tty= -p <ppid>` equals the pane's `#{pane_tty}`. That holds for `codex --no-daemon`. The shared daemon has no tty, and it also updated itself to 0.179.0 while the CLI stayed at 0.174.0 (OFFLINE), so the runbook tells interactive orchestrators to use `--no-daemon`.
- A steal (`force`, or a stale lease) writes `seq + 1` and DEMOTED; the old holder's next call gets `NOT_HOLDER`.
- A process with `CODEX_SOMA_LEAD_ID` set can never adopt.

---

## 6. Watchdog

One tick every `tick_ms`, single instance by lock. Every phase is fast: it reads files, asks tmux, and starts processes without waiting for them. Each phase runs per lead in its own try; a failure is one WATCHDOG_ERROR event and the tick goes on. A tick that fails as a whole, on a full disk for example, is reported in the log, and the next one comes. When the list of tasks is damaged, WATCHDOG_ERROR says so, what still works and how to repair it. When `env` names a variable that this watchdog was started without, it says so once.

| # | phase | does |
|---|---|---|
| 1 | census | reads config, fleet, `runner.json` files and the tmux session list. If tmux cannot be read it skips phase 2 |
| 2 | revive | `running` and `waiting` rows whose runner is gone (pid and start time) and was launched more than `launch_grace_s` ago, or ten times that while its tmux pane is alive. A runner that shows up after all was not dead: its attempt is given back |
| 2b | orchestrator | a headless lease whose process is gone: start the orchestrator again, after 15, 60, 300 and 900 s. One that ended in good order has given its lease back |
| 3 | budget | backup for the runner: caps reached and no BUDGET_TRIPPED yet → create it |
| 4 | gate | `completing` rows: start a gate worker, or act on its result (4.5). On STOP: ask the worker to stop, end what is left, have files put back, then `killed` |
| 5 | unpark | see below |
| 6 | limits | freeze or thaw admission |
| 7 | admit | one row per tick if not paused, not frozen, a slot is free and the stagger has passed. A row whose base branch is `soma/<id>` of another task waits until that task is `done`. If that one fails or is killed meanwhile, the digest puts the waiting row under "Needs you". When it had already failed or was killed as the row was queued, that is written down in the row (`base_over`), and it starts at once |
| 8 | settle | nothing queued or active → FLEET_DRAINED once, digest file |
| 8b | locks | `packed-refs.lock` in a repository with leads, unchanged for a minute of ticks → removed. A lead's git that was killed can leave it behind, and the operator's git would wait for it for ever |
| 9 | notify | toasts per §5.4, from its own cursor; finished tasks batched over `toast_batch_s` |

**Revive.** LEAD_DEAD, then relaunch after 60, 300 and 900 s; the fourth death is GAVE_UP and `failed`. A death while `running` uses an attempt; one while `waiting` does not. The new runner resumes the recorded thread; with none yet, it starts from step 1 of 4.3.

**Unpark** (row → `queued`, `resume: true`):

| parked for | when |
|---|---|
| needs-input | an answer to the open question is in the mailbox |
| budget | the caps no longer trip; the flag file is removed |
| usage-limit | `parked_until` has passed |
| stalled | a new message arrived |
| unmeasured | never by itself: somebody has to remove the cause and `resume` it |

**Meter** (runner, every 5 s while a turn runs):

```
usage       = last token_usage_record.thread_token_usage in the thread's rollout   (cumulative, survives resume)
est_tokens  = (input - cached) + output + 0.1 * cached
requests    = number of token_usage_record lines
active_min  = sum of codex process run times, without the time the machine slept
```

The rollout is `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread_id>.jsonl`. At the end of a turn there is also `turn.completed.usage` (cumulative too). It is late, and after a SIGKILL and a resume it misses the killed turn's last request (OFFLINE); the rollout misses something when codex stops writing there. So the larger total counts, and on one thread it never goes down. When a turn ends without any number in a rollout, METER_BLIND says so once.

**When it can't be measured.** Without numbers no budget holds, so a turn is stopped (METER_BLIND with `stopped`, a notification, `parked` with `unmeasured`):

| the numbers are missing when | because |
|---|---|
| a turn has brought no number yet, also on a thread that had some before, and `blind_after_s` have passed since its third command or tool call finished | codex writes the number of a reply when the reply has ended. It starts the commands earlier, so a few of them prove nothing (OFFLINE) |
| later in a turn: codex has reported 5 more finished commands since the start of the turn than the rollout has got lines about finished ones, and that gap has opened since the last number | codex writes such a line before it reports the command, also for one that has failed (OFFLINE). So it no longer writes here |
| or the rollout has got two more replies of the model and 5 more finished commands since the last number | each reply has a number (OFFLINE) |

Commands without a new number prove nothing by themselves: one reply can be a script that runs many, and there is one number for all of them (OFFLINE). The rollout can also be far ahead of what the runner has read of codex's reports. So the two are only compared as totals since the start of the turn, where a rollout that is ahead can't look like one that stands still. Contract tests keep healthy leads safe: with eight commands in one reply, with forty at once, and with commands that finish before their reply has ended. The third such stop in a row fails the task; a turn whose numbers move starts the count again. The orchestrator takes no more turns, also when the watchdog starts it again, until somebody runs `codex-soma orch`. `blind_after_s` can't be more than 300, so that nobody switches this off with it.

**Budget verdict:** `pct = max(est_tokens / tokens, requests / requests_cap, active_min / active_cap)`, ignoring caps set to 0. The caps come from the row's own raised caps, else the harness's class, else the enqueued `budget_class`, else `standard`. A class with all three off is refused at load.

| pct | action |
|---|---|
| >= 0.8 | once per cap value: BUDGET 80 and a mailbox warning (runner) |
| >= 1.0 | BUDGET_TRIPPED and BUDGET 100, by whoever creates the file first; the runner stops codex and parks. Only `soma_budget` clears it |

The headless orchestrator is metered by the same functions against `orch.tokens`. At 100 % it takes no more turns, writes BUDGET 100 with `lead: null`, and a toast tells the operator.

**Limits.** For each window in the newest `rate_limits` of any lead: if `used_percent >= freeze_at_percent`, freeze admission until its `resets_at` (epoch **seconds**). With both frozen, take the later. A row parked for a usage limit freezes too. LIMITED is written once per freeze. Running leads are not stopped.

---

## 7. Safety model

The boundary is the macOS sandbox around the lead's shell commands. Prompts are not a boundary.

| a lead can | evidence |
|---|---|
| read the operator's files, except what `deny_read` closes. A closed lead: only its own files, its repository, git's settings, the tools on the `PATH`, and what `read` adds | OFFLINE |
| write its worktree, its git metadata, its own branch and its private `TMPDIR` | OFFLINE |
| add objects to the repo's shared object store, and delete those that git hasn't packed | OFFLINE |
| run any installed program offline, and call the bus | OFFLINE |

| a lead cannot | evidence |
|---|---|
| write elsewhere in the home folder, `/tmp` or the state root | OFFLINE |
| move `main` or another `soma/*` branch, or create a branch | OFFLINE, inside a real `codex exec` |
| change `.git/config`, `.git/hooks`, the files that say where git looks, or `.codex/` in the worktree | OFFLINE |
| delete or change packed history, or let the repository use objects from elsewhere (`objects/pack`, `objects/info`) | OFFLINE |
| get out by a link: in the place of a file or folder it may write, or of an `AGENTS.md` that codex reads | OFFLINE |
| leave its branch, or rebase | OFFLINE |
| read the places in `deny_read`: the usual ones of keys, logins, browser data and shell histories, and the `.env` files of other projects | OFFLINE, and tried again before every start: each path, the place it leads to, and one file for each pattern if there is one nearby |
| reach the network. With `internet` on, which is refused for now: only fetch from the listed hosts, and nothing on this machine | OFFLINE |
| push, or talk to the fleet's tmux server | OFFLINE |
| sign with the operator's key | OFFLINE |
| ask for more rights: `approval_policy="never"` and no rules are loaded | OFFLINE |
| start sub-agents, or use the operator's MCP servers | OFFLINE |
| use ChatGPT connectors | LIVE (U1): every agent of the live runs was offered codex's own `exec` and `wait` and the soma tools, and no other group |

**What a permission profile of codex 0.174 can enforce** (OFFLINE, in real `codex exec` turns, start and resume; contract tests K12 to K17)

| question | answer |
|---|---|
| Does a profile work for `exec` and `exec resume`? | yes, with `default_permissions`. It replaces `sandbox_mode` and the writable roots; codex doesn't remember it, so every resume needs it |
| Can reading be denied? | yes: folders, files, links to them, patterns, and paths that don't exist yet. The more specific path wins; a pattern beats every exception |
| Can one start from nothing? | yes, from `:minimal` instead of a profile that codex has ready |
| Can single files be locked inside a writable folder? | yes, against writing, replacing, moving and linking, also before they exist |
| Is the list of hosts kept? | only with the feature `network_proxy`. In the limited mode a host can be asked but nothing can be sent to it; other hosts, local addresses, sockets, DNS, UDP and raw TCP are closed |
| Does codex say when a key is misspelled? | **no**, not even with `--strict-config` |

**The rules that follow from it** (`lib/sandbox.mjs`)

1. Every lead and the orchestrator run with a profile on every turn. `deny_read` applies to all of them. An entry closes its name and the place that it leads to; a star in the last part of a name is looked up at each start. An entry that would close the repository or the state root is an error.
2. Git's settings stay readable, with the files that they include or name (hooks, ignore file, attributes, template), because git ends when it can't open one of the first and makes no commit when it can't start a hook. A file can only be opened at the place where it is (OFFLINE). So when one of these is behind a link, as with many collections of dotfiles, the lead's git gets one flat copy of the global settings (`GIT_CONFIG_GLOBAL`, `state/gitconfig-<hash>`).
3. There are two read modes, built by one pure function. *open*, the usual one: everything but `deny_read`. *closed*: `:minimal`, the worktree, the repository's git folder, git's settings, the tools on the `PATH`, `read`, and still nothing that is denied. Internet and web search always mean closed. `:minimal` brings along `/tmp` and `/var/tmp`, for writing too, so both are denied.
4. For `<x>/bin` on the `PATH`, `<x>` is opened, but in the home only if it is a toolchain, with `lib`, `libexec` or `include` next to `bin`. Other tools keep logins next to their programs, so only `bin` is opened there. The `PATH` of a lead and of the checks has only folders that open: programs of node stop at the first one that doesn't, and `npm test` then ends with 255 and no message (OFFLINE).
5. A network exists only with the proxy, the limited mode and named hosts. No command line can be built without them.
6. Because codex says nothing about a rule it ignores, the effect is tried: before each lead starts, and before each turn of the orchestrator, inside `codex sandbox` with the profile it will have, the denied paths, a marker file that always exists, and for a closed lead the fleet's state and the shared temp folders. If one of them opens, or if git can't read its settings, nothing starts. `doctor` does the same.
7. Our own checks run with the lead's limits and never with a network.

**Leftover processes.** A lead can end in many ways: done, failed, killed, given up, with its check or with the whole fleet. One routine ends what is left each time (`lib/leftovers.mjs`). It takes what the records name, `runner.json` and `gate.json`, and what works in the lead's worktree or temp folder without a parent, because nobody may have written that down: a command has a session of its own, so without its codex it is an orphan there (OFFLINE). It looks again until there is nothing more. When it could not look, or something is still there, nobody says that the lead has stopped: `kill` and `down` say what it is, and the watchdog raises WATCHDOG_ERROR. It needs neither the list of tasks nor the settings, so `down --all` works when those are damaged.

It never ends an app bundle, tmux, screen, zellij, another user's process or anything above ourselves. And never what was started after the lead's life, because then somebody else is at work in there, such as the operator who looks at the result. A runner or check that ended in good order has lived until its last note, because it tidies up last. One that was cut short has until a minute after its last sign of life; both give one at least every 20 s, also in a long wait. As long as its runner, its codex or its check runs, the lead lives. And it never lives longer than its task (`finished_at`): whoever ends one tidies up first (`endOfLife`). No look at a lead moves its last sign of life. The lead's log names pid, program and folder of each. A program that moves away and loses its parent between two looks of the runner isn't found.

**Residual risks**

| risk | handling |
|---|---|
| A secret that is not in `deny_read` can be read, and whatever a lead reads goes to the model provider | the list only has places that are known, and README and RUNBOOK say so. It can be extended, and `home: "closed"` needs no list. No credentials in the lead's env |
| With internet on, a page or a package can try to steer the lead | the lead is then always closed, hosts are named and can only be fetched from, web search is a separate switch, and nothing is pushed or merged |
| With internet or web search on, a lead could try to get a stored login from the macOS keychain and give it away | **open**: both are refused until that is measured |
| All leads write one object store. One that means harm could delete what git hasn't packed yet, usually the latest commits | packed history is locked, and git packs by itself from time to time. A clone per lead would remove the rest, and is first on the list for later (§11.1) |
| A lead changes where git finds a repository's settings, and git, codex or we run its programs outside the sandbox | closed: it can't write those files (contract tests K2, K15), our commands use recorded folders, `status` runs inside the sandbox, and the files are put back after every turn (`escape.test.mjs`) |
| The operator runs git or an editor inside a lead's worktree | the RUNBOOK says not to, and `codex-soma clean` replaces `git worktree remove` |
| Moving another lead's branch | closed by D2, no rename needed; contract test K2 keeps it closed |
| `verify` runs code the lead may have changed, and with source `lead` the lead chose the command | sandboxed, no network; the digest labels the source |
| H4 and H6 are judged only by the lead itself | digest says so; an independent reviewer pass is on the list for later (§11.1) |
| `setup` runs outside the sandbox | operator-written, config file only, before the lead has touched the worktree |
| Backlog text and repo files are untrusted input to a model | sandbox; briefs are quoted as data in the prompt |
| The operator's global `AGENTS.md` still reaches leads | doctor reports it |
| Codex updates change behaviour | doctor warns off 0.174.x; the contract tests re-prove these tables |

**Standing rules in code:** no bypass flag anywhere in the source (a test greps for them); no push, merge or PR command; `~/.codex` is written only by `init --register`.

---

## 8. Modules: the TDD contract

**Conventions.** Pure functions where possible. Anything touching time, processes, tmux or git takes `deps`; a missing dep throws `E_DEPS`. Unexpected conditions throw `SomaError` (exported by `lib/paths.mjs`) with a `code`. Times are epoch ms unless a name ends in `_s`.

```ts
Row   = { id, title, repo, brief, verify_hint, base_branch, source, budget_class, caps: {tokens, requests, active_minutes} | null,
          status, reason, resume, parked_until, harness, verify_command, thread_id, worktree, branch, base_sha, setup_done,
          attempts, not_before, nudges, launched_at, question: {id, text, asked_at} | null, gate_rounds,
          gate_result: {round, pass, reasons, verify: {status, source, exit_code, secs, setup_changed?}, facts, verify_files, at} | null,
          base_over,   // was the task whose branch it is cut from already failed or killed when this one was queued?
          created, updated, started_at, finished_at }
Event = { id, ts, type, lead: string | null, payload }
Msg   = { id, ts, kind: "answer" | "message" | "budget" | "gate", text, question_id, from }
Usage = { input, cached, output, requests, est_tokens }
Rate  = { at, primary: Window | null, secondary: Window | null }   Window = { used_percent, window_minutes, resets_at_s }
Facts = { head, ahead, dirty: string[], signed, trailers: string[] }
```

### 8.1 Core (`lib/`)

| module | exports | errors and rules |
|---|---|---|
| paths | `resolveHome(env)`, `paths(home)`, `ensureTree(home)`, `isValidId(s)`, `SomaError` | field names as in `lib/paths.mjs`; add `setupLog(id)`, `lead(id).gate` and `orch` (the folder `<root>/orch`, same field names as a lead). `E_HOME_RELATIVE`, `E_BAD_ID`. Ids match `^[a-z][a-z0-9-]{0,63}$` and are not `orch`, `watchdog` or `fleet` |
| config | `DEFAULTS`, `loadConfig(home) → {config, warnings}`, `settingsOf(home)` (the defaults when the file is damaged, for all that stops or tidies up), `variablesIn(config) → names` | missing file → defaults; `E_CONFIG_JSON`; `E_CONFIG_INVALID` names the key. Enforces `ask_wait_s <= 25`, no all-off budget class, absolute repo paths, `setup` a string, `env` a list of names without secrets or our own |
| fsutil | `readJson(file, {missing})`, `writeJsonAtomic(file, value)`, `withLock(file, fn, {timeoutMs, deps})`, `appendNdjson(file, obj)`, `readNdjson(file, {fromOffset}) → {records, nextOffset, skipped}` | `E_CORRUPT` for bad JSON, never "empty"; `E_LOCK_TIMEOUT`. Lock published with `link(2)`; taken over only when the recorded pid is dead or its start time differs; an unreadable lock is never stolen. A torn last line is left for the next read |
| events | `EVENT_TYPES`, `isUrgent(event)`, `wantsToast(event)`, `appendEvent(home, stream, {type, lead, payload}, deps) → Event`, `readStream(home, stream, {sinceId})`, `unread(home, consumer, {limit}) → {events, cursors, remaining}`, `commitCursors(home, consumer, cursors)`, `clampPayload(type, payload) → {payload, clamped}` | `E_EVENT_TYPE`, `E_EVENT_PAYLOAD`. Id `<13-digit ms>-<4-digit seq>-<pid36>`, minted under the stream lock and greater than that stream's last id. One cursor per stream; it moves only to the last event returned |
| fleet | `readFleet(home)`, `updateFleet(home, fn) → {fleet, result}`, `validateTask(input, config) → {ok, row}` or `{ok:false, reason}`, `enqueue(fleet, inputs, config, now) → {added, skipped}`, `transition(row, to, {reason, now, patch})`, `slotsUsed(fleet)`, `tryAcquireSlot(fleet, id, config)`, `nextQueued(fleet)`, `waitsFor(fleet, row) → {id, status, stuck}` or null, `holdsSlot(row)`, `NO_REPO` | `E_TRANSITION` for any edge not in 4.2. Reasons: `invalid-id`, `duplicate`, `unknown-repo`, `brief-too-long` (16 KiB), `bad-budget-class`. `nextQueued` returns `resume` rows first, and leaves out a row whose base is the branch of another task that isn't done (`waitsFor`). No write when nothing changed |
| backlog | `parseBacklog(markdown, {repo}) → {tasks, errors: [{line, message}]}` | `- [ ] id: title`, indented lines are the brief, an optional `verify:` line becomes `verify_hint`; `[x]` items are skipped |
| lease | `readLease(home)`, `acquire(home, holder, {force, deps})`, `heartbeat(home, holder_id, deps)`, `release(home, holder_id)`, `isStale(lease, deps)` | `acquire` returns `{ok, lease, stolen_from}` or `{ok:false, holder}`; the others throw `E_NOT_HOLDER` |
| harness | `loadRegistry()`, `resolveHarness(idOrName)`, `validateHarness(payload, {previous}) → {ok, harness}` or `{ok:false, error}`, `budgetFor(row, config) → {class, tokens, requests, active_minutes, source}`, `mostTokens(row, config)`, `raiseBudget(row, given, config)` | reads `prompts/harnesses.json`; `enabled: false` is refused. `budgetFor` applies `row.caps`. `mostTokens` is the most that a task can use, whatever class its lead chooses |
| usage | `findRollout(codexHome, threadId)`, `createTail(path) → {poll() → {usage, rate, tools, unpaid: {replies, tools}}}`, `createWatch(blindAfterMs) → {isBlind(live, commands, runningMs), moved}`, `parseRolloutLine(line)`, `estTokens(u)`, `budgetVerdict(usage, activeMin, budget) → {state: "ok" or "warn" or "trip", by, pct}`, `pressure(rates, {freezeAt, now}) → {freeze, until, window}` | unknown line types are ignored; a file that shrinks restarts the tail |
| mailbox | `post(home, lead, msg)`, `pending(home, lead)`, `claim(home, lead, {turn, by}) → Msg[]`, `confirm(home, lead, turn)`, `unclaim(home, lead, turn)` | under `mailbox.lock`; two claimers never hold the same message at once |
| bus | `createBus({role, home, lead, orchSession, deps}) → {handle(message) → response or null, close()}`, `callerId(message, fallback)`, `serve(bus, {input, output})` | `handle` never throws; `soma_ask` uses `deps.sleep`, so tests do not wait |

### 8.2 Runtime (`lib/`)

| module | exports | errors and rules |
|---|---|---|
| codex | `tomlString(s)`, `tomlValue(v)`, `isThreadId(id)`, `leadArgv({threadId, prompt, model, effort, profile, webSearch, shell, tmp, instructions, bus: {node, script, env}})`, `orchArgv(…)`, `leadEnv(env, {tmp})`, `pick(env, names)`, `plain(text)`, `parseEvent(line)`, `renderEvent(event)`, `classifyFailure({exitCode, signal, failedMessage, stderr, sawThread, rate, now, fallbackMs}) → {class, message, until?}` or null, `run(file, args, {cwd, env, timeoutMs, group, logFd, signal}) → {code, signal, stdout, stderr, timedOut, aborted}`, `runCodex({argv, env, cwd, turnsFile, stderrFile, onEvent, onEnded, graceMs, deps}) → {pid, done, stop(reason)}`, `descendants(pid, deps)`, `familyOf(root, known, deps)`, `orphansIn(places, {since, until}, deps)`, `sweep(recorded, deps)`, `endLeftovers({known, places, since, until}, deps) → [{pid, program, cwd}]` | `E_THREAD_ID` for a stored id that is not a UUID. `tomlString` is `JSON.stringify` plus escapes for DEL and lone surrogates. `run` never rejects; `code` is null when the command did not end by itself. `stop()` follows 4.4. When a line of codex can't be written down or acted on, codex is stopped, and `done` has the error as `trouble`. No bypass flag can be produced |
| sandbox | `limitsOf(home, config, repo, {env, common}) → Limits`, `profileOf(limits, {writable, locked, readOnly})` (pure), `toolFolders(PATH, home)`, `runSandboxed(argv, {dir, tmp, env, limits, writable, locked, readOnly, more, timeoutMs, signal})`, `stillReadable(limits, {dir, tmp, env, writable, locked}) → paths`, `mustHold(limits, …)` (rejects), `errorIn(stderr)` | `Limits = {closed, denied, git, readable, hosts, webSearch, unnamed, shell, shut}`: `shell` goes into the environment of the lead's commands, `shut` are the folders that were taken off the `PATH`. `E_SANDBOX` when the sandbox didn't come to an end of its own, `E_PROFILE` for a network that is not allowed |
| worktree | `prepare({repo, repoKey, id, base, home, begun, onBegin}) → Tree`, `recordTree(home, id, tree)`, `readTree(home, id)`, `restoreGitFolder(tree) → names`, `writableRoots(tree)`, `lockedFiles(tree)`, `dirtyFiles(tree, {tmp, env, limits} or {untouched: true})`, `runSetup({tree, command, log, timeoutMs, env, signal}) → {ok}` or `{ok:false, reason, files, exit_code}`, `branchFacts(tree, {tmp, env, limits}) → Facts`, `signCommits(tree, head, {tmp, env, limits}) → head`, `inCommit(tree, commit) → {files, dirs}`, `discard(tree, {alsoBranch, force, sandbox, ours, ignored, precious}) → names` | `Tree = {dir, branch, base, base_sha, gitdir, common, dotgit, files}`. `E_NOT_A_REPO`, `E_BRANCH_EXISTS`, `E_REF_FORMAT`, `E_BASE_MISSING`, `E_DIR_EXISTS`, `E_GIT`, `E_TREE`, `E_BRANCH_FORGED`, `E_UNSAVED` (lists what `discard` would delete for good), `E_SIGN`. Under a per-repo lock; no fetch in P0. After a lead has worked, nothing here asks the worktree where git's folders are, and git looks at its files only inside the sandbox. `Facts` also has `fork` (where the lead's own commits begin), `on_branch`, `plain`, `wants_signature` and `sign_error` |
| aside | `recordSetup(tree, file)`, `ignoredFiles(tree, {record, commit, dirty}) → names`, `changedSince(tree, record) → number`, `putAside(tree, {record, aside, commit, sandbox}) → names`, `putBack(tree, {aside, sandbox})`, `isAside(files)`, `giveBack({home, id, env}, deps)` | only what is in `commit` and what setup has made stays. `giveBack` is `putBack` for whoever comes after a check that was killed: under `gate.lock`, and without any settings of the repository. `E_ASIDE` names the folder where files are that could not be put back |
| leftovers | `endOfLife(files, row, deps) → time`, `endAll(files, {until, known, say}, deps) → {ended, left, unsure}`, `troubleOf(id, result) → sentences`, `recordOf(file)`, `lineAbout(process)`, `logTo(file)` | the one clean-up of §7. `files` is `paths(home).lead(id)` or `.orch`. `until` is required (`E_BAD_ARGUMENT`), and comes from `endOfLife`. `left` is what is still there, `unsure` why nobody could look |
| verify | `resolveVerify(row) → {command, source}`, `runVerify({dir, command, tmp, timeoutMs, env, limits, signal, deps}) → {status, exit_code, secs, tail}`, `judgeGate({branch, facts, verify, missing, config, ignore}) → {pass, reasons}` (pure), `isAbout(row, gate)`, `runGate({home, id, env, signal, deps})` (the worker) | status is `pass`, `fail`, `timeout` or `none`. All reasons together fit into one mailbox message. One worker per task at a time (`gate.lock`); one that is stopped puts back what it had moved, and its try is not counted |
| tmux | `serviceEnv(env, {home, socket, names})`, `createTmux({socket or socketPath, run}) → {list(), kill(name), newSession({name, cwd, env, argv, log}), sendLine(pane, text), paneTty(pane), screen(pane), capture(name, lines), attachArgv(name)}` | never the default socket. `list()` returns `null` when unreadable, which is not "empty". Exact `=name` targets; text and Enter are separate calls; read everything back |
| agent | `BUS`, `agentDeps`, `createOnce(file, value)`, `stopReason(file)`, `Agent`, `alone(make, {files, deps})` | what the two runners share: one codex thread, run turn by turn, watched, metered and stopped. Whatever error ends one, its codex ends first |
| runner | `decideAfterTurn({row, turn, events, question, pending, flags, config}) → {action, …}`, `renderInstructions(template, facts)`, `taskPrompt(task)`, `resumePrompt({why, messages})`, `runLead({home, id, env, deps})` | `decideAfterTurn` is pure, with a test per row of 4.4 and 4.6. `runLead` rejects only when the runner itself is in trouble, and the watchdog then revives |
| orch-runner | `shouldWake(events, config) → boolean`, `orchPrompt(events)`, `runOrch({home, env, deps, fresh, force})` | wakes on urgent events that `orch_wake_on` allows, never on trouble of its own |
| watchdog | `tick(deps) → {actions, errors}`, `loop(deps)`, `defaultDeps({home, env})` | phases in the order of §6, none of them awaiting a child; a corrupt `fleet.json` stops all actions and raises a toast |
| notify | `toast({title, body}, deps)`, `canType(screen)`, `wake({lease, text, deps}) → {delivered, why}` | types only into an empty composer, and re-checks the tty before every keystroke; 30 s debounce |
| digest | `UNMEASURED`, `LOOK_AT`, `composeDigest({fleet, events, now}) → markdown`, `writeDigest(home, markdown, now) → path` | labels verify source `lead` as "lead-proposed check", and H4 and H6 as judged by the lead only; includes a paste-ready checklist |

What the CLI and the orchestrator can do to the fleet is one set of functions, `createControls({home, by, deps})` in `lib/bus.mjs`.

### 8.3 CLI

`init [--register]`, `doctor`, `up`, `down [--all]`, `orch "<instruction>" [--new] [--force]`, `orch --stop`, `tell`, `enqueue --file tasks.json`, `enqueue --markdown backlog.md --repo KEY`, `status [--json]`, `digest [--write]`, `events [--lines N] [--follow]`, `answer`, `send`, `kill`, `resume`, `budget ID [--tokens N] [--requests N] [--active-minutes N]`, `queue [status|pause|resume]`, `peek ID [--lines N]`, `attach`, `clean ID [--branch] [--force]`; internal: `runner ID`, `gate ID [--put-back]`, `watchdog [--once]`, `orch-runner [--new] [--force]`.
Exit codes: 0 ok, 1 usage, 2 this machine cannot run it, 3 refused because of fleet state. `up` first prints the worst case: for every unfinished task the most that it can use, with raised caps and its own class, plus the orchestrator. `kill` returns when the lead has stopped, and names what it could not end. For a finished task it ends what is still running of it, or says that it is over. `clean` refuses when files are not committed, or commits not in the base branch with `--branch`. Files that git ignores and `setup` hasn't made count as well when the task failed or was killed; when it is done, they are only named.

### 8.4 Changed since the first draft

| area | change |
|---|---|
| Row | `verify` is now `verify_hint`; new `caps`, `resume`, `parked_until`, `verify_command`, `setup_done`, `launched_at`, `gate_rounds`, `gate_result`; `budget_extra_tokens` is gone |
| Statuses | `parked` returns through `queued`, and a parked lead has no runner; `completing` → `running` or `failed` are new edges; `done` cannot be resumed |
| Turn rules | COMPLETED and ERROR come before BUDGET_TRIPPED |
| Events | one table with classes (§5.4). `VERIFY_FAILED` → `GATE_FAILED`, `BLOCKED` → `PARKED`, `BACKPRESSURE` → `LIMITED`; `AUTH` and `NETWORK` are gone; new `SETUP_FAILED`, `VERIFY`, `TELL` |
| Tools | `soma_budget` raises caps to at least the given values, no actions; `soma_writeback` is gone |
| Who does what | the runner runs setup and enforces the budget; a worker process runs the gate |
| Config | every wait is a key; `orch.tokens`; `repos.<key>.setup`, `.model`, `.effort` |
| Runtime | the worktree is described once in `tree.json`, and functions take that record instead of a folder; `lib/agent.mjs` is new; a gate verdict carries `launched_at`; a failed setup starts over; events come before the move they belong to; sleep counts as nothing |
| Signatures | `runSetup`, `judgeGate`, `runGate`, `resolveVerify`, `defaultDeps`, `validateHarness(payload, {previous})`, `callerId`; paths `setupLog`, `lead().gate`, `orch` |

---

## 9. Test plan

| level | drives | needs | runs |
|---|---|---|---|
| unit | every export in §8, one file per module | nothing | `npm test` |
| integration | the real runner, watchdog, bus and CLI with `test/fixtures/fake-codex.mjs` | git | `npm test` |
| tmux | sessions, revive, attach on a throwaway socket | tmux; skipped when missing | `npm test` |
| contract | the **real** `codex` binary with `test/fixtures/fake-provider.mjs` | codex 0.174; skipped otherwise | `npm run test:contract` |

**`fake-codex.mjs`** parses our argv, starts the bus it was given, follows a script (tool calls, a commit, a sleep, a chosen exit code or failure text) and writes a rollout with token and rate-limit records. It exits 2 on any flag the real CLI does not have.

**Rules:** tests set `CODEX_SOMA_HOME`, `CODEX_HOME` and `CODEX_SOMA_TMUX_SOCKET` to temporary values and fail if any resolves to `~/.codex-soma`, `~/.codex` or `~/.soma`, or to a socket in use by a real fleet.

### 9.1 The real codex against a scripted server

The contract tests (`test/contract/`) run the real `codex` binary against `test/fixtures/fake-provider.mjs`, which plays the model. They are the gate before any live run. They need no login and no quota, and they found holes in this plan that no unit test would have found.

| question | answer |
|---|---|
| What must the server speak? | One endpoint: `POST <base_url>/responses`, plain JSON in, `text/event-stream` out. Codex made no other request (no model list, no websocket, no compression, no auth) when configured with `model_providers.fake={name="fake",base_url="http://127.0.0.1:<port>/v1",wire_api="responses"}` and `model_provider="fake"` |
| What does it send? | three events per reply: `response.created` with `response.id`; `response.output_item.done` with one item; `response.completed` with `response.id` and `usage` |
| How do code-mode tool calls look? | the item is `{type:"custom_tool_call", call_id, name:"exec", input:"<JavaScript>", status:"completed"}`. Inside the script, shell is `tools.exec_command({cmd})` and our bus is `tools.mcp__codex_soma__soma_report({…})`. Output comes back as `custom_tool_call_output` in the next request's `input` |
| How fast? | 0.3 to 1 s per run |
| Kill and revive? | script a `sleep`, kill, resume; the next request shows what the model would see |
| Budget trip? | the script chooses the `usage` numbers, so a trip is exact |
| Limits and failures? | rate-limit headers (`x-codex-primary-used-percent`, `-window-minutes`, `-reset-at`, same for `secondary`) land in the rollout; status 429, 401 or 500 gives the real client's error text |
| What can it not prove? | the real login, the real backend's wording and headers, compaction, cost, or how a model behaves |
| Main risk | the wire format can change with a Codex release, so the suite is pinned to 0.174 and skipped, loudly, on others |

Minimal script that makes the real codex commit, report and finish (ran in 0.5 s, 3 requests):

```js
[ { js: "const r = await tools.exec_command({cmd: 'echo hi > a.txt && git add a.txt && git commit -q -m \"feat: a\"'}); text(r.output);" },
  { js: "text(await tools.mcp__codex_soma__soma_report({type: 'COMPLETED', payload: {summary: 'done'}}));" },
  { text: "finished" } ]      // js → custom_tool_call "exec"; text → an assistant message, which ends the turn
```

What they assert:

| # | assertion |
|---|---|
| K1 | the launch line of 4.1 works for start and for resume; instructions appear once |
| K2 | commit, amend and soft reset on `soma/<id>` work; other branches, new branches, `main`, `.git/config`, `/tmp`, home and DNS are denied |
| K3 | a user-level allow rule has no effect |
| K4 | the user config's MCP servers, notify and trusted hooks do not run; a repo's `.codex/config.toml` server does not start |
| K5 | a bus that starts slowly is present in the first request; a broken bus fails before any request |
| K6 | a 20 s `soma_ask` returns within one model request |
| K7 | SIGINT leaves no child process; resume works after SIGKILL |
| K8 | usage-limit, 401, 429, 5xx and refused connections classify as in 4.6 |
| K9 | a second process on a live thread is refused |
| K10 | Codex adds nothing to `config.toml` |
| K11 | every tool call carries the caller's `thread_id` |
| K12 to K16 | what our permission profile closes and keeps open, on a real start and resume: the table in §7 |
| K17 | without internet a lead reaches nothing, not even this machine; the launch line for internet reaches the listed hosts, and only to fetch |
| K18 | a repository or a state folder behind a link works, and a link that a lead leaves in the git folder leads nowhere |
| K19 | a closed lead gets its work done and reads nothing else |

---

## 10. Live smoke runs

Done on 23 December 2026, after the contract tests had passed, and all of them passed. They used gpt-6-luna at low effort in throwaway repositories. [smoke/](smoke/README.md) has a page for each run, with what it cost and what it brought up.

| step | what | passes when |
|---|---|---|
| S0 | one lead, one commit, one `soma_report`, through the real runner | the thread starts with the real login; the commit is signed; `usage.json` matches the rollout; a grep of the rollout finds no connector tools; `~/.codex/config.toml` keeps its hash |
| S1 | `enqueue --markdown` with 2 items, `orch "Answer from the notes in …"`, `up` | two leads overlap in time |
| S2, in the same run | item 2 must ask a question whose answer is in the notes | NEEDS_INPUT, `soma_answer`, the lead resumes and uses the answer |
| S3, in the same run | both finish | gate passed twice, two WRITEBACK_OK, FLEET_DRAINED, digest written |
| S4 | SIGKILL one runner mid-turn | LEAD_DEAD, cooldown, REVIVED on the same thread, no orphan process |

---

## 11. Scope, risks and open points

### 11.1 Later, in this order

1. A clone per lead. Today all of them write one object store, where one gone wrong could delete what git hasn't packed yet (§7).
2. An independent reviewer pass: a second, read-only `codex exec` that judges the diff against the brief, for H4 and H6. Until then those harnesses are graded only by the lead.
3. GitHub and Jira comments, draft PRs, fetch before branching; then H5.
4. `codex app-server` leads with true mid-turn steering.
5. Extra writable roots per repo, several accounts, Linux.

Small things that are known and wait for their turn. The first four are in the RUNBOOK, under *Known limits*:

| what | until then |
|---|---|
| While the settings are damaged, a lead that finishes can't be checked and fails after three tries, about 3 minutes. One that needs a new runner is given up after its fourth death, about 20 minutes. Both could wait instead | the operator is notified; after the repair, `resume` continues them (OFFLINE) |
| A background program that leaves its lead's folders and loses its parent between two looks of the runner isn't found | it goes on until somebody ends it |
| When the orchestrator's thread is lost, the tokens of the old and the new one aren't added up | `orch.tokens` holds for each thread |
| Deleting the state root without `down --all` ends the leads and the orchestrator, but not the watchdog, which makes the folder anew, nor what the leads had left in the background (OFFLINE) | the RUNBOOK says in which order to do it |
| No live lead has filed STARTED, although the contract asks for it | nothing depends on it; it could go |

### 11.2 Known risks

| risk | note |
|---|---|
| Base branches are local refs; P0 never fetches | the operator updates them; RUNBOOK says so |
| `down` leaves leads running but unwatched | the runner's own budget breaker still applies; RUNBOOK says so |
| Budget numbers are guesses | start with `max_leads: 2`; set them by the `usage.json` of real tasks. The live runs were too small for that |
| No mid-turn channel to a silent lead | a lead that calls no tool hears nothing until its turn ends |
| Tools that write caches in the home folder (npm, cargo, gradle) fail in the sandbox | do that work in `setup` |
| The fix round may start with our own verify leftovers | the gate records files its verify run created and ignores them |
| One Codex account | one usage limit stops every lead at once; that is what the limits phase is for |
| Codex offers its update in the operator's own TUI | an update changes the binary under the fleet; doctor warns, contract tests re-check |

### 11.3 What only real use can show

| # | point | state |
|---|---|---|
| U1 | the full launch line with the real login, including `--ignore-user-config` and connectors off | **LIVE**, 23 December 2026, in S0, S1 and S4 |
| U2 | what a real usage-limit failure prints, and whether the real backend sends the limit numbers with it | **UNVERIFIED** until the first real occurrence; until then the 30 min fallback |
| U3 | wording of a real login failure | **UNVERIFIED** until the first real occurrence; unknown text is treated as `transient`, then `failed` |
| U4 | developer instructions survive automatic compaction in a long thread | **UNVERIFIED**; a long lead run will show it |
| U5 | leads end their turn on `NO_ANSWER_YET` instead of polling | **LIVE**, 23 December 2026, in S1: once, on gpt-6-luna |
| U6 | cost and behaviour of gpt-6.3-astra at high | **UNVERIFIED**; the first real task will show it, in `usage.json` |
| U7 | two leads in parallel on one account | **LIVE**, 23 December 2026, in S1: for 19 s |
| U8 | `init --register` against a real `config.toml` | **UNVERIFIED**, only tried in a scratch home; the operator decides |
| U9 | whether a lead can read a stored login from the macOS keychain | **UNVERIFIED**; needs a test on a real keychain. Until then internet and web search are refused |
