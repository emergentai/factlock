# CLI reference

```sh
npx factlock <command> [options]
```

`run` is the default command, so `npx factlock` on its own runs every check. `npx factlock --help` prints a summary of everything below.

## Commands

| Command | What it does |
|---|---|
| `factlock init` | Write starter [markdown checks](markdown-checks.md) to `factlock/` and add `.factlock/` to `.gitignore`. `--template a,b` picks them (`security`, `claude-security-review`, `semgrep`, `codeql`, `docs`, `api`, `secrets`, `todo`; default `security,docs,secrets`), `--github` also writes `.github/workflows/factlock.yml`, and `--typescript` writes a TypeScript config with a sample check instead (`factlock.config.ts` in a `"type": "module"` package, else `factlock.config.mts`). |
| `factlock run` | Re-run whatever changed, evaluate every check, record the run and print the report. |
| `factlock report [run]` | Print a recorded run in any `--format`. Defaults to the latest. |
| `factlock checks` | List every check with the number of targets it covers, whether it uses an LLM, and where it is defined. |
| `factlock eject <check>` | Write a markdown check out as an editable TypeScript check (`factlock/<check>.check.ts`). |
| `factlock explain '<finding>'` | Show the evidence behind one finding: the cached results it rests on, the files they read, and the cited lines. |
| `factlock runs` | List recent runs with their commit, status and LLM cost. |
| `factlock baseline` | Accept the latest run's open findings as existing debt, in `factlock.baseline.json`. |
| `factlock import <dir>` | Copy the cached answers of another store (for example a pull request's) into this one. They are reused only where every input they read still matches. |
| `factlock gc` | Delete cached results that can no longer be used. |

## Options for `run`

| Option | Default | What it does |
|---|---|---|
| `--checks a,b` | all | Run only these checks. |
| `--scope 'src/api/*'` | all | Run only on these targets. Comma-separated; `*` is a wildcard. |
| `--dry-run` | | List the LLM calls a run would make. Spends nothing and records nothing. |
| `--no-cache` | | Ignore cached results and redo everything. |
| `--budget-usd <n>` | config, else `5` | Cap on LLM spend for the whole run. |
| `--concurrency <n>` | config, else `4` | How many LLM calls run in parallel. |
| `--backend <id>` | config, `FACTLOCK_BACKEND`, else `claude-code` | `claude-code`, `anthropic` or `openai`. See [Backends](backends.md). |
| `--model <id>` | config, `FACTLOCK_MODEL`, else `claude-sonnet-5-5` | Model for LLM calls. |
| `--ref <name>` | CI's branch, else git's | The branch recorded on the run, so later runs can compare against it. |
| `--base-ref <name>` | | Compare with the latest run recorded on this branch: what is new, what was fixed. Used by `--fail-on new`, summaries and annotations. |
| `--sarif <file>` | | Also write SARIF 2.1.0 for GitHub code scanning. |
| `--summary <file>` | | Also write the pull request summary (markdown). |
| `--format <f>`, `-o <file>` | `markdown` | Print the report as `markdown`, `json`, `sarif`, `summary`, `annotations` or `html`, to stdout or a file. |
| `--extract-only <ids>` | | Run only these extractors and cache their results, without recording a run. Useful for warming the cache. |
| `--option key=value` | | Pass a value to your checks as `ctx.options.key`. Repeatable. |
| `--fail-on <level>` | `confirmed` | When to exit with code 1: on `confirmed` open findings, on `new` confirmed findings (not in the `--base-ref` run, or first seen in this run), on any `open` finding, or `none`. |
| `--quiet` | | No progress output. |

## Other options

| Option | Commands | What it does |
|---|---|---|
| `--config <file>` | all | Use this config file (or `factlock/` directory) instead of searching for one. |
| `--json` | `run`, `report` | Same as `--format json`. |
| `--format <f>` | `run`, `report` | `markdown`, `json`, `sarif`, `summary` (the PR comment), `annotations` (GitHub workflow commands) or `html` (a readable page of every open issue). |
| `--base-ref <name>` | `run`, `report` | For `summary` and `annotations`: what changed relative to the latest run on this branch. |
| `--run <id>` | `explain` | Explain a finding as of an earlier run. |
| `--keep <n>` | `gc` | How many cached results to keep per extractor and input. Default `3`. |
| `-v`, `--version` | | Print the version. |
| `-h`, `--help` | | Print help. |

## Output

The report goes to **stdout** and progress to **stderr**, so this captures a clean markdown report:

```sh
npx factlock run > report.md
```

With `--json`, stdout holds the run, a summary per check, every result and every finding (each with its `id` and an `isNew` flag).

| Format | For |
|---|---|
| `markdown` | Reading in a terminal; every check, every open finding. |
| `summary` | A pull request comment or job summary: new and fixed findings first, then cost and the LLM spend reuse avoided. |
| `sarif` | GitHub code scanning and other SARIF tools. Every result carries a stable fingerprint of its finding id; waived and baselined findings are suppressed. |
| `annotations` | GitHub Actions: one `::error`/`::warning`/`::notice` per new finding, at the line it cites. |
| `html` | People: one self-contained page with every open issue, worst first and grouped by check, with how to fix each. No scripts or external files, so it opens anywhere. `npx factlock report --format html -o report.html`. |
| `json` | Dashboards and scripts. |

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Passed: no findings at or above `--fail-on`. |
| `1` | Findings at or above `--fail-on`. |
| `2` | Usage or configuration error. |

## Finding IDs

`explain` takes a finding's ID, as printed in the report:

```text
todo-issue|src/server.ts||todo-without-issue|1fd3bc6a
```

It is made of the check, the target, where in the target (may be empty), the rule, and a short tag that tells apart several findings of the same rule. It never contains a line number, so it stays the same when unrelated code moves. Quote it in the shell: it contains `|`.

## Common recipes

```sh
# What would this PR cost to check?
npx factlock run --dry-run

# Re-check one directory with a tight budget
npx factlock run --scope 'src/api/*' --budget-usd 1

# Report only; never fail the build
npx factlock run --fail-on none

# A pull request: fail only on what it introduced, write the PR comment and SARIF
npx factlock run --base-ref main --fail-on new --format summary -o summary.md --sarif factlock.sarif

# Fail on anything open, including findings whose evidence didn't hold up
npx factlock run --fail-on open
```

See also: [Configuration](configuration.md) for config fields and environment variables, and [Running in CI](ci.md).
