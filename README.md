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

[Quick start](#quick-start) · [How it works](#how-it-works) · [Write a check](#write-a-check) · [CI](#run-it-in-ci) · [CLI](https://github.com/emergentai/factlock/blob/main/docs/cli.md) · [Docs](https://github.com/emergentai/factlock/blob/main/docs/README.md) · [Benchmarks](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md)

</div>

---

An LLM can now review code usefully: it spots security bugs, doc comments that lie, and a mutation that skips the validation its form does. Running that review on every commit is the hard part. Done naively, each commit re-reads the whole codebase, each run gives a different answer, and nothing tells you when the model cites a line it never opened.

factlock solves all three with one idea: **every result is locked to the exact inputs it was derived from.** A result is reused until one of those inputs changes. Only what changed is re-run. An answer that cites code the model never read is flagged, not trusted. And every finding keeps its history across runs.

On 40 real commits of [jq](https://github.com/jqlang/jq), that cut a per-commit Claude security review from **719 LLM calls to 49, and from $53 to $7**. ([Details](#benchmark).)

## Features

- **Incremental by default.** Each result records a hash of every file it read and every earlier result it used. Change one of those, and only that result is redone. Revert the change, and the cached result is used again.
- **LLM answers that show their work.** Claude runs read-only, and every file it opens is recorded as an input to its answer. An answer that cites a file or line Claude never opened is marked *unconfirmed* and doesn't fail the build.
- **A hard budget.** All LLM calls in a run share one spending cap, so running them in parallel can't overshoot it. If a call fails or the budget runs out, factlock falls back to the last good result, marks it *stale*, and the run still finishes.
- **Finding history.** Findings are identified without line numbers, so an edit elsewhere in a file doesn't make them look new. Every run reports what is new, what is still open (and since when), and what was fixed.
- **Gradual adoption.** Accept today's findings as a baseline and fail CI only on new ones. Exempt the rest with an owner, a reason and an expiry date.
- **Nothing to operate.** No runtime dependencies. All state is one SQLite file (Node's built-in `node:sqlite`) and a folder of JSON files under `.factlock/`.

## Quick start

Requires **Node.js 22.18+**.

```sh
npm install --save-dev factlock
npx factlock init     # writes factlock.config.ts with a sample check
npx factlock run
```

The sample check flags `TODO` comments without an issue reference. It uses no LLM, so it is free and works offline:

```text
$ npx factlock run
Extract stage 1/1: todos · 2 to run, 0 reused
Evaluate todo-issue: 2 targets · 1 fail, 1 pass, 0 unknown · 1 open findings

## todo-issue — TODO comments reference an issue

- **low** `todo-issue|src/server.ts||todo-without-issue|1fd3bc6a` (new)
  TODO without an issue reference: // TODO: handle SIGTERM gracefully
  Fix: Write it as TODO(#<issue>) or remove it.
```

Run it again and nothing is redone:

```text
Extract stage 1/1: all cached · 0 to run, 2 reused
```

Each finding has a stable ID (check, file, rule and a short hash). Use it to see the evidence behind a finding, then accept today's findings so CI fails only on new ones:

```sh
npx factlock explain 'todo-issue|src/server.ts||todo-without-issue|1fd3bc6a'
npx factlock baseline     # writes factlock.baseline.json; commit it
```

For a check that uses Claude, see [`examples/doc-comments`](https://github.com/emergentai/factlock/blob/main/examples/doc-comments/factlock.config.ts). It needs the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) (`claude`) signed in, or `ANTHROPIC_API_KEY` set. Every command and option is in the [CLI reference](https://github.com/emergentai/factlock/blob/main/docs/cli.md).

## How it works

```mermaid
flowchart LR
    config["<b>factlock.config.ts</b><br/>what to check, and how"]
    subgraph run ["factlock run"]
        direction LR
        extract["<b>1. Extract</b><br/>reuse every result whose<br/>inputs are unchanged;<br/>redo only the rest"]
        evaluate["<b>2. Evaluate</b><br/>turn results into findings"]
        record["<b>3. Record</b><br/>apply exemptions and baseline;<br/>compare with the last run"]
        extract --> evaluate --> record
    end
    store[("<b>.factlock/</b><br/>cached results<br/>and run history")]
    report["<b>Report</b><br/>new · still open · fixed"]
    config --> extract
    store -- cached results --> extract
    extract -- new results --> store
    record --> store
    record --> report
```

A few concepts cover everything:

| Concept | What it is |
|---|---|
| **Target** | What results are reported on: a file, an API endpoint, a database table. Your config lists them. |
| **Check** | One question asked of every target, such as "does this TODO reference an issue?". It is made of extractors plus an `evaluate` function that turns their results into findings. |
| **Extractor** | One slow step: parsing a file, querying a service, asking Claude. Its results are cached. |
| **Fact** | A cached extractor result, stored with the inputs it was built from. It is reused until one of them changes. |
| **Finding** | Something to fix, with a severity, a message and evidence (`path:line` citations). |

[ARCHITECTURE.md](https://github.com/emergentai/factlock/blob/main/ARCHITECTURE.md) explains the internals.

## Write a check

A check is a plain object in a TypeScript config, with no build step (Node strips the types). This is [`examples/todo-issues`](https://github.com/emergentai/factlock/blob/main/examples/todo-issues/factlock.config.ts), lightly trimmed:

```ts
import fs from 'node:fs';
import path from 'node:path';
import { type Check, defineConfig, type Extractor, fileDep, hashValue } from 'factlock';

interface Todos { todos: { line: number; text: string }[] }

// The slow part. Cached per file, and redone only when that file changes.
const scanTodos: Extractor<Todos> = {
  id: 'todos',
  version: '1',          // bump when you change run(): discards its cached results
  producer: 'code',      // 'code', or 'llm' for steps that call a model
  cached: true,
  stage: 1,              // extractors in later stages can read earlier results
  subjects: (target) => [target.id],   // what to run on for each target: here, the file itself
  async run(file, _facts, ctx) {
    const text = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const todos = text.split('\n')
      .map((t, i) => ({ line: i + 1, text: t.trim() }))
      .filter((l) => /\bTODO\b/.test(l.text));
    // fileDep records the file's hash: change the file and this result is redone.
    return { payload: { todos }, deps: [fileDep(ctx.root, file)] };
  },
};

// The judgement. Plain logic over cached results: runs every time, costs nothing.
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
          discriminator: hashValue(todo.text).slice(0, 8),   // tells TODOs apart without line numbers
          confirmed: true,
          fresh: fact?.fresh ?? true,
          severity: 'low' as const,
          message: `TODO without an issue reference: ${todo.text}`,
          evidence: [`${t.id}:${todo.line}`],                // line numbers belong here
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

1. **Put slow work in extractors.** `evaluate` should only compute over their results, so changing it costs nothing.
2. **Record every input.** If an extractor reads a file or an earlier result without recording it, its cached result can go stale without anyone noticing.
3. **Don't overclaim.** If you can't back a finding with evidence, set `confirmed: false`. It is still reported, but doesn't fail the build.
4. **Keep line numbers out of a finding's ID.** Put them in `evidence`, where `explain` prints the cited lines.

To ask Claude from a check, see [Using Claude in checks](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md). The full guide to checks is [docs/writing-checks.md](https://github.com/emergentai/factlock/blob/main/docs/writing-checks.md).

## Run it in CI

Cache `.factlock/` between builds, and each commit pays only for what it changed:

```yaml
- uses: actions/cache@v4
  with:
    path: .factlock
    key: factlock-${{ github.sha }}
    restore-keys: factlock-
- run: npx factlock run --budget-usd 2
```

Commit `factlock.baseline.json` and `factlock.waivers.json`, but never `.factlock/`. [docs/ci.md](https://github.com/emergentai/factlock/blob/main/docs/ci.md) has a complete GitHub Actions workflow that posts the report as a PR comment, and a plan for adopting factlock on an existing codebase.

Exemptions ("waivers") live in `factlock.waivers.json`, each with an owner, a reason and an expiry date:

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

This one exempts everything under `src/legacy/` from one check until the end of March. Add a `rule` to exempt only one kind of finding. Once the date passes, the exemption stops applying and the run says so.

## Benchmark

We replayed the last 40 commits of jq that touch its C sources. At each commit, Claude reviewed every hand-written C file for security bugs, one call per file, the way CI would:

| 39 commits after the first full review | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Re-review every file at every commit | 719 | $53.32 | ~69 min |
| **factlock** | **49** (−93%) | **$7.44** (−86%) | **32 min** |

Five of jq's own security fixes in that window (an integer overflow in the tokenizer, a lookup-table over-read, unbounded import recursion and two more) fixed problems factlock had reported **before** the fix landed.

To be clear about what this shows: factlock doesn't make a review smarter; that depends on the prompt and the model. It makes the review cheap enough to run on every commit, and traceable enough to act on. The method, caveats (including the fixes it missed) and per-commit data are in [BENCHMARKS.md](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md), all reproducible from [`bench/replay`](https://github.com/emergentai/factlock/tree/main/bench/replay).

## When to use it, and when not

factlock fits checks that are **too slow or too expensive to run over the whole codebase on every commit**: they read a lot of code, ask an LLM, or query slow external data. For example:

- **Security review on every pull request.** Have Claude review each changed file for injection, overflows or missing authorization, and pay only for the files the PR touched. This is the [jq benchmark](#benchmark).
- **Docs that drift from the code.** Flag doc comments, README examples or API docs that no longer match what the code does ([example](https://github.com/emergentai/factlock/blob/main/examples/doc-comments/factlock.config.ts)).
- **API audits.** Check that every GraphQL mutation or REST endpoint validates its input, checks permissions and has a test. factlock was extracted from a tool that does this for a large GraphQL API.
- **Rules that span files.** A form's validation matches the backend's; every feature flag that is read is also defined; every new migration has a rollback.
- **Checks over production data.** Endpoints with no traffic in the last 30 days, or slow queries, using metrics for a fixed time window that is cached like any other input.
- **Rolling out a new convention.** Baseline today's violations, fail only on new ones, and watch the count shrink.

It is **not**:

- **A linter.** If a rule is cheap and deterministic, ESLint, Semgrep or your compiler will run it faster. factlock can wrap them, but adds little.
- **A reviewer.** It ships no rules or prompts beyond the examples. What a check finds depends on your prompt and model.
- **Perfectly stable under re-review.** Asking again about a changed file can add or drop findings unrelated to the change. factlock limits that churn to files that actually changed, and records when each finding first appeared.
- **Multi-provider (yet).** Claude is the only built-in LLM. A check can call any other model from its own code; [here's how](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md#using-another-provider).

## Roadmap

Roughly in order: SARIF output for GitHub code scanning, first-class workers for more LLM providers, a `facts` command for inspecting the cache, and an HTML dashboard. Ideas and votes are welcome in [issues](https://github.com/emergentai/factlock/issues).

## Project status

factlock 0.x is a young package with a battle-tested core. It was extracted from an internal tool that audits every operation of a large GraphQL API with three checks, two of them LLM-driven, keeping a full cold run inside a fixed budget and making warm reruns free.

The API may change before 1.0. Breaking changes are always called out in [CHANGELOG.md](https://github.com/emergentai/factlock/blob/main/CHANGELOG.md).

## Documentation

| | |
|---|---|
| [Writing checks](https://github.com/emergentai/factlock/blob/main/docs/writing-checks.md) | Everything a check can do, and how to test one. |
| [Using Claude in checks](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md) | `askClaude`, what Claude can access, prompts that cache well, other providers. |
| [CLI reference](https://github.com/emergentai/factlock/blob/main/docs/cli.md) | Every command, option and exit code. |
| [Configuration](https://github.com/emergentai/factlock/blob/main/docs/configuration.md) | Every config field, file and environment variable. |
| [CI](https://github.com/emergentai/factlock/blob/main/docs/ci.md) | GitHub Actions, PR comments, adopting on an existing codebase. |
| [Architecture](https://github.com/emergentai/factlock/blob/main/ARCHITECTURE.md) | How a run works and how the store is laid out. |
| [Benchmarks](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md) | The jq replay, its method and its caveats. |
| [Security](https://github.com/emergentai/factlock/blob/main/SECURITY.md) | Reporting vulnerabilities, and what LLM workers can read. |

## Contributing

Bug reports, examples, docs fixes and features are all welcome. Read [CONTRIBUTING.md](https://github.com/emergentai/factlock/blob/main/CONTRIBUTING.md) to get a dev setup running in a minute; the test suite needs no API key. Please follow the [Code of Conduct](https://github.com/emergentai/factlock/blob/main/CODE_OF_CONDUCT.md).

## License

[MIT](https://github.com/emergentai/factlock/blob/main/LICENSE) © EmergentAI
