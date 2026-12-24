# Write a check, and waive findings

A check is a markdown file in `factlock/`:

```markdown
---
description: Every API endpoint checks the caller may act on the resource
files: ["src/routes/**/*.ts"]
exclude: ["**/*.test.ts"]
severity: high
tools: read        # may open middleware and helpers; each file it opens becomes a dependency
max-usd: 0.5
---
For every route in this file, check that it verifies the caller owns the resource, not only
that they are signed in. Report a route only when you can cite the line that lets a
non-owner through.
```

- **The rule is the prompt.** Edit it and every file it covers is asked again.
- **`pattern:` makes a free check.** A regex instead of a rule (secrets, banned APIs) runs with no LLM.
- **Finding ids have no line numbers** (`check|file|symbol|problem`), so history survives edits, and the model is shown its previous answer so it keeps the same names.
- **`npx factlock eject <id>`** writes the same check as TypeScript, for when it needs a code stage: enumerating operations, reading a schema, querying a service. TypeScript checks are extractors (cached slow steps) plus a pure `evaluate`; see [Writing checks](writing-checks.md).

The full format is in [Markdown checks](markdown-checks.md).

## Waivers and baselines

Accept today's findings as debt with `npx factlock baseline`, and CI fails only on new ones. Exempt the rest in `factlock.waivers.json`, each with an owner, a reason and an expiry date; expired waivers stop applying and are reported.

```json
[{ "check": "security", "targets": ["src/legacy/*"], "owner": "@platform", "reason": "Rewrite in #482", "expires": "2027-03-31" }]
```

