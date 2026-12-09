# Markdown checks

A markdown check is a custom LLM audit in one file, with no code and no config. Put it in a `factlock/` directory at the root of the repository:

```text
factlock/
  security.md      # one check per file; the file name is its id
  doc-drift.md
  no-secrets.md
```

`npx factlock init` writes three starters. `npx factlock init --template security,claude-security-review,semgrep,codeql,docs,api,secrets,todo` picks them.

## The format

```markdown
---
description: Every API endpoint checks the caller may act on the resource
files: ["src/routes/**/*.ts"]
exclude: ["**/*.test.ts"]
severity: high
tools: read
max-usd: 0.5
---
For every route in this file, check that it verifies the caller owns the resource,
not only that they are signed in. Open the middleware it calls before you decide.
Report a route only when you can cite the line that lets a non-owner through.
```

The front matter says which files the check covers. The body is the rule, in plain English. factlock asks the model once per covered file, with the file in the prompt, and turns its answer into findings. (A file over 120,000 characters is not put in the prompt; the model reads it with its tools instead, even under `tools: none`.)

| Key | Default | Meaning |
|---|---|---|
| `files` | *required* | Globs of the files to check. `**` matches any number of directories, `*` anything but `/`, `{a,b}` alternatives. A glob without `/` matches a file name anywhere (`*.md`); a leading `/` anchors it at the root (`/README.md`). |
| `exclude` | none | Globs to skip. |
| `id` | the file name | The check id, used in finding ids and `--checks`. |
| `description` | the id | One line, shown in reports. |
| `severity` | `medium` | Severity of findings that don't set one: `high`, `medium` or `low`. |
| `tools` | `read` | `read`: the model may open other project files. `none`: it sees only the file. |
| `max-usd` | `0.5` | Spend cap for one file's call. |
| `max-bytes` | `200000` | Larger files are skipped. |
| `pattern` | | A regular expression. The check becomes a free code check (no LLM) that reports every match. |
| `flags` | | Regex flags for `pattern`, e.g. `i`. |
| `message` | the description | With `pattern`: the finding message. |
| `redact` | `false` | With `pattern`: replace the match with `****` in messages. Use it for secrets. |
| `run` | | A command that prints SARIF: the check becomes a [scanner check](scanners.md). The model triages each alert instead of reviewing each file. |
| `sarif` | | SARIF files to read (`*` allowed in the file name), written by an earlier step. With `run`, read after the command. |

Files git ignores are never covered, and neither are binary files.

## What gets cached, and when it is asked again

Each answer is cached against:

- the file it reviewed,
- every other file the model opened while judging it (with `tools: read`), and
- the check itself: its body, description, severity and tools, and
- the model and backend.

So an answer is reused until one of those changes. For a doc-drift check, that means a page is re-checked when the page changes **or when the code it describes changes**, and otherwise only when you edit the check or switch models. Edit the rule and every covered file is asked again. Changing `files` or `exclude` only adds or removes targets.

When a file is asked again, the prompt includes the earlier answer's findings, and the model is told to keep each key for problems that still apply. That keeps finding identities, and their history, stable across edits.

## Findings

Each finding the model reports becomes:

| Part | From |
|---|---|
| id | `check|file|symbol|key`: the function, heading or config key the problem is in, and a short kebab-case name for the problem. No line numbers. |
| severity | the model's, else the check's `severity` |
| evidence | `file:line`, plus every `path:line` citation the model gave |
| confirmed | `false` when a citation names a file the model never saw, or a line past the end of a file |
| fix | the model's fix hint |

Unconfirmed findings are reported but don't fail the build under the default `--fail-on confirmed`.

## Writing a rule that works

- **One rule per check.** The model reports only violations of this rule.
- **Say what counts, and what does not.** List the concrete violations. Exclude style, speculation and hardening wishes. False positives are the main cost of an LLM check, and the rule is where you control them.
- **Ask for proof.** Say which lines prove a violation. Answers that can't point at lines are worth less.
- **Pick `tools` on purpose.** `none` is the cheapest and fully predictable: the answer depends only on the file. `read` lets the model open callers, middleware, or the code a doc describes, and each of those files becomes a dependency.
- **Use `pattern` when a regex decides it.** Secrets, banned APIs, TODO formats: a pattern check is free and exact.
- **Check the target count before the first run.** `npx factlock checks` lists each check with the number of files it covers; `npx factlock run --dry-run` lists the calls the first run will make.

## Outgrowing markdown

When a check needs a code stage (enumerating API operations, reading a schema, querying a service), turn it into TypeScript:

```sh
npx factlock eject api-audit
```

This writes `factlock/api-audit.check.ts`: the check written out as an extractor and an `evaluate` function, plus a helper that lists its targets. Add the check to `checks` in a `factlock.config.ts` and spread `apiAuditTargets(root)` into `targets`, delete the markdown file, and edit it like any other code.

The ejected code is a starting point that behaves the same on ordinary files, not a byte-for-byte copy: it always puts the file in the prompt (no fallback to tools for files over 120,000 characters), starts its extractor at `version: '1'` (so the first run asks every file again), and numbers repeated pattern matches differently (so pattern findings get new ids once). See [Writing checks](writing-checks.md) and [`examples/api-audit`](../examples/api-audit/factlock.config.ts), which audits each API operation as its own target.

Markdown checks and TypeScript checks can live side by side: a `factlock.config.ts` picks up `factlock/*.md` too (set `checksDir` to use another directory).
