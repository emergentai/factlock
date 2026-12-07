# CLI reference

```sh
npx factlock <command> [options]
```

`run` is the default command, so `npx factlock` on its own runs every check. `npx factlock --help` prints a summary of everything below.

## Commands

| Command | What it does |
|---|---|
| `factlock init` | Write a starter `factlock.config.ts` (`.mts` outside ESM packages) with a sample check, and add `.factlock/` to `.gitignore`. |
| `factlock run` | Re-run whatever changed, evaluate every check, record the run and print the report. |
| `factlock report [run]` | Print a recorded run. Defaults to the latest. |
| `factlock explain '<finding>'` | Show the evidence behind one finding: the cached results it rests on, the files they read, and the cited lines. |
| `factlock runs` | List recent runs with their commit, status and LLM cost. |
| `factlock baseline` | Accept the latest run's open findings as existing debt, in `factlock.baseline.json`. |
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
| `--extract-only <ids>` | | Run only these extractors and cache their results, without recording a run. Useful for warming the cache. |
| `--option key=value` | | Pass a value to your checks as `ctx.options.key`. Repeatable. |
| `--fail-on <level>` | `confirmed` | When to exit with code 1: on `confirmed` open findings, on any `open` finding, or `none`. |
| `--quiet` | | No progress output. |

## Other options

| Option | Commands | What it does |
|---|---|---|
| `--config <file>` | all | Use this config file instead of searching for one. |
| `--json` | `run`, `report` | Print machine-readable JSON instead of markdown. |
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

# Fail on anything open, including findings whose evidence didn't hold up
npx factlock run --fail-on open
```

See also: [Configuration](configuration.md) for config fields and environment variables, and [Running in CI](ci.md).
