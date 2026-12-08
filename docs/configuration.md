# Configuration

Most projects need no config file: a `factlock/` directory of [markdown checks](markdown-checks.md) is enough. Add a config file when you write checks in TypeScript, or to change defaults. Two optional JSON files hold waivers and the baseline.

## The config file

`factlock` looks for the first of `factlock.config.ts`, `factlock.config.mts`, `factlock.config.js` or `factlock.config.mjs` in the current directory, then in each parent directory. A directory with only a `factlock/` folder of markdown checks counts too. Pass `--config <file>` to point at one directly.

TypeScript configs run through Node's built-in type stripping (Node 22.18+), so there is no build step. Use `.ts` in packages with `"type": "module"`, and `.mts` otherwise; `factlock init` picks the right one.

```ts
import { defineConfig } from 'factlock';

export default defineConfig({
  targets: ({ root }) => [/* { id, kind?, meta? } */],
  checks: [/* your checks */],

  // Everything below is optional.
  root: '.',
  budgetUsd: 5,
  concurrency: 4,
  model: 'claude-sonnet-5-5',
  options: { env: 'staging' },
  store: '.factlock',
  waivers: 'factlock.waivers.json',
  baseline: 'factlock.baseline.json',
});
```

`defineConfig` does nothing at runtime; it only gives you type checking.

| Field | Default | Description |
|---|---|---|
| `targets` | required with `checks` | An array of targets, or a function `({ root }) => Target[]` (may be async), called once per run. Target ids must be stable across runs: finding history is keyed on them. Files covered by markdown checks are added automatically. |
| `checks` | `[]` | Your TypeScript checks. Markdown checks are added to them. |
| `checksDir` | `factlock` | Directory of markdown checks. |
| `backend` | `FACTLOCK_BACKEND`, else `claude-code` | `claude-code`, `anthropic` or `openai`. See [Backends](backends.md). Part of every LLM answer's cache key. |
| `root` | the config file's directory | Project root. File deps and relative paths below resolve against it. |
| `budgetUsd` | `5` | LLM spend cap per run, in USD. `--budget-usd` overrides it. |
| `concurrency` | `4` | Parallel LLM workers. `--concurrency` overrides it. |
| `model` | `FACTLOCK_MODEL`, else `claude-sonnet-5-5` | Model for LLM workers. It is part of every LLM Fact's cache key, so changing it re-asks everything once. |
| `options` | `{}` | Passed to extractors and checks as `ctx.options`. `--option key=value` adds to or overrides it. |
| `store` | `.factlock` | Where the SQLite index and Fact blobs live. `FACTLOCK_HOME` overrides it. |
| `waivers` | `factlock.waivers.json` | Waivers file. Missing is fine. |
| `baseline` | `factlock.baseline.json` | Baseline file. Missing is fine. |

## Environment variables

| Variable | Effect |
|---|---|
| `FACTLOCK_HOME` | Store directory, overriding the config's `store`. |
| `FACTLOCK_MODEL` | Model for LLM workers when the config sets none. |
| `FACTLOCK_BACKEND` | LLM backend when the config sets none. |
| `FACTLOCK_PRICE` | `<input>,<output>` USD per million tokens, for API backends' cost accounting. |
| `FACTLOCK_EFFORT` | Effort level for the `anthropic` backend. |
| `FACTLOCK_CLAUDE_BIN` | Path to the `claude` binary to run (the test suite points it at a fake). |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | For the `openai` backend. |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` | Read by `claude` (the `claude-code` backend) or by the Anthropic SDK (the `anthropic` backend), not by factlock itself: authenticate, or route through an Anthropic-compatible gateway. |
| `FACTLOCK_LINK_SHA` | The commit that summary links point at (the action sets it to the pull request's head). Default: the run's commit. |

## Files

| Path | Commit it? | Contents |
|---|---|---|
| `factlock/*.md` | Yes | Markdown checks. |
| `factlock.config.ts` | Yes | Targets and TypeScript checks (optional). |
| `factlock.waivers.json` | Yes | Reviewed, expiring exceptions. |
| `factlock.baseline.json` | Yes | Findings accepted as existing debt, written by `factlock baseline`. |
| `.factlock/` | **No** | The cache and run history. Cache it in CI instead. It contains extracted data and LLM transcripts (see [SECURITY.md](../SECURITY.md)). |

### Waivers

A JSON array. Each waiver needs `check`, `targets`, `owner`, `reason` and `expires`:

```json
[
  {
    "check": "doc-comments",
    "targets": ["src/legacy/*"],
    "owner": "@platform-team",
    "reason": "Being rewritten in #482",
    "expires": "2027-03-31"
  },
  {
    "check": "todo-issue",
    "targets": ["src/server.ts"],
    "locus": "",
    "rule": "todo-without-issue",
    "discriminator": "1fd3bc6a",
    "owner": "@alice",
    "reason": "Tracked outside GitHub",
    "expires": "2027-01-15"
  }
]
```

- `targets` are target ids; `*` matches any run of characters.
- Without `locus` and `rule`, the waiver covers the whole target for that check. With them it covers matching findings; add `discriminator` to pin it to exactly one.
- `expires` is `YYYY-MM-DD`, inclusive. After that day the waiver stops applying and `factlock run` lists it, so expired exceptions surface instead of lingering.

### Baseline

Written by `factlock baseline` from the latest run's open (and already baselined) findings, as `{ "findings": [ ... ] }`. Baselined findings are reported but never fail the build; when one is fixed it shows up as resolved. Regenerate it whenever you want to accept the current state, and review the diff like any other change.

If the latest run was scoped (`--scope`), the baseline only covers those targets, and `baseline` warns you.
