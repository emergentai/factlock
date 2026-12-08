---
description: Docs match the code they describe
files: ["/README.md", "/ARCHITECTURE.md", "/SECURITY.md", "docs/*.md", "examples/README.md"]
severity: medium
tools: read
max-usd: 0.75
---
This page documents factlock. Check that every concrete claim it makes about the code is still
true: CLI commands, options and their defaults, exit codes, config fields and their defaults,
environment variables, exported functions and their options, file paths, markdown check
front-matter keys, and GitHub Action inputs (in action.yml).

Open the source files you need to verify each claim (src/cli.ts, src/config.ts, src/markdown.ts,
action.yml and so on). Report a claim only when the code contradicts it or the thing it names
no longer exists, and cite both the line in this page and the code that contradicts it. Do not
report benchmark numbers, prose style, or things the page does not mention.
