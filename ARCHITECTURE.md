# Architecture

How factlock turns checks into recorded results, and how it stores them. This is for contributors and for anyone who wants to know exactly when a cached result is trusted. To *use* factlock, start with the [README](README.md).

## Design in one paragraph

Every slow step is an **extractor**, and its output is a **Fact** stored with the exact inputs it read (**deps**). A run reuses a Fact when all of its deps still match and re-extracts it otherwise. Everything after extraction (`evaluate`, waivers, baseline, history, status) is pure code over the Facts, so it is cheap to change and deterministic to replay. The runner knows nothing about what a check measures: it schedules extraction, caches results and records what checks return.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg">
    <img src="docs/assets/how-it-works.svg" alt="Your checks feed factlock run, which extracts (reusing every result whose inputs are unchanged), evaluates results into findings, and records them against the last run. Cached results and run history live in .factlock/. The output is a report of new, still open and fixed findings." width="940">
  </picture>
</p>


## Source layout

| File | Role |
|---|---|
| `src/types.ts` | The whole vocabulary: `Target`, `Check`, `Extractor`, `Dep`, `Fact`, `Finding`, `Waiver`. Start here. |
| `src/runner.ts` | `execute()`: one run, from target Facts to recorded results. |
| `src/facts.ts` | The run's Fact view, dependency helpers (`fileDep`, `sliceDep`, `pinnedDep`), and `DepChecker`, which decides whether a stored Fact is still valid. |
| `src/store.ts` | The SQLite index and the blob files, and importing another store's Facts. |
| `src/waivers.ts` | Waivers (with expiry) and the baseline file. |
| `src/llm/worker.ts` | What every backend shares: worker arguments and results, budget reservation, prices. |
| `src/llm/ask.ts` | `runWorker` (dispatch to a backend, inside the budget) and `askLLM` (a worker call as a ready-to-store extractor result). |
| `src/llm/claude-code.ts` | The `claude-code` backend: a headless `claude -p` process and its event stream. |
| `src/llm/api.ts` | The `anthropic` and `openai` backends: factlock's own agent loop with read-only tools sandboxed to the root. |
| `src/llm/evidence.ts` | Which files a worker saw, and which of its citations cannot be trusted. |
| `src/markdown.ts` | Markdown checks: parsing `factlock/*.md`, the LLM and pattern checks built from them, and `eject`. |
| `src/scanner.ts` | Scanner checks (`run:` / `sarif:`): reading SARIF into alerts with line-independent ids, running the scanner, and the per-alert triage. |
| `src/files.ts` | Listing a project's files (what git doesn't ignore) and globs. |
| `src/report.ts` | Markdown and JSON reports, and `explain`. |
| `src/output.ts` | SARIF, the pull request summary (what changed against a base run), and GitHub annotations. |
| `src/templates.ts` | The starter checks and workflow `init` writes. |
| `src/config.ts`, `src/cli.ts` | Loading the config (or a `factlock/` directory alone) and the command line. |
| `src/util.ts`, `src/git.ts`, `src/progress.ts` | Hashing and stable JSON, the current commit, and the progress bar. |

## A run

```mermaid
flowchart TD
    start(["execute()"]) --> t["<b>1. Target Facts</b><br/><small>each target's meta is a Fact, so extractors can depend on it</small>"]
    t --> sel["<b>2. Select</b><br/><small>targets in --scope; each check keeps those where appliesTo() holds</small>"]
    sel --> stage

    subgraph stage ["3. For each stage, lowest first"]
        direction TB
        subj["Each extractor lists subjects for its targets<br/><small>equal subjects are extracted once and shared</small>"]
        valid{"Stored Fact for<br/>(extractor, version, subject)<br/>whose deps all still match?"}
        reuse["Reuse it"]
        queue["Queue the subject"]
        exec["Run: code one by one,<br/>LLM in a pool of --concurrency,<br/>batch extractors all at once"]
        put["Store payload blob + facts row + deps"]
        fail["On error or budget stop:<br/>newest stored Fact, marked stale"]
        subj --> valid
        valid -- yes --> reuse
        valid -- no --> queue --> exec
        exec -- ok --> put
        exec -- error --> fail
    end

    stage --> stop{"dry run or<br/>extract-only?"}
    stop -- yes --> done(["return; nothing recorded"])
    stop -- no --> rec["<b>4. Record</b><br/><small>run row (commit, dirty), then per check:<br/>evaluate() → findings, measurements, inputs;<br/>waiver / baseline / open; history; status()</small>"]
```

### Stages

An extractor declares a numeric `stage`. All of one stage finishes before the next starts, because a later extractor may list its subjects from, or depend on, an earlier extractor's Facts. The usual shape is a free code stage that finds the work and an LLM stage that does it.

### Validity

A Fact is keyed by `(extractor, version, subject)` and stored with its deps:

| Dep | Records | Still valid when |
|---|---|---|
| `file` | a path under the root and the sha256 of its bytes | the file hashes the same (a missing file hashes as `missing`) |
| `slice` | `<extractor>/<subject>#<dot.path>` and the hash of that part of the upstream payload in this run | that part hashes the same |
| `pinned` | an immutable external ref (a time window, a dataset version) | always |

