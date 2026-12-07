# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) (before 1.0, minor versions may break the API).

## [Unreleased]

### Added

- Benchmarks: the replay now runs on any project listed in `bench/replay/projects.mjs`, with Express and Fastify added. `plan.mjs` predicts a replay's LLM calls and lines sent from git history at no cost; it matches jq's measured 719 → 49 calls exactly. Predicted savings: 81% of calls for Express, 95% for Fastify. jq's results moved to `bench/replay/results/jq/`.

### Changed

- New logo, shown at the top of the README. Assets (mark, lockup, dark variants, app icon) are in `docs/assets/`.
- README: the plain-text diagram in "How it works" is now an SVG image (light and dark), which renders everywhere, including GitHub mobile and npm, undefined jargon is gone, and "When to use it" lists five concrete use cases. The CLI reference moved to [docs/cli.md](docs/cli.md), and the Claude section to [docs/llm-extractors.md](docs/llm-extractors.md).
- Documentation rewrite: a new README with real CLI output, a [configuration reference](docs/configuration.md), a docs index, and corrected guides (changing the model does not need a `version` bump; it is already part of the cache key).

## [0.1.2] - 2026-12-03

### Changed

- Benchmarks now cover only the jq history replay, which measures what factlock itself adds. The CASTLE accuracy run measured the model more than factlock and was removed.

## [0.1.1] - 2026-12-03

### Added

- Benchmarks: [`BENCHMARKS.md`](https://github.com/emergentai/factlock/blob/main/BENCHMARKS.md) and `bench/`, with the CASTLE vulnerability benchmark and a 40-commit replay of jq's history. Highlights are in the README.

## [0.1.0] - 2026-12-02

First public release, extracted from an internal API audit tool.

### Added

- Runner: staged extraction, content-addressed Fact cache with `file`, `slice` and `pinned` dependencies, stale fallback on failure, dry runs and extract-only runs.
- Shared LLM budget with per-worker reservation, so parallel workers cannot overshoot it.
- `askClaude`: read-only Claude Code workers whose read files become dependencies and whose unbacked citations mark the answer `suspect`.
- Finding history (`since`, `resolved`, `supersedes`), waivers with owners and expiry, and a baseline file.
- CLI: `init`, `run`, `report`, `explain`, `runs`, `baseline`, `gc`; markdown and JSON output; `--fail-on` exit codes.
- Examples: `todo-issues` (code only) and `doc-comments` (LLM).

[Unreleased]: https://github.com/emergentai/factlock/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/emergentai/factlock/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/emergentai/factlock/releases/tag/v0.1.1
