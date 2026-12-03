# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting ("Report a vulnerability" under the repository's Security tab). You should get a reply within a week.

## What to know when you run factlock

- **Your config is code.** `factlock.config.ts` and every check it imports run with your user's permissions. Review checks from others as you would any dependency.
- **LLM workers are read-only, not sandboxed.** `askClaude` gives the worker only `Read`, `Grep` and `Glob`, no shell, no network tools, no MCP servers and no project settings, with the project root as its working directory. It can still read any file your user can read if it is told a path, and what it reads is sent to the model provider. Do not run LLM checks on repositories containing secrets you do not want sent to your provider.
- **The store contains extracted data.** `.factlock/` holds Fact payloads and the latest run's prompts and transcripts. Keep it out of version control (`factlock init` adds it to `.gitignore`) and treat CI caches of it like build artifacts.
