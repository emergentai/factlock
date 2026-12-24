# Changelog

All notable changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/) (before 1.0, minor versions may break the API).

## [Unreleased]

## [0.4.0] - 2026-12-24

### Added

- **A polished terminal.** A short header, colour and ✓ ✗ ○ glyphs, a spinner with a progress bar per stage, a summary box (findings, targets, LLM calls, time, cost) and "What next" hints. `run` and `report` print a terminal report (severity, file:line, one-line reason) instead of markdown when stdout is a terminal and no `--format`, `--json` or `-o` is given.
- **Engine check.** `init` and `run` say whether Claude Code is installed and signed in (or which API key they found), and what to do if not. On a terminal, `init` offers to run the dry run next.
- Pipes, CI, `NO_COLOR`, `TERM=dumb`, `--json`, `--quiet`, and every file or SARIF output are unchanged; `FORCE_COLOR=1` forces the styled output.

## [0.3.1] - 2026-12-09

### Added

- **Five checks to copy** in [`examples/checks`](examples/checks): personal data in logs, undocumented environment variables, error responses that leak internals, migrations unsafe on a live database, and API routes without tests. The README's new "Pick a check" table lists them with the built-in templates.
- README: a sample report you can open without a key, an honest comparison with Anthropic's Claude Security plugin, and a "Choosing a backend" section in [docs/ci.md](docs/ci.md) with an example for each backend.
- **A precision benchmark** ([BENCHMARKS.md](BENCHMARKS.md#precision-on-the-owasp-benchmark)): on 435 labelled OWASP Benchmark tests, 87% of the default `security` check's flags were really vulnerable, at about $0.04 per real finding.

### Security

- Every action the composite action uses (`setup-node`, `cache`, `upload-artifact`, `codeql-action/upload-sarif`) is pinned to a commit SHA, as are this repository's own workflows. The README shows how to pin factlock itself.

## [0.3.0] - 2026-12-09

### Fixed

- **Pull requests compare with the base branch as it is now.** The action used to restore a pull request's own store on every later push, so "new" kept meaning "new since main looked like this when the pull request was opened": a bug merged into main by another pull request showed up as new here. Every pull request run now starts from the base branch's newest store and adds the answers its own earlier runs paid for.
- **A merge no longer pays twice.** The branch a pull request merges into can't read the pull request's cache, so the push that merged it asked again about every file the pull request had already paid for. Pull request runs now also upload their answers as an artifact (`factlock-store-pr<number>`, kept 14 days), and the push that merges a pull request from this repository imports them. Needs `actions: read` in the workflow's permissions; `factlock init --github` now adds it. Pull requests from forks are never imported.

### Added

- **An HTML report of every open issue**: `factlock report --format html` writes one self-contained page, worst first and grouped by check, with how to fix each, in plain words. The action attaches it to every run as the artifact `factlock-report` and links it from the job summary and the pull request comment (input `html`, default on). It needs no GitHub Code Security, so private repositories on any plan get a view of everything open.
- **Scanner checks: Semgrep, CodeQL or any SARIF tool, triaged.** A markdown check with `run:` (a command that prints SARIF) or `sarif:` (files an earlier step wrote) runs the scanner every run for free, then asks the model about each alert once: `real` (a confirmed finding), `uncertain` (unconfirmed) or `false-positive` (dismissed, and counted in the report). A verdict is cached against the alert and every file the model read. Alert ids come from the scanner's line-independent fingerprints. `--template semgrep` and `--template codeql` start one. See [docs/scanners.md](docs/scanners.md).
- **`--template claude-security-review`**: the review prompt and false-positive rules of Anthropic's [claude-code-security-review](https://github.com/anthropics/claude-code-security-review) (MIT), adapted to review every whole source file instead of a pull request's diff. See THIRD_PARTY_NOTICES.md.
- `factlock import <dir>` copies the cached answers of another store into this one. An imported answer is reused only when every input it recorded still matches.

## [0.2.2] - 2026-12-08

### Fixed

- The action's description fits GitHub Marketplace's 125-character limit.

## [0.2.1] - 2026-12-08

### Fixed

- The action skipped the PR comment, SARIF upload and job summary when factlock found something: the step's shell runs with `-e`, so factlock's exit code ended the step before it was recorded.
- `--fail-on new` failed a store's first run on every finding (all were "first seen"). With nothing to compare against, the first run now passes and becomes the reference.
- The release workflow runs on version tags only, not on the moving `v0` tag.

## [0.2.0] - 2026-12-08

factlock is now positioned as the incremental engine for continuous, custom LLM audits: audit the whole repo on every commit for the price of a diff.

### Added

- **Markdown checks.** A check is one `factlock/<id>.md` file: front matter (`files`, `exclude`, `severity`, `tools`, `max-usd`) and a rule in plain English. One cached LLM call per file, keyed on the file, every other file the model read, and the rule. No config file needed. `pattern:` makes a free regex check, with `redact: true` for secrets. See [docs/markdown-checks.md](docs/markdown-checks.md).
- `factlock init` writes starter checks: `--template security,docs,api,secrets,todo` (default `security,docs,secrets`); `--github` writes a workflow; `--typescript` writes the old TypeScript starter.
- `factlock eject <id>` writes a markdown check out as an editable TypeScript check. `factlock checks` lists checks with their target counts.
- **SARIF 2.1.0**: `report --format sarif` and `run --sarif <file>`. Stable fingerprints per finding id; waived and baselined findings are suppressed; resolved ones are left out so code scanning closes them.
- **Pull request summary**: `--format summary`: new, fixed, still open, waived and baselined, the run's cost, and the LLM spend reuse avoided. `--base-ref <branch>` compares with the latest run recorded on that branch; every run records its branch (`--ref`, from CI or git).
- **GitHub annotations**: `--format annotations` prints a workflow command per new finding.
- `--fail-on new`: fail only on confirmed findings the change introduced.
- **The GitHub Action** (`uses: emergentai/factlock@v0`): store caching across runs and from the base branch, a sticky PR comment, diff annotations, SARIF upload, job summary, outputs, and a free-checks-only mode when there is no credential (fork pull requests).
- **Backends**: `--backend anthropic` (the Claude API through `@anthropic-ai/sdk`, an optional peer dependency) and `--backend openai` (any OpenAI-compatible API: OpenAI, Gemini, OpenRouter, Ollama, LiteLLM, vLLM, Azure), beside the default `claude-code`. The API backends run factlock's own read-only tools, sandboxed to the root, so read-set evidence tracking works the same everywhere. `--model`, config `backend`, `FACTLOCK_BACKEND`, `FACTLOCK_PRICE`, `FACTLOCK_EFFORT`.
- **Spend avoided**: each run records LLM calls made and reused and the cost of the reused answers; `run`, `runs` and the summary show it.
- `askLLM`, `runWorker`, and exports for markdown checks, outputs, globs and file listing.
- A Claude Code plugin and marketplace (`/plugin install factlock --marketplace emergentai/factlock`): `/factlock:audit`, `/factlock:new-check`, and a skill for writing and triaging checks.
- Examples: `markdown-checks` (doc drift and a pattern check, no code) and `api-audit` (every API operation as its own target).
- Benchmarks: measured replays of Express (82% fewer calls, 66% lower cost) and Fastify (95%, 90%), and a stability measure: across 117 replayed commits, 0 of 347 finding changes were on a file the commit did not change. The replay runs on any project in `bench/replay/projects.mjs`, and `plan.mjs` predicts a replay's calls from git history for free.

### Changed

- `askClaude` is now `askLLM` and runs on the run's backend; `askClaude` and `runClaude` remain as aliases. `RunClaudeArgs` is `WorkerArgs`.
- `Ctx` has `backend`. LLM cache keys include the backend when it is not `claude-code`, so existing caches stay valid.
- `targets` and `checks` are optional in a config when markdown checks are present.
- README and docs rewritten around the three lead use cases, the GitHub surface and the benchmarks.
- New logo; the "How it works" diagram is an SVG image (light and dark).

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

[Unreleased]: https://github.com/emergentai/factlock/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/emergentai/factlock/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/emergentai/factlock/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/emergentai/factlock/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/emergentai/factlock/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/emergentai/factlock/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/emergentai/factlock/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/emergentai/factlock/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/emergentai/factlock/releases/tag/v0.1.1
