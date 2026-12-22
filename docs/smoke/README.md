# Runs with a live model

Everywhere else in this project the model is scripted. These three runs had a real one and the operator's own Codex login,
on 23 December 2026. All of them passed.

| run | what it shows | requests | counted tokens |
|---|---|---:|---:|
| [S0](s0.md) | One lead reads its ticket, does the work, commits it and reports. The commit is signed after the checks have passed | 7 | 25,549 |
| [S1](s1.md), with S2 and S3 in it | Two leads work at the same time. One has to ask for a port that is only in the operator's notes. The orchestrator finds it there and answers, and the lead goes on with it | 29 | 98,064 |
| [S4](s4.md) | The runner of a lead is killed while the lead's command is running. The watchdog starts another one, which ends what is left of the first and goes on in the same thread | 13 | 41,737 |
| together | four small tasks | 49 | 165,350 |

Counted tokens are what a budget counts: new input, output, and a tenth of the cached input.

- **Model:** `gpt-6-luna` at low effort for every lead and for the orchestrator. Codex describes it as a model for easier tasks.
- **Caps:** 250,000 counted tokens, 25 requests and 10 minutes for each lead, and 250,000 tokens for the orchestrator. No
  lead needed much more than half of any of them.
- **Machine:** macOS 27.2 on Apple silicon, Codex CLI 0.174.0, a throwaway repository and state folder for each run.
- **Settings that weren't the usual ones:** in S1 the second lead could start right after the first instead of 15 s later. In S4
  the watchdog looked every second instead of every five, and started the next runner after 10 s instead of 60. Otherwise the
  two leads would hardly have met, and the command would have been over before anybody came back to it.
- **Code:** the folders `lib` and `bin` with the git ids `8c7477b1…` and `22182211…`. `git rev-parse HEAD:lib HEAD:bin` prints
  the ids of what you have.

On the pages `<scratch>` stands for the folder of the run, session ids are replaced, and the usage limits of the operator's
account are left out.

## What they brought up

- In S1 one lead asked whether it may go on, because the ticket's command failed before it had done anything. The other three
  took that as normal. The contract for the leads now says that it is. No live lead has read that sentence yet.
- None of the four leads filed the report `STARTED`, which the contract asked for then. Nothing depends on it, so the contract
  no longer mentions it. It is still accepted.

## What nobody has seen yet

Real work with `gpt-6.3-astra`, which is the usual model for leads. Long threads. What Codex prints at a real usage limit or
login error. Linux. [docs/plan.md](../plan.md) §11.3 has the list, and says what will show each point.
