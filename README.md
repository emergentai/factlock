# factlock

**Incremental, evidence-checked code audits.** factlock is a small engine for audits that are too slow, too expensive or too fuzzy to run from scratch on every commit: checks that read a lot of code, call an LLM, or query production data. It caches every slow step against the exact inputs it read, re-runs only what changed, refuses to trust an LLM answer that cites code it never looked at, and keeps the history of every finding across runs.

```text
$ npx factlock run        # a repo of 217 files, after editing 3 of them
Extract stage 2/2: doc-judge · 3 to run, 214 reused
  stage 2/2 done in 21.4s · LLM $0.07 of $5
Evaluate doc-comments: 217 targets · 2 fail, 215 pass · 2 open findings
```

The first run pays for everything. After that, an edit to one file costs one LLM call, and a rerun on the same commit costs nothing and gives byte-identical results.

## Benchmark highlights

**Accuracy: as good as the best LLM setups, with fewer false alarms.** On [CASTLE](https://arxiv.org/abs/2503.09433) (TASE 2025: 250 C programs, 25 CWEs), using the paper's own prompt and scoring:

| Tool | CASTLE Score (max 1,250) | Precision | Recall |
|---|---:|---:|---:|
| **factlock + Claude Sonnet 5.5** (2 runs) | **949 / 962** | **70%** | 86–87% |
| GPT-o3 Mini · GPT-o1 · DeepSeek R1 · GPT-4o *(paper)* | 954–977 | 47–63% | 76–90% |
| Best static analyzer, ESBMC *(paper)* | 661 | 62% | 35% |
| CodeQL · Semgrep · SonarQube *(paper)* | 511–634 | 24–48% | 23–29% |

**Cost: you pay for what changed, not for the codebase.** Replaying the last 40 commits of [jq](https://github.com/jqlang/jq) with the same security review:

| | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Re-review every file at every commit | 719 | $53.32 | ~69 min |
| **factlock** | **49** (−93%) | **$7.44** (−86%) | **32 min** |

Along the way, five of jq's own security fixes (an integer overflow in the tokenizer, a table over-read, unbounded import recursion, …) resolved findings that factlock had reported *before* the fix landed. A rerun on an unchanged commit costs $0 and gives identical results.

Method, caveats and the full tables: [BENCHMARKS.md](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md). Everything is reproducible from [`bench/`](https://github.com/emergentai/factlock/tree/main/bench).

## Why

Linters are fast because each rule is cheap and deterministic. Many checks worth having are neither:

- "Does every API mutation validate what the frontend validates?" means reading a form, a resolver and a model, often with an LLM.
- "Do the doc comments still describe the code?" is a judgement call.
- "Which endpoints have no traffic?" needs a metrics query.

Run checks like that naively and you pay for the whole codebase on every commit, get a different answer every time, and cannot tell a real finding from an LLM making something up. factlock fixes those three problems with one idea: **a Fact is locked to the inputs it was derived from.**

## What you get

- **Content-addressed cache with real dependencies.** Each Fact records the hash of every file it read and of every part of every upstream Fact it used. It is reused while they all match, so a revert hits the cache again and an unrelated upstream edit doesn't invalidate you.
- **LLM workers that show their work.** `askClaude` runs a read-only [Claude Code](https://docs.claude.com/en/docs/claude-code) worker, records every file it actually opened as a dependency, and marks the answer `suspect` when it cites a file or line it never saw. Suspect answers become *unconfirmed* findings, not failures.
- **A hard budget.** Parallel workers reserve their spend cap against one run budget, so together they cannot overshoot it. A failed or over-budget step falls back to the last good Fact, marked stale; it never fails the run.
- **Finding history.** Findings have stable identities with no line numbers in them, so every run knows what is new, what is still open (and since when) and what was resolved.
- **Adoptable on a big codebase.** Accept today's findings as a baseline and fail CI only on new ones. Waive the rest with an owner, a reason and an expiry date.
- **Small and boring.** Zero runtime dependencies. One SQLite file (Node's built-in `node:sqlite`) and a folder of JSON blobs. TypeScript config, no build step for your checks.

## Quick start

Requires Node.js 22.18 or later.

```bash
npm install --save-dev factlock
npx factlock init      # writes factlock.config.ts (.mts outside ESM packages) with a sample check
npx factlock run       # extract, evaluate, record, print the report
```

The sample check flags `TODO` comments without an issue reference. Run it twice: the second run reuses every Fact. Then copy a finding id from the report:

```bash
npx factlock explain 'todo-issue|src/server.ts||todo-without-issue|1fd3bc6a'
npx factlock baseline  # accept today's findings; fail only on new ones
```

The [examples](examples/) folder has a code-only check and an LLM check you can run as-is.

## How it works

```mermaid
flowchart LR
    cfg["<b>Config</b><br/><small>targets + checks</small>"]
    subgraph run ["factlock run"]
        direction LR
        ext["<b>Extract</b><br/><small>stage by stage;<br/>reuse valid Facts,<br/>run the rest</small>"]
        eval["<b>Evaluate</b><br/><small>pure: Facts → findings</small>"]
        rec["<b>Record</b><br/><small>waivers, baseline,<br/>history</small>"]
        ext --> eval --> rec
    end
    store[("<b>.factlock/</b><br/><small>SQLite + Fact blobs</small>")]
    cfg --> ext
    ext <--> store
    rec --> store
    store --> out["<b>report / explain</b>"]
```

| Concept | What it is |
|---|---|
| **Target** | The unit results are reported on: a file, an endpoint, a table. Your config lists them. |
| **Check** | A set of extractors plus a pure `evaluate` (Facts → findings). No I/O in `evaluate`, ever. |
| **Extractor** | One slow step for one *subject* (a file, a function, a query). Code or LLM. Runs in a numbered *stage*; later stages can read earlier Facts. |
| **Fact** | An extractor's output for one subject, stored with its **deps**: file hashes, slices of other Facts, or pinned external refs. |
| **Finding** | Something to fix, identified by `check\|target\|locus\|rule\|discriminator`. Never a line number. |
| **State** | `open`, `resolved`, `waived` or `baselined`. A target's status is `pass`, `fail`, `unknown` or `n/a`, and is *unconfirmed* or *stale* when it rests on doubtful evidence. |

[ARCHITECTURE.md](https://github.com/emergentai/factlock/blob/main/ARCHITECTURE.md) explains the runner and the store in detail.

## Writing a check

A check is a plain object. This one is the whole of [examples/todo-issues](examples/todo-issues/factlock.config.ts), minus imports:

```ts
const scanTodos: Extractor<{ todos: { line: number; text: string }[] }> = {
  id: 'todos',
  version: '1',           // bump when run() changes: invalidates its cached Facts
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

const todoNeedsIssue: Check = {
  id: 'todo-issue',
  extractors: [scanTodos],
  evaluate(targets, facts) {
    const findings = targets.flatMap((t) => {
      const fact = facts.get<{ todos: { line: number; text: string }[] }>('todos', t.id);
      return (fact?.payload.todos ?? [])
        .filter((todo) => !/TODO\(#\d+\)/.test(todo.text))
        .map((todo) => ({
          check: 'todo-issue', target: t.id, locus: '', rule: 'todo-without-issue',
          discriminator: hashValue(todo.text).slice(0, 8),
          confirmed: true, fresh: fact?.fresh ?? true, severity: 'low' as const,
          message: `TODO without an issue reference: ${todo.text}`,
          evidence: [`${t.id}:${todo.line}`],
        }));
    });
    return { findings };
  },
};

export default defineConfig({
  targets: ({ root }) => listSourceFiles(root).map((id) => ({ id, kind: 'file' })),
  checks: [todoNeedsIssue],
});
```

The rules that keep results trustworthy:

1. **All slow work is an extractor.** `evaluate` and `status` are pure, so changing them costs nothing on the next run.
2. **Declare every input.** A dep you forget is a cache that goes stale silently. Prefer `sliceDep(facts, 'other', subject, 'some.path')` over depending on a whole upstream Fact.
3. **Unproven is unconfirmed.** If a finding rests on a `suspect` Fact, set `confirmed: false`.
4. **No line numbers in identities.** Put them in `evidence`, where `explain` shows the cited lines.

More in [docs/writing-checks.md](docs/writing-checks.md).

## LLM extractors

`askClaude` turns a prompt and a JSON Schema into a ready-to-store extractor result:

```ts
const judge: Extractor<Verdicts> = {
  id: 'doc-judge', version: '1', producer: 'llm', cached: true, stage: 2,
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

The worker is `claude -p` with only `Read`, `Grep` and `Glob`, no project settings, no MCP servers, no session saved, and a per-call `--max-budget-usd` reserved against the run budget. It uses however `claude` is authenticated on the machine: a Claude login, `ANTHROPIC_API_KEY`, or a gateway via `ANTHROPIC_BASE_URL`. Every prompt and event stream is kept under `.factlock/scratch/logs/` for the latest run.

Two-stage checks are the pattern that keeps LLM cost down: a free code stage decides *which* subjects need judging, and only those reach the LLM. See [docs/llm-extractors.md](docs/llm-extractors.md).

## CLI

| Command | What it does |
|---|---|
| `factlock init` | Write a starter `factlock.config.ts` and ignore `.factlock/`. |
| `factlock run` | Extract what changed, evaluate, record a run, print the report. |
| `factlock report [run] [--json]` | Print a recorded run (default: latest). |
| `factlock explain '<finding>'` | The evidence chain behind one finding: the Facts, what they read, the cited lines. |
| `factlock runs` | Recent runs with commit, status and LLM cost. |
| `factlock baseline` | Accept the latest run's open findings as existing debt (`factlock.baseline.json`). |
| `factlock gc [--keep 3]` | Delete cached Facts that can no longer be used. |

`run` options: `--checks a,b`, `--scope 'src/api/*'`, `--dry-run` (list LLM work, spend nothing), `--no-cache`, `--budget-usd 5`, `--concurrency 4`, `--extract-only <ids>`, `--option key=value`, `--fail-on confirmed|open|none`, `--json`, `--quiet`.

Exit codes: `0` passed, `1` findings at or above `--fail-on` (default: confirmed open findings), `2` usage or configuration error.

## In CI

Keep `.factlock/` between builds and CI only pays for what each commit changed:

```yaml
- uses: actions/cache@v4
  with:
    path: .factlock
    key: factlock-${{ github.sha }}
    restore-keys: factlock-
- run: npx factlock run --budget-usd 2
```

Commit `factlock.waivers.json` and `factlock.baseline.json`; never commit `.factlock/`. [docs/ci.md](docs/ci.md) has a full workflow, including posting the report as a PR comment.

## Waivers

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

Without `locus` and `rule` a waiver covers the whole target; with them, one finding. Expired waivers stop applying and are listed after the run.

## Status

factlock 0.x is young but its core is not: it was extracted from an internal tool that audits every operation of a large GraphQL API with three checks, two of them LLM-driven, where it keeps a full cold run inside a fixed budget and makes warm reruns free. The API may still change before 1.0; breaking changes will be listed in [CHANGELOG.md](CHANGELOG.md).

Ideas on the roadmap: SARIF output for GitHub code scanning, an HTML dashboard, more LLM providers behind the same worker interface, and a `facts` command for inspecting the cache. Contributions are welcome; start with [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
