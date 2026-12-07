<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/factlock-logo-dark.svg">
    <img src="docs/assets/factlock-logo.svg" alt="factlock" width="302" height="64">
  </picture>
</h1>

**Run LLM code audits on every commit, and pay only for what changed.**

[![npm](https://img.shields.io/npm/v/factlock.svg)](https://www.npmjs.com/package/factlock)
[![CI](https://github.com/emergentai/factlock/actions/workflows/ci.yml/badge.svg)](https://github.com/emergentai/factlock/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/factlock.svg)](https://github.com/emergentai/factlock/blob/main/package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/emergentai/factlock/blob/main/LICENSE)

[Quick start](#quick-start) · [How it works](#how-it-works) · [Write a check](#write-a-check) · [CI](#run-it-in-ci) · [Docs](https://github.com/emergentai/factlock/blob/main/docs/README.md) · [Benchmarks](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md)

</div>

---

An LLM can now review code usefully: it spots security bugs, doc comments that lie, and a mutation that skips the validation its form does. Running that review on every commit is the hard part. Done naively, each commit re-reads the whole codebase, each run gives a different answer, and nothing tells you when the model cites a line it never opened.

factlock solves all three with one idea: **every result is locked to the exact inputs it was derived from.** A result is reused until one of those inputs changes. Only what changed is re-run. An answer that cites code the model never read is flagged, not trusted. And every finding keeps its history across runs.

On 40 real commits of [jq](https://github.com/jqlang/jq), that cut a per-commit Claude security review from **719 LLM calls to 49, and from $53 to $7**. ([Details](#benchmark).)

## Features

- **Incremental by default.** Each result records the hash of every file it read and every slice of upstream data it used. Change one, and only that result is redone. Revert, and the cache hits again.
- **LLM answers that show their work.** Claude runs read-only. Every file it opens becomes a dependency of its answer. An answer that cites a file or line it never saw is marked *unconfirmed* and does not fail the build.
- **A hard budget.** Parallel workers reserve spend against one cap, so together they cannot overshoot it. A failed or over-budget step falls back to its last good result, marked *stale*, and the run still finishes.
- **Finding history.** Finding identities contain no line numbers, so every run knows what is new, what is still open (and since when), and what was fixed.
- **Gradual adoption.** Baseline today's findings and fail CI only on new ones. Waive the rest with an owner, a reason and an expiry date.
- **Nothing to operate.** Zero runtime dependencies. State is one SQLite file (Node's built-in `node:sqlite`) and a folder of JSON blobs under `.factlock/`.

## Quick start

Requires **Node.js 22.18+**.

```sh
npm install --save-dev factlock
npx factlock init     # writes factlock.config.ts (or .mts) with a sample check, ignores .factlock/
npx factlock run
```

The sample check flags `TODO` comments without an issue reference. It uses no LLM, so it is free and offline:

```text
$ npx factlock run
Extract stage 1/1: todos · 2 to run, 0 reused
Evaluate todo-issue: 2 targets · 1 fail, 1 pass, 0 unknown · 1 open findings

## todo-issue — TODO comments reference an issue

- **low** `todo-issue|src/server.ts||todo-without-issue|1fd3bc6a` (new)
  TODO without an issue reference: // TODO: handle SIGTERM gracefully
  Fix: Write it as TODO(#<issue>) or remove it.
```

Run it again and nothing is re-extracted:

```text
Extract stage 1/1: all cached · 0 to run, 2 reused
```

Ask for the evidence behind a finding, then accept today's findings so CI fails only on new ones:

```sh
npx factlock explain 'todo-issue|src/server.ts||todo-without-issue|1fd3bc6a'
npx factlock baseline     # writes factlock.baseline.json; commit it
```

For an LLM-backed check you can run as-is, see [`examples/doc-comments`](https://github.com/emergentai/factlock/blob/main/examples/doc-comments/factlock.config.ts). It needs the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) (`claude`) signed in, or `ANTHROPIC_API_KEY` set.

## How it works

```text
  factlock.config.ts         factlock run
  ┌──────────────────┐    ┌───────────────────────────────────────────────────────┐
  │ targets          │───▶│ Extract   stage by stage: reuse every Fact whose      │
  │ checks           │    │           inputs still match, run the rest            │
  │   extractors     │    │    │                                                  │
  │   evaluate()     │    │ Evaluate  pure: Facts → findings, no I/O              │
  └──────────────────┘    │    │                                                  │
                          │ Record    apply waivers and baseline, diff history    │
                          └───────────────────────────┬───────────────────────────┘
                                                      ▼
                                   .factlock/  SQLite index + Fact blobs, read by the next run
```

| Concept | What it is |
|---|---|
| **Target** | What results are reported on: a file, an endpoint, a table. Your config lists them. |
| **Check** | A set of extractors plus a pure `evaluate` function (Facts → findings). |
| **Extractor** | One slow step (parse, query, ask an LLM) for one *subject*. Runs in a numbered *stage*; later stages can read earlier Facts. |
| **Fact** | An extractor's output for one subject, stored with its **deps**: file hashes, slices of other Facts, or pinned external refs. |
| **Finding** | Something to fix, identified by `check\|target\|locus\|rule\|discriminator`, never by line number. |
| **State** | Findings are `open`, `resolved`, `waived` or `baselined`. Targets are `pass`, `fail`, `unknown` or `n/a`, and may be *unconfirmed* or *stale*. |

[ARCHITECTURE.md](https://github.com/emergentai/factlock/blob/main/ARCHITECTURE.md) walks through the runner and the store.

## Write a check

A check is a plain object in a TypeScript config. No build step: Node strips the types. This is [`examples/todo-issues`](https://github.com/emergentai/factlock/blob/main/examples/todo-issues/factlock.config.ts), lightly trimmed:

```ts
import fs from 'node:fs';
import path from 'node:path';
import { type Check, defineConfig, type Extractor, fileDep, hashValue } from 'factlock';

interface Todos { todos: { line: number; text: string }[] }

// The slow part: cached per file, re-run only when the file's hash changes.
const scanTodos: Extractor<Todos> = {
  id: 'todos',
  version: '1',        // bump when run() changes; invalidates this extractor's cached Facts
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (target) => [target.id],
  async run(file, _facts, ctx) {
    const text = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const todos = text.split('\n')
      .map((t, i) => ({ line: i + 1, text: t.trim() }))
      .filter((l) => /\bTODO\b/.test(l.text));
    return { payload: { todos }, deps: [fileDep(ctx.root, file)] };
  },
};

// The judgement: pure, runs every time, costs nothing.
const todoNeedsIssue: Check = {
  id: 'todo-issue',
  description: 'TODO comments reference an issue',
  extractors: [scanTodos],
  evaluate(targets, facts) {
    const findings = targets.flatMap((t) => {
      const fact = facts.get<Todos>('todos', t.id);
      return (fact?.payload.todos ?? [])
        .filter((todo) => !/TODO\(#\d+\)/.test(todo.text))
        .map((todo) => ({
          check: 'todo-issue', target: t.id, locus: '', rule: 'todo-without-issue',
          discriminator: hashValue(todo.text).slice(0, 8),   // no line numbers in identities
          confirmed: true,
          fresh: fact?.fresh ?? true,
          severity: 'low' as const,
          message: `TODO without an issue reference: ${todo.text}`,
          evidence: [`${t.id}:${todo.line}`],                // line numbers go here instead
          fixHint: 'Write it as TODO(#<issue>) or remove it.',
        }));
    });
    return { findings };
  },
};

export default defineConfig({
  targets: ({ root }) =>
    fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(ts|js)$/.test(f))
      .map((f) => ({ id: `src/${f.split(path.sep).join('/')}`, kind: 'file' })),
  checks: [todoNeedsIssue],
});
```

Four rules keep results trustworthy:

1. **All slow work is an extractor.** `evaluate` and `status` are pure, so changing them costs nothing on the next run.
2. **Declare every input.** A dep you forget is a cache that goes stale silently. Prefer `sliceDep(facts, 'other', subject, 'some.path')` over depending on a whole upstream Fact.
3. **Unproven means unconfirmed.** If a finding rests on a `suspect` Fact, set `confirmed: false`.
4. **No line numbers in identities.** Put them in `evidence`, where `explain` prints the cited lines.

The full guide is [docs/writing-checks.md](https://github.com/emergentai/factlock/blob/main/docs/writing-checks.md).

## Ask Claude

`askClaude` turns a prompt and a JSON Schema into an extractor result whose deps are the files Claude actually read:

```ts
const judge: Extractor<Verdicts> = {
  id: 'doc-judge', version: '1', producer: 'llm', cached: true, stage: 2,
  // Only files that stage 1 found documented functions in ever reach the LLM.
  subjects: (t, facts) => (facts.get<Documented>('documented', t.id)?.payload.functions.length ? [t.id] : []),
  async run(file, facts, ctx) {
    return askClaude<Verdicts>(ctx, {
      name: `doc-judge/${file}`,
      prompt: `Read ${file}. For each documented export, does the comment match the code? Cite path:line.`,
      schema: VERDICTS_SCHEMA,
      deps: [sliceDep(facts, 'documented', file, 'functions')],
      citations: (a) => a.verdicts.flatMap((v) => v.evidence),
    });
  },
};
```

The pattern to copy is the two stages: a free code stage decides *which* subjects need judging, and only those are sent to the model.

Under the hood the worker is `claude -p` with only `Read`, `Grep` and `Glob`: no shell, no project settings, no MCP servers, no saved session, and a per-call `--max-budget-usd` reserved against the run budget. It authenticates however `claude` does on the machine (a Claude login, `ANTHROPIC_API_KEY`, or a gateway via `ANTHROPIC_BASE_URL`). The default model is `claude-sonnet-5-5`; the model is part of the cache key, so switching it re-asks everything once.

See [docs/llm-extractors.md](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md), including how to plug in another provider.

## Run it in CI

Cache `.factlock/` between builds and each commit pays only for what it changed:

```yaml
- uses: actions/cache@v4
  with:
    path: .factlock
    key: factlock-${{ github.sha }}
    restore-keys: factlock-
- run: npx factlock run --budget-usd 2
```

Commit `factlock.baseline.json` and `factlock.waivers.json`. Never commit `.factlock/`. [docs/ci.md](https://github.com/emergentai/factlock/blob/main/docs/ci.md) has a complete GitHub Actions workflow that posts the report as a PR comment, plus an adoption plan for existing codebases.

Waivers are reviewed, expiring exceptions:

```json
[
  {
    "check": "doc-comments",
    "targets": ["src/legacy/*"],
    "owner": "@platform-team",
    "reason": "Being rewritten in #482",
    "expires": "2027-03-31"
  }
]
```

Without `locus` and `rule`, a waiver covers the whole target; with them, one finding. An expired waiver stops applying, and the run lists it.

## CLI

| Command | What it does |
|---|---|
| `factlock init` | Write a starter config and add `.factlock/` to `.gitignore`. |
| `factlock run` | Extract what changed, evaluate, record a run, print the report. The default command. |
| `factlock report [run] [--json]` | Print a recorded run (default: the latest). |
| `factlock explain '<finding>' [--run <id>]` | The evidence behind one finding: the Facts, what they read, the cited lines. |
| `factlock runs` | Recent runs with commit, status and LLM cost. |
| `factlock baseline` | Accept the latest run's open findings as existing debt. |
| `factlock gc [--keep 3]` | Delete cached Facts that can no longer be used. |

Options for `run`:

| Option | Default | |
|---|---|---|
| `--checks a,b` | all | Only these checks. |
| `--scope 'src/api/*'` | all | Only these targets (comma-separated, `*` wildcard). |
| `--dry-run` | | List the LLM work; spend nothing, record nothing. |
| `--no-cache` | | Ignore stored Facts and extract everything again. |
| `--budget-usd <n>` | config, else 5 | LLM spend cap for the whole run. |
| `--concurrency <n>` | config, else 4 | Parallel LLM workers. |
| `--extract-only <ids>` | | Run only these extractors and store their Facts; record no run. |
| `--option key=value` | | Set `ctx.options[key]`. Repeatable. |
| `--fail-on <level>` | `confirmed` | Exit 1 on `confirmed` open findings, any `open` finding, or `none`. |
| `--json` / `--quiet` | | Machine-readable output / no progress on stderr. |

Every command accepts `--config <file>`. Exit codes: `0` passed, `1` findings at or above `--fail-on`, `2` usage or configuration error. The report goes to stdout and progress to stderr, so `factlock run > report.md` captures a clean report.

## Benchmark

We replayed the last 40 commits of jq that touch its C sources, running a one-call-per-file Claude security review over every hand-written C file at each commit, the way CI would:

| 39 commits after the cold run | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Re-review every file at every commit | 719 | $53.32 | ~69 min |
| **factlock** | **49** (−93%) | **$7.44** (−86%) | **32 min** |

Five of jq's own security fixes in that window (an integer overflow in the tokenizer, a lookup-table over-read, unbounded import recursion and two more) resolved findings factlock had reported **before** the fix landed.

To be clear about what this shows: factlock doesn't make a review smarter; that is down to the prompt and the model. It makes the review cheap enough to run on every commit and traceable enough to act on. Method, caveats (including re-review churn and the fixes it missed) and per-commit data are in [BENCHMARKS.md](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md), all reproducible from [`bench/replay`](https://github.com/emergentai/factlock/tree/main/bench/replay).

## When to use it, and when not

factlock is a good fit for checks that **read a lot of code, call an LLM, or query slow external data**, and that you want to run continuously without paying for the whole codebase each time.

It is **not**:

- **A linter.** If a rule is cheap and deterministic, ESLint, Semgrep or your compiler will run it faster. factlock can wrap them, but it adds little.
- **A reviewer.** It ships no rules or prompts beyond the examples. What a check finds is up to you and your model.
- **Perfectly stable under re-review.** Re-asking about a changed file can add or drop findings unrelated to the change. factlock confines that churn to files that actually changed and records when each finding first appeared.
- **Multi-provider (yet).** `askClaude` is the only built-in LLM worker. Code extractors can call anything, so [other providers work today](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md#using-another-provider) with a few lines of glue.

## Roadmap

Roughly in order: SARIF output for GitHub code scanning, first-class workers for more LLM providers, a `facts` command for inspecting the cache, and an HTML dashboard. Ideas and votes are welcome in [issues](https://github.com/emergentai/factlock/issues).

## Project status

factlock 0.x is a young package with a battle-tested core. It was extracted from an internal tool that audits every operation of a large GraphQL API with three checks, two of them LLM-driven, keeping a full cold run inside a fixed budget and making warm reruns free.

The API may change before 1.0. Breaking changes are always called out in [CHANGELOG.md](https://github.com/emergentai/factlock/blob/main/CHANGELOG.md).

## Documentation

| | |
|---|---|
| [Writing checks](https://github.com/emergentai/factlock/blob/main/docs/writing-checks.md) | Targets, subjects, deps, stages, findings, testing. |
| [LLM extractors](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md) | `askClaude`, the worker sandbox, prompts that cache well, other providers. |
| [Configuration](https://github.com/emergentai/factlock/blob/main/docs/configuration.md) | Every config field, file and environment variable. |
| [CI](https://github.com/emergentai/factlock/blob/main/docs/ci.md) | GitHub Actions, PR comments, adopting on an existing codebase. |
| [Architecture](https://github.com/emergentai/factlock/blob/main/ARCHITECTURE.md) | How a run works and how the store is laid out. |
| [Benchmarks](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md) | The jq replay, its method and its caveats. |
| [Security](https://github.com/emergentai/factlock/blob/main/SECURITY.md) | Reporting vulnerabilities, and what LLM workers can read. |

## Contributing

Bug reports, examples, docs fixes and features are all welcome. Read [CONTRIBUTING.md](https://github.com/emergentai/factlock/blob/main/CONTRIBUTING.md) to get a dev setup running in a minute; the test suite needs no API key. Please follow the [Code of Conduct](https://github.com/emergentai/factlock/blob/main/CODE_OF_CONDUCT.md).

## License

[MIT](https://github.com/emergentai/factlock/blob/main/LICENSE) © EmergentAI
