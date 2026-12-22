# Runbook

How to operate codex-soma day to day. `codex-soma help` lists every command; the [README](README.md) covers installing.

## Know this first

- **Nothing is fetched.** A lead starts from your *local* copy of the base branch. Update it yourself before you queue
  work: `git -C /Users/me/app pull`.
- **`codex-soma down` stops only the watchdog.** Leads that are running go on, unwatched: nobody revives them, checks
  their work or notifies you. Their budgets still hold, because each lead's own runner enforces them. `down --all` stops
  the leads and the orchestrator too.
- **H4 and H6 results are graded by the lead that made them.** H4 is work that no command can check, H6 is a report. An
  independent reviewer is planned, but isn't there yet. The digest marks these tasks. Read them before you use them.
- **A finished task is a branch**, `soma/<id>`, in your repository. Nothing is pushed or merged, and nothing is cleaned
  up for you.
- **It uses your Codex quota.** `up` prints what the waiting tasks could cost at the very most, before it starts any.

## A normal run

```sh
codex-soma doctor
codex-soma enqueue --markdown backlog.md --repo app
codex-soma up
codex-soma orch "Answer from NOTES.md in /Users/me/app. Leave pricing to me."   # optional
codex-soma status          # as often as you like; it costs nothing
codex-soma digest          # what is done, what needs you
```

You get a desktop notification when a lead needs an answer, when tasks finish or fail, and when nothing is left to run.

Without an orchestrator you answer the leads yourself. With one, it answers what it can from your instruction and tells
you about the rest. Give it more instructions at any time: `codex-soma tell "Prefer the smaller change"`.

## Writing tasks

```markdown
- [ ] export-csv: Export the report as CSV
  Add an "Export" button to the report page. Keep the column order of the table.
  verify: npm test
```

| part | rule |
|---|---|
| id | lower-case letters, digits and `-`, starting with a letter. It names the branch. A second attempt needs a new id |
| brief | everything the lead has to know. It gets this text and the repository, not your backlog or your notes |
| `verify:` | one command that fails while the task isn't done. It runs without network, even if the repository has internet on, and sees only what is committed and what your `setup` command has made. So it has to build whatever it needs. Without it the lead proposes one, and the digest says so |

