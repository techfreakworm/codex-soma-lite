# codex-soma-lite

Run a fleet of OpenAI Codex CLI sessions on your own machine. You queue tasks. Each task gets its own session, called a
*lead*, which works alone on its own git branch and asks when a decision isn't its to make. A task counts as done when
your checks pass, not when the model says so. What you get is one branch per task. Nothing is ever pushed or merged.

A sibling of [claude-soma-lite](https://github.com/techfreakworm/claude-soma-lite), for Codex.

> **Status:** first version. The whole path from backlog to checked branch is tested with the real `codex` binary and a
> scripted model. With a live model it has run on one day so far: four small tasks on `gpt-6-luna` at low effort, on macOS
> with Codex 0.174. All four were done, and [docs/smoke/](docs/smoke/README.md) shows how. Nobody has seen yet how it does
> real work with `gpt-6.3-astra`, the usual model for leads, how it holds up in long threads, or what happens at a real usage
> limit or login error. Linux is untested, and internet for leads is still locked.

## How it works

```
backlog → queue → watchdog → one lead per task → checks → branch soma/<id>
                                 │        ▲
                              question  answer
                                 ▼        │
                           orchestrator, or you
```

- The **watchdog** is a small program without any AI in it. It starts leads, brings dead ones back, runs the checks and
  shows notifications.
- A **lead** is one Codex thread that is run turn by turn with `codex exec`. A small runner process starts each turn and
  stops the lead at its budget, or when it can't see what the lead spends.
- The **orchestrator** is a Codex session that answers the leads' questions and corrects a wrong approach. It is
  optional: you can do the same from the command line.

Everything the fleet knows is in plain files under `~/.codex-soma`, so after a crash or a reboot `codex-soma up` goes on
where it was.

## What you need

macOS, Node 24 or later, git, tmux, and Codex CLI 0.174.x, logged in. There are no npm packages to install. Linux is
untested.

## Quick start

```sh
ln -s "$PWD/bin/codex-soma.mjs" ~/.local/bin/codex-soma     # any folder on your PATH
codex-soma init                                             # makes ~/.codex-soma
```

Name your repository in `~/.codex-soma/codex-soma.json`. `setup` is optional: it prepares a fresh checkout, because
leads have no network.

```json
{ "repos": { "app": { "path": "/Users/me/app", "base_branch": "main", "setup": "npm ci" } } }
```

Write a backlog. The indented lines are the brief, and `verify:` is the command that decides whether the task is done:

```markdown
- [ ] export-csv: Export the report as CSV
  Add an "Export" button to the report page. Keep the column order of the table.
  verify: npm test
```

Then:

```sh
codex-soma doctor                                    # is everything in place?
codex-soma enqueue --markdown backlog.md --repo app
codex-soma up                                        # starts the watchdog, and with it the first leads
codex-soma orch "Answer from the notes in /Users/me/app/NOTES.md. Leave anything about pricing to me."
codex-soma status
```

`codex-soma help` lists all commands. [RUNBOOK.md](RUNBOOK.md) covers daily use and what to do when something goes wrong.
[examples/](examples/) has settings, a backlog and a task file to copy from.

## What a lead may do

Its shell commands run in Codex's own sandbox:

- It can write to its worktree, its own branch and a private temp folder. It can't touch other branches, your git
  settings or the fleet's own state.
- Its commits go into your repository. Packed history is locked there, but a lead gone wrong could delete objects that git
  hasn't packed yet. Your latest commits are only safe once they are also somewhere else, as always.
- It can't read the usual places of keys and logins: `~/.ssh`, `~/.aws`, `~/.config`, `~/.codex`, browser data, the `.env`
  files of other projects and more. That list only has places that are known, so add your own. One known place is missing
  on purpose: `~/.yarnrc.yml`, because yarn does nothing at all when it can't open that file. If you keep a login there,
  close it yourself. Before a lead starts, codex-soma tries whether the places really can't be opened.
- It **can read** all your other files, and what it reads goes to the model provider. If you have secrets in places that the
  list doesn't know, use `"home": "closed"` for the repository. Then a lead reads only its own files and tools.
- It has no network and no web search. Both are prepared but still locked: it isn't proven yet that a lead can't get at
  passwords in the macOS keychain, and with a way out it could give them away. The RUNBOOK says what it will look like.
- It can't push. Its commits are signed with your key only after your checks have passed.
- Your `setup` command runs outside the sandbox, before the lead's first turn. Only you can set it.
- Of your environment variables, `setup`, the leads and the checks get `PATH`, `HOME` and a few more, and no others: no
  exported secret, but no `JAVA_HOME` either. Name what your build needs in `env`, as the RUNBOOK shows.

[docs/plan.md](docs/plan.md) §7 has the full list, with the evidence for each point.

## Tests

```sh
npm test                 # everything, with a fake codex
npm run test:contract    # the same fleet on the real codex, with a scripted model: no login, no quota
```

Both need macOS. The fake keeps files closed with the same sandbox that Codex uses there, because no lead starts without it.

## More

- [RUNBOOK.md](RUNBOOK.md): how to operate it
- [examples/](examples/): settings, a backlog and a task file
- [docs/smoke/](docs/smoke/README.md): the runs with a live model, what they showed and what they cost
- [docs/plan.md](docs/plan.md): design, protocols and open points
- [docs/research/codex-cli-0.174.md](docs/research/codex-cli-0.174.md): what Codex CLI 0.174 really does, measured
