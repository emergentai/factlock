---
description: Turn a rule you describe into a factlock markdown check
argument-hint: "<the rule, in plain English>"
allowed-tools: Bash(npx factlock:*), Read, Write, Glob, Grep
---
Write a factlock markdown check for this rule: $ARGUMENTS

Follow the factlock skill's guidance on writing checks. Then:

1. Look at the repository layout (Glob) to choose `files` globs that cover exactly the files the rule is about, and `exclude` globs for tests, vendored and generated code.
2. Write `factlock/<id>.md`. If the rule can be decided by a regular expression alone, write a `pattern:` check (free, no LLM). If a scanner the project already runs (Semgrep, CodeQL) finds the candidates, write a `run:` or `sarif:` scanner check so the model only triages its alerts.
3. Run `npx -y factlock@latest checks` and confirm the target count looks right, then `npx -y factlock@latest run --dry-run --checks <id>` to show how many LLM calls the first run needs.
4. Ask before running it for real.
