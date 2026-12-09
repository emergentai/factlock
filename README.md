<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/factlock-logo-dark.svg">
    <img src="docs/assets/factlock-logo.svg" alt="factlock" width="302" height="64">
  </picture>
</h1>

**Audit your whole repo on every commit for the price of a diff.**

[![npm](https://img.shields.io/npm/v/factlock.svg)](https://www.npmjs.com/package/factlock)
[![CI](https://github.com/emergentai/factlock/actions/workflows/ci.yml/badge.svg)](https://github.com/emergentai/factlock/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/factlock.svg)](https://github.com/emergentai/factlock/blob/main/package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/emergentai/factlock/blob/main/LICENSE)

[Sample report](https://factlock.shedcloud.app/demo/juice-shop.html) · [Quick start](#quick-start) · [Use cases](#four-things-to-run-on-every-commit) · [GitHub](#on-github) · [Checks](#write-a-check) · [Benchmarks](#benchmarks) · [Docs](https://github.com/emergentai/factlock/blob/main/docs/README.md)

</div>

---

PR bots review the diff. Nobody re-checks the rest of the repository, because asking an LLM about every file on every commit costs too much: $15–25 a review is now normal, and a whole-repo scan is a premium extra.

factlock makes the whole-repo audit the cheap part. You write a check in plain English: a security sweep, an audit of every API endpoint, docs that must match the code. factlock asks the model once per file, **caches each answer against the exact files the model read**, and on every later commit asks again only where one of those files changed.

```text
$ npx factlock run --format summary     # a commit that edited one of 38 web apps
### factlock: 0 new · 0 fixed · 35 still open
108 targets · 3 LLM calls ($0.27) · 46 of 49 answers reused · $2.82 of LLM spend avoided
```

Three calls: the app that changed, and the two docs whose earlier answers had read it.

**See one without installing anything:** [a real report](https://factlock.shedcloud.app/demo/juice-shop.html) from factlock triaging Semgrep's alerts on OWASP Juice Shop, an app built to be insecure for training. It's the page the GitHub Action attaches to every run.

- **Pay for what changed.** On 40 real commits of jq, a per-file Claude security review went from **719 calls and $53 to 49 calls and $7**. [Benchmarks](#benchmarks).
- **Findings on unchanged code never flap.** An unchanged file keeps its answer, byte for byte, so the same code can't pass on one commit and fail on the next. Across 117 replayed commits of jq, Express and Fastify, **0** of 347 finding changes were on a file the commit didn't touch.
- **An answer that cites code the model never read is never shown as confirmed.** factlock records every file the model opens; a citation of anything else marks the finding *unconfirmed*, and it doesn't fail the build.
- **Findings show up where you work.** One sticky PR comment with what this change introduced and fixed, annotations on the diff, and SARIF for GitHub code scanning.
- **A hard budget, on your own key.** One cap per run, shared by parallel workers. Runs on Claude Code (default), the Claude API, or any OpenAI-compatible API, including Gemini and local models.

factlock complements Claude Code Review, Copilot and CodeRabbit: they discuss the diff, factlock keeps a standing audit of everything else.

## Quick start

Requires Node.js 22.18+ and, for LLM checks, the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in (or an API key: see [backends](docs/backends.md)).

```sh
npx factlock init        # writes factlock/security.md, doc-drift.md and no-secrets.md
npx factlock run --dry-run   # what the first run will ask, and what it will cost nothing to check
npx factlock run
```

```text
## security — Security vulnerabilities an attacker could exploit

- **high** `security|src/api.ts|run|command-injection` (new)
  OS command injection (CWE-78): `req.query.dir` is concatenated into a shell command run by `exec`.
  A request such as `?dir=.;id` executes arbitrary commands as the server process.
  Fix: Don't use a shell: call `execFile("ls", ["--", dir])` or use `fs.readdir`.

## doc-drift — Docs match the code they describe

- **medium** `doc-drift|docs/usage.md|Usage|missing-server-start` (new)
  The page says to call `start({ port })` from `src/server.ts`, but `src/server.ts` does not exist.
```

Run it again and nothing is asked. Edit one file and only that file is asked again, plus any doc whose answer was based on it. Then put it in CI: `npx factlock init --github` writes the workflow.

In Claude Code, `/plugin install factlock --marketplace emergentai/factlock` adds `/factlock:audit` and `/factlock:new-check`, and teaches Claude to write and triage checks.

## Four things to run on every commit

**1. A whole-repo security sweep.** `factlock/security.md` reviews every source file for exploitable bugs. The first run reviews everything; after that a commit costs one call per file it changed. This is the [jq benchmark](#benchmarks): five of jq's own security fixes in the replay window fixed problems factlock had already reported.

Already use Anthropic's [claude-code-security-review](https://github.com/anthropics/claude-code-security-review)? It reviews a pull request's diff, so a bug in code nobody touches is never looked at. `npx factlock init --template claude-security-review` adapts its review prompt and false-positive rules to review every whole source file, with each answer cached until the file, or anything the model read to judge it, changes.

**2. An audit of every API operation.** Authentication, authorization on the specific resource, input validation, pagination and rate limits, for every route or resolver. `npx factlock init --template api` starts from one markdown check; [`examples/api-audit`](examples/api-audit/factlock.config.ts) makes every operation (`DELETE /projects/:id`) its own target with its own history, and re-judges it when its handler or any middleware it relies on changes. factlock was extracted from a tool that does this for a large GraphQL API.

**3. Docs that drift from the code.** `factlock/doc-drift.md` checks each page's commands, flags, defaults, paths and examples against the code. The model opens the files a page describes, and those files become part of the answer's key, so a page is re-checked when the page changes **or when the code it describes changes**, and never otherwise. No other tool targets this.

**4. Semgrep or CodeQL alerts, triaged.** Static analyzers are free and noisy. `npx factlock init --template semgrep` (or `codeql`) runs the scanner and asks the model about each alert once: real, false positive, or uncertain, with the lines that prove it. The verdict is kept until the alert's code changes, so a warm run triages nothing, and the alerts that remain are the ones worth reading. Any SARIF tool works: see [Scanner checks](docs/scanners.md).

### Pick a check

Each is one markdown file you can edit. `npx factlock init --template <name>` writes the built-in ones; the rest are in [`examples/checks`](examples/checks) to copy.

| Check | Catches | Cost |
|---|---|---|
| `security` | Exploitable bugs in every source file | LLM |
| `claude-security-review` | The same, with Anthropic's review prompt and false-positive rules | LLM |
| `api` | Routes and resolvers missing auth, ownership checks, validation or limits | LLM |
| `docs` | Docs whose commands, paths, flags or examples no longer match the code | LLM |
| `semgrep`, `codeql` | Scanner alerts, each judged real or false positive once | Scanner + LLM per alert |
| `secrets` | Committed keys and tokens | Free (regex) |
| `todo` | TODOs without an issue number | Free (regex) |
| [`logs-no-personal-data`](examples/checks/logs-no-personal-data.md) | Logging calls that record emails, tokens or whole request bodies | LLM |
| [`env-vars-documented`](examples/checks/env-vars-documented.md) | Environment variables no doc mentions | LLM |
| [`errors-dont-leak`](examples/checks/errors-dont-leak.md) | Error responses that send stack traces or SQL to clients | LLM |
| [`migrations-safe`](examples/checks/migrations-safe.md) | Migrations that would break or lock a live database | LLM |
| [`routes-have-tests`](examples/checks/routes-have-tests.md) | API operations no test calls | LLM |

The rule that matters most is the one only your team knows. Write it in plain English (see [Write a check](#write-a-check)), and if it's useful to others, [share it](https://github.com/emergentai/factlock/discussions).

## factlock and Claude Security

Anthropic's [Claude Security](https://code.claude.com/docs/en/claude-security) plugin also scans a whole repository or a diff, triages SARIF from other scanners, and runs in GitHub Actions. If you want one deep security scan, use it. factlock is for keeping checks current on every commit:

| | Claude Security plugin | factlock |
|---|---|---|
| A later scan of mostly unchanged code | Scans again; its docs say a codebase scan "can cost a lot of tokens" | Asks again only where a file the model read changed. On Fastify, 39 commits of re-checks cost $3.58 instead of $35.40 |
| The same code, scanned twice | "Two scans of the same code can surface different findings" | An unchanged file or alert keeps its answer, byte for byte |
| What it checks | Security | Any rule you write: security, API rules, docs that must match the code, your own conventions |
| GitHub Actions on a Claude subscription | No: the job "can't sign in with a paid plan" | Yes, with `claude setup-token`; or the Claude API, or any OpenAI-compatible API |
| Fixes and patches | Yes | No: findings come with a fix hint |

Quotes are from Anthropic's Claude Security docs as of December 2026. The two work fine side by side.

## On GitHub

```yaml
# .github/workflows/factlock.yml
on:
  push: { branches: [main] }
  pull_request:
permissions: { contents: read, pull-requests: write, security-events: write, actions: read }
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: emergentai/factlock@v0
        with:
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}  # or anthropic-api-key
          budget-usd: 2
```

The action keeps the result store in the Actions cache. Every pull request starts from its base branch's newest answers plus its own, so four open pull requests each pay only for what they changed, and when one merges, the push to main reuses what it already paid for. Then it:

- posts **one sticky comment**: findings this pull request introduced, findings it fixed, what is waived or baselined, the run's cost and the spend reuse avoided;
- **annotates the diff** at the line each new finding cites;
- uploads **SARIF** to code scanning, with a stable fingerprint per finding and waived or baselined findings suppressed, so the Security tab's triage and history work as they do for CodeQL;
- attaches **the full report**: one readable page with every open issue in the repository, worst first, with how to fix each (also `npx factlock report --format html`);
- fails the job only on **confirmed findings the change introduced** (`fail-on: new`).

Forks get no secrets: the action then runs the free checks and keeps LLM checks' last answers. Every step is also a CLI flag, for any other CI. See [Running in CI](docs/ci.md).

**Security of this action.** It runs on `pull_request`, never `pull_request_target`, so fork code never sees your secrets. It asks only for the permissions listed above, and every action it uses inside is pinned to a commit SHA. The model's workers are read-only. To pin factlock itself, use a commit instead of `v0` and let Dependabot bump it, and set `claude-code-version` to pin the Claude Code CLI too:

```yaml
      - uses: emergentai/factlock@c968fc52049bcf73eaabec9945472b5de7a8f9c7 # v0.3.1
```

## Write a check

A check is a markdown file in `factlock/`:

```markdown
---
description: Every API endpoint checks the caller may act on the resource
files: ["src/routes/**/*.ts"]
exclude: ["**/*.test.ts"]
severity: high
tools: read        # may open middleware and helpers; each file it opens becomes a dependency
max-usd: 0.5
---
For every route in this file, check that it verifies the caller owns the resource, not only
that they are signed in. Report a route only when you can cite the line that lets a
non-owner through.
```

- **The rule is the prompt.** Edit it and every file it covers is asked again.
- **`pattern:` makes a free check.** A regex instead of a rule (secrets, banned APIs) runs with no LLM.
- **Finding ids have no line numbers** (`check|file|symbol|problem`), so history survives edits, and the model is shown its previous answer so it keeps the same names.
- **`npx factlock eject <id>`** writes the same check as TypeScript, for when it needs a code stage: enumerating operations, reading a schema, querying a service. TypeScript checks are extractors (cached slow steps) plus a pure `evaluate`; see [Writing checks](docs/writing-checks.md).

The full format is in [Markdown checks](docs/markdown-checks.md).

### Waivers and baselines

Accept today's findings as debt with `npx factlock baseline`, and CI fails only on new ones. Exempt the rest in `factlock.waivers.json`, each with an owner, a reason and an expiry date; expired waivers stop applying and are reported.

```json
[{ "check": "security", "targets": ["src/legacy/*"], "owner": "@platform", "reason": "Rewrite in #482", "expires": "2027-03-31" }]
```

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg">
    <img src="docs/assets/how-it-works.svg" alt="Your checks feed factlock run, which extracts (reusing every result whose inputs are unchanged), evaluates results into findings, and records them against the last run. Cached results and run history live in .factlock/. The output is a report of new, still open and fixed findings." width="940">
  </picture>
</p>

Every slow step (an LLM call, a parse) is an **extractor**, and its result is a **Fact**, stored with a hash of every input it read: files, and slices of earlier Facts. A run reuses a Fact while all of its inputs still match. Everything after that (findings, waivers, baseline, history) is plain code over the Facts, so it is free and deterministic. All state is one SQLite file and a folder of JSON under `.factlock/`; no runtime dependencies, nothing to operate. [ARCHITECTURE.md](ARCHITECTURE.md) has the details.

## Benchmarks

We replay a project's last 40 commits, running a one-call-per-file Claude security review at each, the way CI with a cached store would, and compare with re-reviewing every file at every commit.

| 39 commits after the first full review | Files | Full review | factlock | Calls saved | Cost saved |
|---|---:|---:|---:|---:|---:|
| [jq](https://github.com/jqlang/jq) (C) | 18–19 | 719 calls, $53.32 | 49 calls, $7.44 | **93%** | **86%** |
| [Express](https://github.com/expressjs/express) (JS) | 7 | 273 calls, $9.11 | 50 calls, $3.12 | **82%** | **66%** |
| [Fastify](https://github.com/fastify/fastify) (JS) | 32 | 1,248 calls, $35.40 | 60 calls, $3.58 | **95%** | **90%** |

Savings grow with the number of files and how evenly changes spread across them: Express has only 7 files, and most of its commits touch its largest one. Across all three replays, every finding that appeared or disappeared was on a file the commit changed. A free predictor from git history (`plan.mjs`) matched the measured savings to the point.

**How many findings are real.** On 435 labelled tests from the [OWASP Benchmark](https://github.com/OWASP-Benchmark/BenchmarkJava), half really vulnerable and half only looking it, **87% of what the default `security` check flagged was really vulnerable**. It caught 76% of the vulnerable tests and flagged 11% of the safe ones, at about $0.04 per real finding. Most of its false positives trace to one benchmark helper that returns a constant where real code would return user input. It's synthetic Java, so expect lower precision on your own code. [Details](BENCHMARKS.md#precision-on-the-owasp-benchmark).

**Anthropic's security review on 15 real CVEs.** On the code just before each fix in the [OpenSSF CVE Benchmark](https://github.com/ossf-cve-benchmark/ossf-cve-benchmark), `--template claude-security-review` found **8 of the 9** CVEs its rules cover (the other 6 are denial of service, which the rules skip). 9 of the 15 vulnerable lines were more than a year old when fixed, so a review of pull request diffs would never have read them. A full review cost $3.27; the fix commit after it, $1.19.

**Semgrep, triaged.** On Express, 43 of 45 Semgrep alerts were dismissed (all in demo apps) for $0.53; 30 commits later, 2 alerts were asked again, for $0.02. On OWASP Juice Shop, a deliberately insecure app, triage kept 27 of 68, including its SQL injections and hard-coded keys. On NodeBB, CodeQL's default suite raised 40 alerts in app code; triage dismissed 31 (for example, a SHA-512 flagged as a weak password hash that is only a pre-hash before bcrypt) for $1.75, and 60 commits later asked about 14 again for $0.58.

What this does not show: factlock doesn't make a review smarter. Recall depends on the prompt and the model. In jq's window, five security fixes resolved findings factlock had reported beforehand, and three were not flagged. Re-reviewing a *changed* file can add or drop findings unrelated to the change; factlock confines that churn to changed files and records when each finding first appeared. Method, caveats, per-commit data and a free predictor for your own repository are in [BENCHMARKS.md](BENCHMARKS.md).

## When not to use it

- **For a rule a linter can decide.** ESLint, Semgrep or your compiler will run it faster. (A `pattern` check is fine for a regex.)
- **As your PR reviewer.** It ships eight starter checks, not a reviewer. Use it next to one.
- **If you need exploit validation.** Unconfirmed means the evidence didn't hold up; confirmed means the cited lines exist and were read, not that the bug is exploitable.

## Open source, and what comes next

The engine is MIT and will stay that way: caching, the GitHub Action, SARIF, every backend. Your findings, history and cache live in your repository and your CI.

What a single repository's CI can't do is a shared, org-wide layer: one result store across repositories, branches and forks; a durable audit history you can export; a waiver and policy console; and dashboards of LLM spend avoided. If your team wants that, [tell us](https://github.com/emergentai/factlock/discussions).

## Documentation

| | |
|---|---|
| [Markdown checks](docs/markdown-checks.md) | The format, what is cached, and writing rules that work. |
| [Scanner checks](docs/scanners.md) | Triage Semgrep, CodeQL or any SARIF tool: each alert asked about once. |
| [Running in CI](docs/ci.md) | The GitHub Action, any other CI, and adopting on an existing codebase. |
| [Backends](docs/backends.md) | Claude Code, the Claude API, OpenAI-compatible APIs, and the budget. |
| [Writing checks](docs/writing-checks.md) | TypeScript checks: extractors, dependencies, stages, findings, tests. |
| [LLM steps in TypeScript](docs/llm-extractors.md) | `askLLM`, how workers are sandboxed, prompts that cache well. |
| [CLI reference](docs/cli.md) | Every command, option, format and exit code. |
| [Configuration](docs/configuration.md) | Config fields, files and environment variables. |
| [Architecture](ARCHITECTURE.md) | How a run works and how the store is laid out. |
| [Benchmarks](BENCHMARKS.md) | The replays, their method and caveats. |
| [Security](SECURITY.md) | What LLM workers can read, and reporting vulnerabilities. |

## Contributing

Bug reports, checks, examples and docs fixes are all welcome. [CONTRIBUTING.md](CONTRIBUTING.md) gets a dev setup running in a minute; the test suite needs no API key. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © EmergentAI
