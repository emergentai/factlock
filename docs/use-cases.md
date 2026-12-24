# Four things to run on every commit

**1. A whole-repo security sweep.** `factlock/security.md` reviews every source file for exploitable bugs. The first run reviews everything; after that a commit costs one call per file it changed. This is the [jq benchmark](../BENCHMARKS.md): five of jq's own security fixes in the replay window fixed problems factlock had already reported.

Already use Anthropic's [claude-code-security-review](https://github.com/anthropics/claude-code-security-review)? It reviews a pull request's diff, so a bug in code nobody touches is never looked at. `npx factlock init --template claude-security-review` adapts its review prompt and false-positive rules to review every whole source file, with each answer cached until the file, or anything the model read to judge it, changes.

**2. An audit of every API operation.** Authentication, authorization on the specific resource, input validation, pagination and rate limits, for every route or resolver. `npx factlock init --template api` starts from one markdown check; [`examples/api-audit`](../examples/api-audit/factlock.config.ts) makes every operation (`DELETE /projects/:id`) its own target with its own history, and re-judges it when its handler or any middleware it relies on changes. factlock was extracted from a tool that does this for a large GraphQL API.

**3. Docs that drift from the code.** `factlock/doc-drift.md` checks each page's commands, flags, defaults, paths and examples against the code. The model opens the files a page describes, and those files become part of the answer's key, so a page is re-checked when the page changes **or when the code it describes changes**, and never otherwise.

**4. Semgrep or CodeQL alerts, triaged.** Static analyzers are free and noisy. `npx factlock init --template semgrep` (or `codeql`) runs the scanner and asks the model about each alert once: real, false positive, or uncertain, with the lines that prove it. The verdict is kept until the alert's code changes, so a warm run triages nothing, and the alerts that remain are the ones worth reading. Any SARIF tool works: see [Scanner checks](scanners.md).

## Pick a check

Each is one markdown file you can edit. `npx factlock init --template <name>` writes the built-in ones; the rest are in [`examples/checks`](../examples/checks) to copy.

| Check | Catches | Cost |
|---|---|---|
| `security` | Exploitable bugs in every source file | LLM |
| `claude-security-review` | The same, with Anthropic's review prompt and false-positive rules | LLM |
| `api` | Routes and resolvers missing auth, ownership checks, validation or limits | LLM |
| `docs` | Docs whose commands, paths, flags or examples no longer match the code | LLM |
| `semgrep`, `codeql` | Scanner alerts, each judged real or false positive once | Scanner + LLM per alert |
| `secrets` | Committed keys and tokens | Free (regex) |
| `todo` | TODOs without an issue number | Free (regex) |
| [`logs-no-personal-data`](../examples/checks/logs-no-personal-data.md) | Logging calls that record emails, tokens or whole request bodies | LLM |
| [`env-vars-documented`](../examples/checks/env-vars-documented.md) | Environment variables no doc mentions | LLM |
| [`errors-dont-leak`](../examples/checks/errors-dont-leak.md) | Error responses that send stack traces or SQL to clients | LLM |
| [`migrations-safe`](../examples/checks/migrations-safe.md) | Migrations that would break or lock a live database | LLM |
| [`routes-have-tests`](../examples/checks/routes-have-tests.md) | API operations no test calls | LLM |

The rule that matters most is the one only your team knows. Write it in plain English (see [Write a check](checks-and-waivers.md)), and if it's useful to others, [share it](https://github.com/emergentai/factlock/discussions).

## When not to use it

- **For a rule a linter can decide.** ESLint, Semgrep or your compiler will run it faster. (A `pattern` check is fine for a regex.)
- **As your PR reviewer.** It ships eight starter checks, not a reviewer. Use it next to one.
- **If you need exploit validation.** Unconfirmed means the evidence didn't hold up; confirmed means the cited lines exist and were read, not that the bug is exploitable.

