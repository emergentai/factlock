# factlock documentation

New here? Start with the [README](../README.md): it gets a check running in two minutes.

## Guides

- **[Writing checks](writing-checks.md)**: targets and subjects, declaring dependencies, stages, findings, status, and testing a check.
- **[LLM extractors](llm-extractors.md)**: `askClaude`, how the worker is sandboxed, writing prompts that cache well, and using another provider.
- **[Running in CI](ci.md)**: a complete GitHub Actions workflow, PR comments, and adopting factlock on an existing codebase.

## Reference

- **[Configuration](configuration.md)**: every config field, environment variable and file.
- **[CLI](../README.md#cli)**: commands, options and exit codes. `npx factlock --help` prints the same.
- **[Architecture](../ARCHITECTURE.md)**: how a run works, cache validity, failure handling and the storage schema.

## Background

- **[Benchmarks](../BENCHMARKS.md)**: replaying 40 commits of jq, with method and caveats.
- **[Security](../SECURITY.md)**: what LLM workers can read, and how to report a vulnerability.
- **[Examples](../examples/README.md)**: a code-only check and an LLM check, both runnable.

Something missing or wrong? [Open an issue](https://github.com/emergentai/factlock/issues/new/choose) or send a pull request; docs fixes are always welcome.