Variables that you have exported, such as `JAVA_HOME`, don't reach `setup`, the lead or the check unless you name them in the
settings: see [Environment variables](#environment-variables).

Finished items (`- [x]`) are skipped. A JSON file can say more. This task builds on the branch of another one:

```json
[{ "id": "export-xls", "title": "Export as Excel too", "repo": "app", "brief": "Add it to the same button.",
   "verify_hint": "npm test", "base_branch": "soma/export-csv" }]
```

Queue it with `codex-soma enqueue --file tasks.json`. There are more examples in [examples/](examples/).

A lead can't add single files of more than 512 MB, because git writes those straight into its packed history, which is
locked. Files in Git LFS are fine.

A task on the branch of another one starts when that one is done, and `status` says what it waits for. If the other one
fails or is killed, you decide: `resume` it, or `kill` the one that waits. To go on from what is there, queue a new task on
that branch: it starts at once.

Tasks that touch the same code belong in one task. Every lead starts from its base branch and works alone, so you would
have to merge two that conflict. A lead can read the branches of the others, but nobody tells it to.

**When is a task done?** When the lead says so and all of this holds: there is a commit on its branch, the worktree is
clean, no commit message has a co-author or "Generated with" line, and the verify command passes. If something is missing,
the lead gets one more round with the exact reasons. If you do want such lines in commit messages, set
`"forbid_trailers": false`.

**What does the check see?** What is committed, and what `setup` has made. Everything else in the worktree, such as builds and
files that git ignores, is moved aside while it runs and put back afterwards; if it fails, the reasons name those files. What
`setup` has made is used as it is by then, because tests may write to a database, for example. The digest says how many of
these files had changed.

So **commit what you want to keep.** If the result of a task is a file that git ignores, say in the brief where to commit it.

If your git signs commits (`commit.gpgsign`), the commits of a lead are signed after these checks, with your key and
nothing else changed. A lead can't read that key. If signing fails, for example because the key asks for a password, the
task is done all the same, and the digest, `status` and the notification say "NOT SIGNED" and why.

## When something needs you

`codex-soma status` shows one line per task.

| status | what happened | what to do |
|---|---|---|
| `queued`, waits for … | It builds on the branch of another task that isn't done yet | Nothing. It starts when the other one is done |
| `queued`, waits for …, which failed or was killed | The other one ended while this one was waiting | `codex-soma resume` the other one: this one starts when that is done. Or `kill` this one and queue it again under a new id: then it starts from the branch as it is |
| `completing`, can't be checked: … | Its repository is no longer in the settings, and they say what a check may read | Put the entry back. The checks then run by themselves |
| `waiting`, asks: … | The lead has a question. After 30 minutes it gives its slot back and shows as `parked` | `codex-soma answer ID "…"`. It goes on by itself |
| `parked`, out of budget | It reached a cap | `codex-soma budget ID --tokens N`, where N is the new cap, not the increase. It goes on by itself. Or `kill` it |
| `parked`, its spending can't be measured | Codex worked, but the runner found no numbers about its tokens, or no new ones. No budget holds without them, so it was stopped | Usually Codex was updated and writes them in another way, or `CODEX_HOME` isn't the folder that it uses. `codex-soma doctor` names the version. When that is fixed: `codex-soma resume ID`. The third time in a row the task fails |
| `parked`, says nothing | It ended several turns without a report | `codex-soma peek ID`, then `codex-soma send ID "…"`. It goes on by itself |
| `parked`, usage limit | Your Codex account hit its limit | Nothing. It goes on after the reset |
| `failed`, the lead reported: … | It says why it can't finish | Remove the cause, then `codex-soma resume ID "what changed"` |
| `failed`, checks failed twice | `codex-soma digest` shows the reasons. The work is on the branch | `resume` it with advice, which gives it two new rounds, or finish it by hand |
| `failed`, the checks could not be run | Three tries failed, some minutes apart. `codex-soma events` says why | `codex-soma doctor`, then `resume`. The work is on the branch |
| `failed`, setup: branch-exists | `soma/<id>` is already in your repository | Delete or rename that branch and `resume`, or queue the task under a new id |
| `failed`, setup: base-missing | The base branch doesn't exist locally | Create it, then `resume` |
| `failed`, setup: exit, timeout or dirty-tree | Your `setup` command failed, took too long or changed files that git tracks. Its output is in `logs/<id>.setup.log` | Fix the command in the settings, then `resume`. `npm ci` keeps the tree clean, `npm install` may not |
| `running`, the setup command … was not run | You added `setup` to a repository while this lead was already working. It runs outside the sandbox, so it is only run before a lead starts | If the lead needs it: `kill` it and queue the task under a new id |
| `failed`, setup: worktree | Git could not make the worktree, or somebody has removed it by hand. `codex-soma events` says which | Remove the cause and `resume`. If the worktree is gone, queue the rest as a new task with `"base_branch": "soma/<id>"` |
| `failed`, setup: sandbox | This Codex would let the lead read files that `deny_read` closes, or its sandbox doesn't start | `codex-soma doctor` tries the same and names the files. Usually Codex was updated: see *Updating Codex* |
| `failed`, auth: … | Codex is logged out. The queue is paused as well | `codex login`, `codex-soma queue resume`, `codex-soma resume ID` |
| `failed`, transient: … | OpenAI was in trouble for more than ten minutes | `resume` it later |
| `failed`, given up | Its runner died four times since the task was queued or resumed, also when it worked well in between | `codex-soma peek ID` and `leads/<id>/stderr.log` show why. Then `resume` |
| `failed`, thread: … | Its history is gone or damaged | Queue the rest as a new task with `"base_branch": "soma/<id>"` |
| `failed`, bus: … or config: … | Codex couldn't start | `codex-soma doctor`, and `leads/<id>/stderr.log` |

Files are relative to `~/.codex-soma`. `resume` always continues the same conversation in the same worktree. Its text
also answers a question that is still open.

To steer a lead that is working: `codex-soma send ID "…"`. It hears you with its next report or its next turn, not in the
middle of a command. If the message comes while its finished work is being checked, it goes back to work.

To stop it: `codex-soma kill ID "why"`. Its branch and worktree stay. When it says "stopped", nothing of the lead is running
any more; otherwise it names what it couldn't end. For a task that is over already, it ends whatever is still running of it.
Programs that you have started in its worktree after it was over are left alone.

A text that starts with a dash needs `--` before it: `codex-soma answer ID -- "-1 is fine"`.

To hold back new leads without touching the running ones: `codex-soma queue pause`, later `codex-soma queue resume`.

## Taking the results

```sh
git -C /Users/me/app log main..soma/export-csv
git -C /Users/me/app diff main...soma/export-csv
```

Always look at it from your own checkout, as above. A worktree belongs to its lead as long as the lead isn't finished. Don't
run git, an editor or anything else in there: those are the lead's files, and your programs aren't in its sandbox. When a
lead stops, background programs that were started in its worktree are ended, because nobody else would ever do it. Apps are
spared, and so are tmux, screen and zellij. `logs/<id>.log` names every program that was ended.

If the base branch moves on while a lead works, that is fine. You can have it merge: `codex-soma send ID "Merge main into
your branch and solve the conflicts"`. The checks look only at the lead's own commits.

Merge the branch however you like. Then clean up:

```sh
codex-soma clean export-csv --branch
```

This removes the worktree and the branch. If there are files that aren't committed, or commits that aren't in the base
branch, it lists them and changes nothing; `--force` deletes them anyway.

Files that git ignores, such as builds, go with the worktree when the task is done, and `clean` only names them: the results
of a task that is done have to be committed. When it failed or was killed they may be all there is, so they are listed like
the others, except for what `setup` has made.

Without `--branch` the branch stays. Please don't use `git worktree remove` for this, because it runs git inside the
worktree. A failed or killed task can't be resumed after `clean`.

## Stopping, sleeping, rebooting

| situation | what happens |
|---|---|
| `down`, later `up` | The watchdog catches up on whatever the leads did meanwhile |
| `down --all`, later `up` | Every lead continues its conversation, and a `setup` command or a check that was cut short runs again. Start the orchestrator again with `codex-soma orch` |
| the settings or `state/fleet.json` are damaged | `down --all` stops everything all the same, because it goes by what is running. `kill` needs the list of tasks, but no settings |
| reboot or crash | Nothing starts by itself: run `up`. Every lead continues, and so does the headless orchestrator if it was running |
| the Mac sleeps | Everything pauses and goes on when it wakes. The time isn't counted against any budget. For a long run keep it awake: `caffeinate -i` in another terminal |

## The orchestrator

**Headless** (`codex-soma orch`) is the simple choice. It runs only when something happens. It can read files, but change
nothing except through the fleet's own tools. `codex-soma attach orch` shows what it is doing, and `codex-soma orch --stop`
ends it.

It has a budget of its own, `orch.tokens` in the settings (3 million by default). When that is used up it stops answering
and you get a notification. Raise the number, and it goes on by itself. Or let it start over with an empty memory:
`codex-soma orch --stop`, then `codex-soma orch --new "…"`. The state of the fleet isn't lost with its memory.

When nobody can see what it spends, it stops answering as well, and `status` says so. Remove the cause, as for a lead, then run
`codex-soma orch --stop` and `codex-soma orch`.

**Interactive:** any Codex session of yours can take the fleet.

1. Once: `codex-soma init --register`. This changes `~/.codex/config.toml` and prints what it changed. Repeat it if you
   move this folder or change your Node version, because the entry names both.
2. In tmux: `codex --no-daemon`. Without that option Codex runs in a shared background process, and the watchdog can't
   tell which terminal is yours.
3. Tell it: "Call soma_adopt and follow the instructions it returns."

The watchdog then types a short line into that terminal when something is urgent, but only while its input is empty.
Outside tmux, or without `--no-daemon`, you have to ask it to look: "Check soma_inbox."

Only one orchestrator holds the fleet at a time. If another session has it, `codex-soma orch` refuses; `--force` takes it
over. A session that has been silent for ten minutes can be replaced without it.

## Settings

`~/.codex-soma/codex-soma.json` holds only what you want to change. It is read again every few seconds. A lead that is
already running picks up a new model at its next start. A new budget counts at once: a lead that is over a lower one is
parked, and one that reached the old one goes on. A new `setup` only counts for leads that haven't started.

```json
{
  "max_leads": 3,
  "lead": { "model": "gpt-6.3-astra", "effort": "high" },
  "repos": {
    "app": { "path": "/Users/me/app", "base_branch": "main", "setup": "npm ci" },
    "docs": { "path": "/Users/me/docs", "model": "gpt-6-luna", "effort": "low" }
  }
}
```

A lead chooses how to work, and that sets its budget. Whichever cap it reaches first stops it. Tokens are new input plus
output plus a tenth of the cached input.

| way of working | budget | tokens | requests | minutes |
|---|---|---|---|---|
| H1 one pass | `standard` | 4 million | 600 | 480 |
| H2 until a check passes, H3 test first | `iterate` | 8 million | 600 | 720 |
| H4 review its own work | `review` | 5 million | 600 | 600 |
| H6 research | `research` | 2 million | 300 | 120 |

These numbers are guesses until there is experience with real runs. Change them under `budgets`. All other settings, with
their defaults, are in [docs/plan.md](docs/plan.md) §3.

A budget only holds as long as the runner can see what is spent. It reads that from the files in which Codex keeps its
sessions. When there is nothing to read, it stops the lead instead of letting it go on unseen.

No new lead starts while 95 % of the account's five-hour or weekly limit is used.

### Environment variables

| | what they get from your environment |
|---|---|
| leads and checks | `HOME`, `PATH`, `SHELL`, `USER`, `LOGNAME`, `LANG`, `TERM`, `CODEX_HOME`. `TMPDIR` is a folder of their own |
| `setup` | the same, your own `TMPDIR`, and your ssh agent (`SSH_AUTH_SOCK`): it is your command, and may have to fetch something from a private repository |

Nothing else that you have exported reaches them. What your build needs besides, name in `env`, and all three get it:

```json
"app": { "path": "/Users/me/app", "env": ["JAVA_HOME", "ANDROID_HOME"] }
```

- These are names only. The values come from the shell in which you run `codex-soma up`, and `up` and `doctor` say when one of
  them isn't set there.
- A name that you add to `env` while the fleet runs does nothing until you have run `codex-soma down` and `codex-soma up`. The
  watchdog reminds you once.
- Names that look like a secret are refused: those with `KEY`, `TOKEN`, `SECRET`, `PASS`, `CREDENTIAL`, `AUTH`, `COOKIE` or
  `SESSION` in them, and with `PAT` or `DSN` as a word. **No filter knows every secret**, so look at what you name here:
  whatever a lead sees goes to the model provider. If a harmless name is refused, set it in the command itself, for
  example `verify: SESSION_DIR=build/tmp npm test`.
- With a closed home, the folder behind such a variable has to be in `read` as well.

Programs that use Hugging Face find your models, but no login. The file with the login is closed, and `HF_TOKEN_PATH` points
to one that doesn't exist, because the library gives up on a file that it can't open.

### What leads can't read

There is a built-in list: ssh, gpg and cloud keys, `~/.config` (except git's settings), `~/.npmrc`, `~/.netrc`, the logins
of Codex, Claude and some other AI, build and database tools, the data of browsers, Slack and VS Code, shell histories, and
the `.env` files of other projects. `lib/config.mjs` has all of it. **It only knows the usual places.** Add your own, as paths
or patterns:

```json
"deny_read": ["~/work/contracts", "~/**/*.pem"]
```

- If an entry is a link, the place it leads to is closed as well.
- A pattern also closes files in the leads' own worktrees, for example `~/**/.env`.
- Programs in a closed folder can't be used either. They are taken off the leads' `PATH`, and `doctor` names the folder.
- `~/.yarnrc.yml` is not on the list. It can hold a login, but yarn does nothing at all when it can't open that file. If yours
  has one and your leads don't need yarn, add it.
- `"deny_read": false` switches the list off, and then leads can read whatever you can.

The list is tried before every lead, before every turn of the orchestrator, and by `codex-soma doctor`: each path on it, the
place it leads to, and for each pattern one file that it matches, if there is one nearby. Files are only opened, not read.
If one opens, nothing starts.

Files are not everything. Programs ask macOS for the passwords in your keychain, and nobody has tested yet whether a lead can
do that. This is why leads have no network.

### A closed home

Usually a lead reads all your other files. For a repository with `"home": "closed"` it reads only its own files, the
repository, git's settings and the tools on your `PATH`. The checks run with the same limits.

```json
"app": { "path": "/Users/me/app", "home": "closed", "read": ["~/data/models"] }
```

- `read` adds what else it needs. Name the place where something really is: a lead can't follow a link out of its folders.
  That includes an `AGENTS.md` that is only a link to a file outside the repository.
- `/tmp` is closed as well. Test scripts that call `mktemp` without a name fail; `mktemp "$TMPDIR/x.XXXXXX"` works.
- Apple's git, make and cc complain about a cache file that they can't create. They work all the same.

### Internet

Leads have no network and no web search, and for now that can't be changed: `"internet": true` and `"web_search": true` are
refused, also by `codex-soma doctor`. It isn't proven yet that a lead can't get at passwords in the macOS keychain, a stored
GitHub login for example, and with a way out it could give them away. Everything else is ready:

```json
"app": { "path": "/Users/me/app", "internet": true, "hosts": ["docs.python.org"] }
```

- Hosts have to be named; there is no way to allow all of them. A lead can fetch from them, but not upload. The addresses it
  asks for can still carry something out, and whoever runs the host sees them. So name only hosts that you trust. `doctor`
  warns about well-known ones where anybody can publish, such as `github.com` or `registry.npmjs.org`.
- Programs on your Mac stay out of reach, also when a listed name points at it. A listed name that points at another device
  in your local network has not been tested, so don't rely on that.
- This was tried on the real internet once: npm and PyPI answered, and a host that wasn't listed was refused.
  `CODEX_SOMA_NET_TESTS=1 npm run test:contract` tries it again.
- The home is always closed then, and `deny_read` can't be off: a page or a package can contain instructions for the model.
- npm, pip, curl and node's own requests work. Python's `urllib` doesn't, because it is too strict for the certificate of
  the proxy in between.
- `"web_search": true` is a switch of its own. It closes the home in the same way.

Until then, and often anyway, a `setup` command is enough: it runs outside the sandbox and has your network.

## Updating Codex

This was built and tested against Codex CLI 0.174, and other versions may behave differently. Codex offers its updates in
your own sessions; skip them until this project has been tested with the newer version. `codex-soma doctor` warns when
the version isn't the tested one.

`npm run test:contract` checks everything the fleet relies on against the real `codex` binary, with a scripted model: no
login, no quota. It skips versions that nobody has looked at. To see what a newer one changed, run it on purpose:

```sh
CODEX_SOMA_ANY_CODEX=1 npm run test:contract
```

If everything passes, the fleet should work with that version. If not, the names of the failing tests say what changed.

A version that keeps its token numbers somewhere else can't run up a bill unseen: its leads are stopped and shown as `parked`,
because their spending can't be measured.

## Known limits

- **Commits that aren't packed yet.** All leads write into the git folder of your repository. What git has packed is locked,
  but a lead gone wrong could delete newer objects, usually the latest commits. `git gc` before a run packs them, and what you
  have pushed is safe anyway. A clone for each lead is planned.
- **Settings that stay damaged.** Leads that are at work go on, and you get a notification. But a lead that finishes in that time
  can't be checked and fails after about three minutes, and one that needs a new runner fails after about twenty. Repair
  `codex-soma.json`, then `codex-soma resume ID`.
- **Programs that move away.** When a lead ends, so does what it has left running in the background. A program isn't found if it
  leaves the lead's folders and loses its parent within the five seconds between two looks.
- **The orchestrator's budget** counts one conversation. If Codex loses that, the orchestrator goes on in a new one, and the
  count starts again from zero.
- **Deleting `~/.codex-soma` while the fleet runs.** The leads and the orchestrator end, but the watchdog goes on and makes the
  folder anew. Programs that a lead had left in the background go on too, and nobody can find them any more. So run
  `codex-soma down --all` first. When it has already happened, the same command still ends the watchdog, and `git worktree
  prune` in your repository removes the entries of the deleted worktrees.

## Where things are

| in `~/.codex-soma` | |
|---|---|
| `codex-soma.json` | your settings |
| `logs/<id>.log`, `logs/watchdog.log`, `logs/orch.log` | what was on the screen |
| `leads/<id>/turns.jsonl`, `stderr.log` | everything Codex printed for a lead |
| `leads/<id>/usage.json` | what it has used |
| `worktrees/<repo>/<id>` | its checkout |
| `events/`, `state/` | the fleet's memory. Don't edit it while something is running |
| `digests/` | one digest per day, written when nothing is left to run |

Two fleets on one machine need two folders and two tmux sockets: set `CODEX_SOMA_HOME` and `CODEX_SOMA_TMUX_SOCKET`.

To remove everything:

1. `codex-soma down --all`
2. `codex-soma kill ID` for every task that isn't finished
3. `codex-soma clean ID` for every task. It refuses when there is work that is nowhere else; `--force` deletes that too
4. `codex mcp remove codex_soma`, if you registered it
5. delete `~/.codex-soma`

The branches `soma/<id>` stay, unless you add `--branch` in step 3.