For each subject the runner takes the **newest stored Fact whose deps all match** (`newestValid`). That is why a warm rerun costs nothing, why a revert is a cache hit, and why bumping `version` forces re-extraction. For `llm` extractors the stored version is `<version>@<model>` on the default `claude-code` backend and `<version>@<backend>:<model>` on the others, so changing the model or the backend re-extracts too. A Fact built on a slice of a stale upstream is itself stale (`slicesFresh`), even when its own hashes match.

`ctx.previousPayload(extractor, subject)` hands an extractor the newest payload of any version, valid or not, as a hint for a worker ("here is what you said last time; confirm or correct it"). It is deliberately not a dep.

Extractors with `cached: false` run every time; `putFact` returns the existing row when payload, status and deps are unchanged, so they don't grow the table.

### Failure and budget

- A failed extraction never fails the run. The subject falls back to its newest stored Fact, marked `fresh: false`; results built on it are stale and the run is recorded as `partial`.
- `--budget-usd` is one pool for the run. Each LLM worker reserves its cap against what is left minus what running workers may still spend, waits when running workers hold everything left, and gets nothing once the budget or a provider limit is hit. A failed call is charged what it cost, once, even when one batch call failed for many subjects.
- `--dry-run` walks every stage, runs code extractors in memory, lists LLM work without calling it, and records nothing. Subjects that a stage would list from LLM output not yet cached are therefore not listed.

### Recording

Everything after extraction is pure code over the Fact view.

1. `evaluate(targets, facts, ctx)` gets every applicable target in scope at once and returns findings, measurements and per-target inputs (fresh, missing). The runner rejects results for targets the check was not given, and duplicate finding identities.
2. Each finding becomes `waived` (an active waiver covers it, or the whole target), `baselined` (in the baseline file, or set by the check) or `open`. Its `since` is carried over from the previous run while it stays unresolved.
3. Findings the previous run covering that (check, target) produced, and this one did not, are recorded as `resolved`. A finding that sets `supersedes` links the one it replaced.
4. `status(findings, inputs)` (default: `defaultStatus`) gives `pass`, `fail`, `unknown` or `n/a`, plus `confirmed` and `fresh`. Targets a check does not apply to get `n/a`.

A scoped run only records results for targets in scope; every other target keeps the results of the last run that covered it, and history is computed per (check, target) against that run.

## Storage

```text
.factlock/
├── factlock.db       SQLite (WAL): the index and the run records
├── facts/<sha256>.json   one file per distinct payload, written once
└── scratch/          the latest run's worker logs and prompts; cleared every run
```

```mermaid
erDiagram
    runs ||--o{ targets : run_id
    runs ||--o{ findings : run_id
    runs ||--o{ results : run_id
    runs ||--o{ measurements : run_id
    facts ||--o{ fact_deps : fact_id
    runs {
        text id PK
        text commit_sha
        int dirty
        text params
        text checks
        text status
        real llm_cost_usd
    }
    targets {
        text run_id PK
        text target PK
        text kind
        text meta
    }
    findings {
        text run_id PK
        text check_id PK
        text target PK
        text locus PK
        text rule PK
        text discriminator PK
        text state
        int confirmed
        int fresh
        text severity
        text message
        text detail
        text evidence
        text since
    }
    results {
        text run_id PK
        text check_id PK
        text target PK
        text status
        int confirmed
        int fresh
        text reason
    }
    measurements {
        text run_id PK
        text check_id PK
        text target PK
        text metric PK
        real value
    }
    facts {
        int id PK
        text blob
        text extractor
        text extractor_version
        text subject
        text producer
        text model
        text status
        real cost_usd
    }
    fact_deps {
        int fact_id
        text type
        text ref
        text hash
    }
```

Two independent halves:

- **The Fact cache** (`facts`, `fact_deps`, blobs) outlives runs. It is keyed by extractor, version and subject, never by run. Payloads are content-addressed, so identical outputs share one file.
- **The run records** (`runs`, `targets`, `findings`, `results`, `measurements`) are one snapshot per run.

A finding's `evidence` lists the blob keys of the Facts behind it next to its `path:line` citations; that is how `explain` walks from a finding to what the worker read.

The schema version lives in `PRAGMA user_version`. A store written by a newer factlock is refused rather than misread.

## Where to change things

| To change | Look at |
|---|---|
| What counts as a valid cached Fact | `DepChecker` in `src/facts.ts` |
| Scheduling, budget, fallback | `execute()` in `src/runner.ts`, `reserve()` in `src/llm/worker.ts` |
| A table or column | `SCHEMA` in `src/store.ts`; bump `SCHEMA_VERSION` and add a migration |
| How a worker is started | `runWorker()` in `src/llm/ask.ts` dispatches to `runClaudeCode()` in `src/llm/claude-code.ts`, or `runAnthropic()` / `runOpenAi()` in `src/llm/api.ts` |

## Comparing with a base branch

Every run records the branch it ran on (`params.ref`) and its reuse statistics (`params.stats`: LLM calls made and reused, and the spend reuse avoided, summed from the stored cost of each reused Fact). `--base-ref main` finds the latest run recorded on `main` in the same store and compares finding ids: new is open now and not open, waived or baselined there; fixed is open there, gone now, on a target this run covered. In CI the store a pull request restores descends from its base branch's, so that run is there.

