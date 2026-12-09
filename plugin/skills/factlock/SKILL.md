---
name: factlock
description: Use when the user wants a custom code audit to run on every commit (security sweep, API endpoint audit, doc drift, an architecture or convention rule), asks to write or fix a factlock check, or asks about factlock findings, waivers, baselines, SARIF or its GitHub Action.
---

# factlock

factlock runs custom LLM checks over a whole repository on every commit and pays only for what changed. Each answer is cached against the exact files the model read, so an unchanged file is never asked again and its findings never flap. A finding that cites code the model never read is marked **unconfirmed**.

## Checks are markdown files

Put one check per file in `factlock/` at the repository root. No config file is needed.

```markdown
---
description: Every API endpoint checks the caller may act on the resource
files: ["src/routes/**/*.ts"]
exclude: ["**/*.test.ts"]
severity: high        # default severity of findings
tools: read           # read: may open other files (they become dependencies); none: sees only the file
max-usd: 0.5          # spend cap per file
---
For every route in this file, check that it verifies the caller owns the resource, not only that they are signed in. ...
```

Writing a good rule:

- **One rule per check.** The model reports only violations of this rule, per file.
- **Say what counts and what does not.** List the concrete violations; exclude style, speculation and hardening wishes. False positives are the main cost of an LLM check.
- **Ask for proof.** Findings must cite lines; the rule should say which lines prove a violation.
- **Choose `tools` deliberately.** `none` is cheapest and fully predictable. `read` lets the model open callers, middleware or the code a doc describes; every file it opens becomes a dependency, so the answer is re-asked when any of them changes.
- **Use `pattern:` when a regex decides it** (secrets, banned APIs, TODO format). Pattern checks are free and run without an LLM. Add `redact: true` for secrets.
- **Use `run:` or `sarif:` when a scanner already finds the candidates** (Semgrep, CodeQL, Gitleaks, any SARIF tool). The model then triages each alert once (real, false positive, uncertain) instead of reviewing every file. See docs/scanners.md.
- Editing a check's text re-asks every file it covers. Changing `files` does not.

Starters: `npx factlock init --template security,claude-security-review,semgrep,codeql,docs,api,secrets,todo`. `factlock report --format html` writes a readable page of every open issue. To outgrow markdown, `npx factlock eject <id>` writes the same check as TypeScript.

## Commands

| Command | What it does |
|---|---|
| `npx factlock run` | Ask only what changed, evaluate, record a run. `--dry-run` lists the LLM calls without making them. |
| `npx factlock checks` | Each check, its target count, and whether it uses an LLM. |
| `npx factlock report --format summary\|sarif\|annotations\|json` | Render the latest run. `--base-ref main` compares with the latest run on main. |
| `npx factlock explain '<finding id>'` | The evidence chain: which answer, which files it read, the cited lines. |
| `npx factlock baseline` | Accept today's open findings as debt so CI fails only on new ones. |

Budget: `--budget-usd` is a hard cap for the run, shared by parallel workers. Backends: `--backend claude-code` (default, uses the `claude` login), `anthropic` (API key), `openai` (any OpenAI-compatible API).

## Triage

- A finding id is `check|target|locus|rule[|n]`. It never contains a line number, so history survives edits.
- `new` means first seen in this run (or, with `--base-ref`, not present on the base branch).
- **Unconfirmed** findings cite a file or line the model never saw: verify before acting.
- To accept a false positive, add a waiver to `factlock.waivers.json`: `{ "check", "targets": ["path or glob"], "rule"?, "locus"?, "owner", "reason", "expires": "YYYY-MM-DD" }`. Waivers expire on purpose.

## CI

```yaml
- uses: actions/checkout@v4
- uses: emergentai/factlock@v0
  with:
    claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}  # or anthropic-api-key
    budget-usd: 2
```

The action caches the store between runs, posts one sticky PR comment (new, fixed, waived, spend avoided), annotates the diff, and uploads SARIF to code scanning. Give the job `pull-requests: write`, `security-events: write` and `actions: read`.
