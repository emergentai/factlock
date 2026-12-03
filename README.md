# factlock

**Run LLM code audits on every commit, and pay only for what changed.**

Claude can now review code well: for security bugs, stale doc comments, a mutation that skips the validation its form does. Running that review in CI is the hard part. Done naively, every commit re-reads the whole codebase, every run gives a different answer, and nothing tells you when the model cites a line it never opened.

factlock is a small engine that fixes all three with one idea: **every result is locked to the exact inputs it was derived from.** It reuses a result until one of those inputs changes, re-runs only what did, refuses to trust an answer that cites code the model never read, and keeps the history of every finding across runs.

```text
$ npx factlock run        # a repo of 217 files, after editing 3 of them
Extract stage 2/2: doc-judge · 3 to run, 214 reused
  stage 2/2 done in 21.4s · LLM $0.07 of $5
Evaluate doc-comments: 217 targets · 2 fail, 215 pass · 2 open findings
```

The first run pays for everything. After that, editing one file costs one LLM call, and a rerun on the same commit costs nothing and gives byte-identical results.

Every check you write gets, with no extra code:

- **Incremental reruns.** Each result records the hash of every file it read and every slice of upstream data it used. Change one, and only that result is redone. Revert, and the cache hits again.
- **LLM answers that show their work.** Claude runs read-only. Every file it opens becomes a dependency, and an answer that cites a file or line it never saw is marked *unconfirmed*, not reported as fact.
- **A hard budget.** Parallel workers reserve their spend against one cap, so together they cannot overshoot it. A failed or over-budget step falls back to its last good result, marked stale, and the run still finishes.
- **Finding history.** Findings have stable identities with no line numbers in them, so every run knows what is new, what is still open (and since when) and what was fixed.
- **A way in on a big codebase.** Accept today's findings as a baseline and fail CI only on new ones. Waive the rest with an owner, a reason and an expiry date.
- **Nothing to run.** Zero runtime dependencies: one SQLite file (Node's built-in `node:sqlite`) and a folder of JSON blobs under `.factlock/`.

## Measured on a real project

We replayed the last 40 commits of [jq](https://github.com/jqlang/jq) with a Claude security review of every C file, the way CI would run it on each commit:

| | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Re-review every file at every commit | 719 | $53.32 | ~69 min |
| **factlock** | **49** (−93%) | **$7.44** (−86%) | **32 min** |

Five of jq's own security fixes (an integer overflow in the tokenizer, a table over-read, unbounded import recursion, …) resolved findings factlock had reported *before* the fix landed.

factlock doesn't make a review smarter; that is up to your prompt and model. It makes the review cheap enough to run on every commit, and trustworthy enough to act on. Method, caveats and per-commit numbers are in [BENCHMARKS.md](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md), and all of it is reproducible from [`bench/replay`](https://github.com/emergentai/factlock/tree/main/bench/replay).

## Try it (2 minutes)

Needs Node.js 22.18 or newer.

```sh
npm install --save-dev factlock
npx factlock init      # writes factlock.config.ts (.mts outside ESM packages) with a sample check
npx factlock run
```

The sample check flags `TODO` comments that don't reference an issue. It needs no LLM, so it's free:

```text
Extract stage 1/1: todos · 2 to run, 0 reused
Evaluate todo-issue: 2 targets · 1 fail, 1 pass, 0 unknown · 1 open findings

- low `todo-issue|src/server.ts||todo-without-issue|1fd3bc6a` (new)
  TODO without an issue reference: // TODO: handle SIGTERM gracefully
  Fix: Write it as TODO(#<issue>) or remove it.
```

Run it again and every result comes from the cache (`0 to run, 2 reused`). Then ask for the evidence behind a finding, and accept what's there today so CI fails only on new ones:

```sh
npx factlock explain 'todo-issue|src/server.ts||todo-without-issue|1fd3bc6a'
npx factlock baseline
```

For an LLM check you can run as-is, see [examples/doc-comments](https://github.com/emergentai/factlock/tree/main/examples/doc-comments). It needs the [`claude` CLI](https://docs.claude.com/en/docs/claude-code), signed in.

## How it works

```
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
                                                 .factlock/  SQLite + Fact blobs, read by the next run
```

| Concept | What it is |
|---|---|
| **Target** | The unit results are reported on: a file, an endpoint, a table. Your config lists them. |
| **Check** | A set of extractors plus a pure `evaluate` (Facts → findings). |
| **Extractor** | One slow step for one *subject* (a file, a function, a query), in code or by LLM. It runs in a numbered *stage*, and later stages can read earlier Facts. |
| **Fact** | An extractor's output for one subject, stored with its **deps**: file hashes, slices of other Facts, or pinned external refs. |
| **Finding** | Something to fix, identified by `check\|target\|locus\|rule\|discriminator`. Never by line number. |
| **State** | A finding is `open`, `resolved`, `waived` or `baselined`. A target is `pass`, `fail`, `unknown` or `n/a`, and *unconfirmed* or *stale* when it rests on doubtful evidence. |

[ARCHITECTURE.md](https://github.com/emergentai/factlock/blob/main/ARCHITECTURE.md) explains the runner and the store in detail.

## Write a check

A check is a plain object in a TypeScript config, with no build step. This is the whole of [examples/todo-issues](https://github.com/emergentai/factlock/blob/main/examples/todo-issues/factlock.config.ts), minus imports:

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

Four rules keep the results trustworthy:

1. **All slow work is an extractor.** `evaluate` and `status` are pure, so changing them costs nothing on the next run.
2. **Declare every input.** A dep you forget is a cache that goes stale silently. Prefer `sliceDep(facts, 'other', subject, 'some.path')` to depending on a whole upstream Fact.
3. **Unproven is unconfirmed.** If a finding rests on a `suspect` Fact, set `confirmed: false`.
4. **No line numbers in identities.** Put them in `evidence`, where `explain` prints the cited lines.

More in [docs/writing-checks.md](https://github.com/emergentai/factlock/blob/main/docs/writing-checks.md).

## Ask Claude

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

Notice the shape: a free code stage (`documented`) decides *which* files need judging, and only those reach the LLM. Two-stage checks are how you keep LLM cost down.

The worker is `claude -p` with only `Read`, `Grep` and `Glob`: no project settings, no MCP servers, no saved session, and a per-call `--max-budget-usd` reserved against the run budget. It uses however `claude` is signed in on the machine: a Claude login, `ANTHROPIC_API_KEY`, or a gateway through `ANTHROPIC_BASE_URL`. The default model is Claude Sonnet 5.5. Every prompt and event stream from the latest run is kept under `.factlock/scratch/logs/`.

More in [docs/llm-extractors.md](https://github.com/emergentai/factlock/blob/main/docs/llm-extractors.md).

## In CI

Keep `.factlock/` between builds, and each commit pays only for what it changed:

```yaml
- uses: actions/cache@v4
  with:
    path: .factlock
    key: factlock-${{ github.sha }}
    restore-keys: factlock-
- run: npx factlock run --budget-usd 2
```

Commit `factlock.baseline.json` and `factlock.waivers.json`. Never commit `.factlock/`. [docs/ci.md](https://github.com/emergentai/factlock/blob/main/docs/ci.md) has a full workflow, including posting the report as a PR comment.

### Waivers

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

Without `locus` and `rule`, a waiver covers the whole target; with them, one finding. When a waiver expires it stops applying, and the run lists it.

## CLI

| Command | What it does |
|---|---|
| `factlock init` | Write a starter `factlock.config.ts` and ignore `.factlock/`. |
| `factlock run` | Extract what changed, evaluate, record a run, print the report. |
| `factlock report [run] [--json]` | Print a recorded run (default: the latest). |
| `factlock explain '<finding>'` | The evidence behind one finding: the Facts, what they read, the cited lines. |
| `factlock runs` | Recent runs with commit, status and LLM cost. |
| `factlock baseline` | Accept the latest run's open findings as existing debt. |
| `factlock gc [--keep 3]` | Delete cached Facts that can no longer be used. |

`run` takes `--checks a,b`, `--scope 'src/api/*'`, `--dry-run` (list the LLM work, spend nothing), `--no-cache`, `--budget-usd 5`, `--concurrency 4`, `--extract-only <ids>`, `--option key=value`, `--fail-on confirmed|open|none`, `--json` and `--quiet`.

Exit codes: `0` passed, `1` findings at or above `--fail-on` (default: confirmed open findings), `2` usage or configuration error.

## What factlock is not (yet)

- **Not a linter.** If a rule is cheap and deterministic, a linter runs it faster. factlock is for checks that read a lot of code, call an LLM, or query production data.
- **Not a better reviewer.** What a check finds depends on its prompt and model. Re-reviewing a changed file can add or drop findings unrelated to the change; factlock keeps that churn to files that actually changed, and shows when each finding first appeared.
- **Claude only, for now.** `askClaude` is the one LLM worker. Code extractors can call anything.

Next, roughly in order: SARIF output for GitHub code scanning, more LLM providers behind the same worker interface, a `facts` command for inspecting the cache, and an HTML dashboard.

## Status

factlock 0.x is young, but its core is not. It was extracted from an internal tool that audits every operation of a large GraphQL API with three checks, two of them LLM-driven, where it keeps a full cold run inside a fixed budget and makes warm reruns free. The API may still change before 1.0; breaking changes go in [CHANGELOG.md](CHANGELOG.md).

Contributions are welcome. Start with [CONTRIBUTING.md](https://github.com/emergentai/factlock/blob/main/CONTRIBUTING.md).

## License

[MIT](LICENSE) © EmergentAI.
