# factlock documentation

New here? Start with the [README](../README.md): it gets checks running in a minute.

## Guides

- **[Markdown checks](markdown-checks.md)**: a custom LLM audit in one markdown file: format, caching, writing rules that work, and ejecting to TypeScript.
- **[Scanner checks](scanners.md)**: run Semgrep, CodeQL or any SARIF tool and have the model triage each alert once: real, false positive or uncertain.
- **[Four things to run, and the starter checks](use-cases.md)**: a security sweep, an API audit, docs that match the code, triaged scanner alerts, and when not to use factlock.
- **[Write a check, and waive findings](checks-and-waivers.md)**: a first markdown check, baselines and waivers.
- **[factlock on GitHub](github-action.md)**: the workflow, what the action posts, and its security.
- **[factlock and Claude Security](comparison.md)**: how the two differ and fit together.
- **[Running in CI](ci.md)**: the GitHub Action (PR comment, annotations, SARIF), any other CI, and adopting factlock on an existing codebase.
- **[Backends](backends.md)**: Claude Code, the Claude API, or any OpenAI-compatible API, and how the budget works.
- **[Writing checks](writing-checks.md)**: targets and subjects, declaring dependencies, stages, findings, status, and testing a check.
- **[LLM steps in TypeScript checks](llm-extractors.md)**: a complete two-stage example, `askLLM`, how workers are sandboxed, and writing prompts that cache well.

## Reference

- **[Configuration](configuration.md)**: every config field, environment variable and file.
- **[CLI reference](cli.md)**: commands, options, exit codes and common recipes.
- **[Architecture](../ARCHITECTURE.md)**: how a run works, cache validity, failure handling and the storage schema.

## Background

- **[Benchmarks](../BENCHMARKS.md)**: replaying 40 commits each of jq, Express and Fastify, with method, stability and caveats.
- **[Security](../SECURITY.md)**: what LLM workers can read, and how to report a vulnerability.
- **[Examples](../examples/README.md)**: markdown checks, a per-operation API audit, a code-only check and an LLM check, all runnable.

Something missing or wrong? [Open an issue](https://github.com/emergentai/factlock/issues/new/choose) or send a pull request; docs fixes are always welcome.
