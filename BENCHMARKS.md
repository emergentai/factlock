# Benchmarks

factlock does not make an LLM check smarter: how well a check finds problems depends on its prompt and its model. What factlock claims is narrower:

- you stop paying for code that didn't change;
- a rerun on the same inputs is free and gives the same answer;
- every finding keeps its history, so you can see when it appeared and when it was fixed.

This page tests those claims by replaying a real project's history, the way CI would have run.

Everything here can be reproduced from [`bench/replay`](bench/replay/). The raw outputs are committed in [`bench/replay/results`](bench/replay/results/), one folder per project.

| Project | Language | Files reviewed | Status |
|---|---|---:|---|
| [jq](#replaying-40-commits-of-jq) | C | 18–19 | Measured |
| [Express](#express-and-fastify) | JavaScript | 7 | Measured |
| [Fastify](#express-and-fastify) | JavaScript | 32 | Measured |

| 39 commits after the first full review | Full review | factlock | Calls saved | Cost saved | Finding changes on files the commit didn't touch |
|---|---:|---:|---:|---:|---:|
| jq | 719 calls, $53.32 | 49 calls, $7.44 | **93%** | **86%** | **0** (of 134) |
| Express | 273 calls, $9.11 | 50 calls, $3.12 | **82%** | **66%** | **0** (of 124) |
| Fastify | 1,248 calls, $35.40 | 60 calls, $3.58 | **95%** | **90%** | **0** (of 89) |

## Replaying 40 commits of jq

**Setup.** [`bench/replay`](bench/replay/) runs a one-call-per-file security review ([`security.ts`](bench/replay/security.ts), Claude Sonnet 5.5) over every hand-written C file in [jq](https://github.com/jqlang/jq) (18 files growing to 19, about 13,700 lines; generated and vendored files are skipped). It reviews the oldest of jq's last 40 commits that touch `src/*.c` from scratch, then checks out each later commit in order and runs `factlock run`, keeping one store throughout, as CI with a cached `.factlock/` would.

**Baseline.** Without factlock, each commit means reviewing every file again. [`analyze.mjs`](bench/replay/analyze.mjs) prices that at each file's most recent review cost at that commit. (The cold run's own price, $0.77, is not used: it was discounted by the provider's prompt cache from an aborted earlier attempt, and a re-review of the same file cost about twice as much.)

### Results (39 commits after the cold run)

| | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Review every file at every commit | 719 | $53.32 | ~69 min (at the cold run's 106 s per commit) |
| **factlock** | **49** | **$7.44** | **32 min** |
| Saved | **93%** | **86%** | 53% |

- **Only changed files are re-asked.** A commit touching one file cost one call. A commit that changed only generated files cost nothing and took 0.1 s. A new source file was picked up and reviewed on its own.
- **The cost saving is smaller than the call saving** because the files that change most often (`jv.c`, `builtin.c`, `jv_parse.c`) are also the biggest. Wall time saves less again: a commit's one or two reviews run serially, where a full review runs 8 in parallel.
- **Finding history tracks real fixes.** Over the 39 commits, 68 findings appeared and 66 were resolved, leaving 38 open at the end. Several of jq's own security fixes resolved a finding factlock had reported *before* the fix landed:

| jq commit | Finding factlock reported before the fix, resolved by it |
|---|---|
| Fix signed-int overflow in `tokenadd` to prevent buffer overflow | `src/jv_parse.c`: the token buffer size is doubled with no overflow check; a very large token overflows `tokenlen` |
| Detect circular module imports to prevent stack overflow | `src/linker.c`: uncontrolled recursion on circular module imports |
| Fix one-byte over-read in BASE64_DECODE_TABLE (#3547) | `src/builtin.c`: the table has 255 entries but is indexed by any byte, so 0xFF reads past the end |
| Reject raw NUL bytes in the parser instead of silently truncating tokens (#3606) | `src/jv_parse.c`: a NUL byte in the input is treated as a literal character |
| Fix undefined behavior on out-of-range array index in has() and del() (#3560) | `src/jv_aux.c`: `jv_has` and `jv_dels` cast an untrusted double to int without a range check |

Three other security fixes in the window (deep-nesting stack overflows in `jv.c`, and a heap overflow in raw file loading) were not flagged beforehand.

**Caveat: re-reviews are not perfectly stable.** Re-reviewing a changed file also adds and drops some findings unrelated to the change; for example, a Windows `pthread_key_create` shim finding was dropped at one commit and came back later. factlock makes this visible (each finding carries the run it was first seen in) and limits it to files that actually changed. Unchanged files keep exactly the answer they had.

### Total spend

The replay cost $8.21 in LLM calls ($0.77 for the cold run, $7.44 for the 39 commits after it), plus about $1.60 for an earlier attempt aborted by a usage limit.

## Express and Fastify

These two replays extend the benchmark beyond C, to two widely used Node.js web frameworks. They run the same one-call-per-file security review, with "JavaScript" in place of "C" in the prompt, over each project's last 40 commits that touch its core source (`lib/` plus `index.js` or `fastify.js`), following only the main line of history.

Before the paid runs we predicted each replay's calls from git history alone, for free ([`plan.mjs`](bench/replay/plan.mjs)): the check reviews a file again exactly when its contents change, so comparing each file's git blob between commits gives the calls factlock will make. The prediction held.

| 39 commits after the first full review | Full review | factlock | Calls saved | Cost saved | Predicted (calls, lines sent) |
|---|---:|---:|---:|---:|---:|
| Express, May 2024 – Oct 2026 | 273 calls, $9.11 | 50 calls, $3.12 | **82%** | **66%** | 81%, 66% |
| Fastify, Aug – Dec 2026 | 1,248 calls, $35.40 | 60 calls, $3.58 | **95%** | **90%** | 95%, 90% |

The "lines sent" prediction matched the measured cost saving to the point on both, so `node plan.mjs <project>` is a reliable, free estimate for your own repository. (Express made 50 calls where 51 were predicted: a commit reverting a security patch returned `lib/utils.js` to contents already reviewed, and that earlier answer was reused at no cost. The predictor doesn't count reverts.)

- **Fastify** behaves like jq: 32 files, and most commits touch one or two of them, so a commit usually costs one call where a full review costs 32.
- **Express** is the harder case for factlock. It has only 7 core files, and its changes concentrate in the largest: `lib/response.js` (about 1,050 lines) changed in 23 of the 39 commits, so each re-review is a big share of the codebase. It still saves four in five calls, but only two thirds of the cost.
- **Finding history.** Express: 65 findings appeared and 59 were resolved, 13 open at the end. Fastify: 46 appeared, 43 resolved, 25 open at the end. As with jq, most of that churn is re-reviews of changed files rather than real fixes; we have not yet matched these against each project's security fixes.

The replays cost $3.35 (Express) and $4.47 (Fastify), cold runs included. Per-commit data is in `results/<project>/replay.json` and `log.txt`.

## Stability

[`analyze.mjs`](bench/replay/analyze.mjs) also counts, at every step, the findings that appeared or disappeared, split by whether the commit changed the finding's file. Across all 117 replayed commits of the three projects, **every one of the 347 finding changes was on a file the commit changed; 0 were on an unchanged file.** That is by construction: an unchanged file's answer is reused byte for byte. What a model says when it re-reviews a changed file is not stable, and factlock does not claim it is; it confines that churn to the files a change touched.

## Reproducing

```bash
npm install && npm run build
cd bench/replay

node plan.mjs fastify                                # free: predict calls and lines from git history
node replay.mjs fastify 40 && node analyze.mjs fastify   # paid: run the review at every commit
```

The project is `jq`, `express` or `fastify` ([`projects.mjs`](bench/replay/projects.mjs) pins the commit each replay ends at, so windows match the ones reported here). Results go to `results/<project>/`, and each project keeps its own cache in `.factlock/<project>/`.

The replay calls Claude through the `claude` CLI and **costs real money**. With Sonnet 5.5, jq cost about $8, Express $3.35 and Fastify $4.47. Run `node plan.mjs` first to see what a replay will send.

To add a project, add an entry to `projects.mjs`. Results from other projects, models or checks are very welcome: open a pull request adding them to this page with the raw output.
