# Contributing to factlock

Thanks for helping. Bug reports, docs fixes, examples and features are all welcome.

## Getting started

```bash
git clone https://github.com/emergentai/factlock.git
cd factlock
npm install
npm run check     # typecheck + build + tests
```

Requirements: Node.js 22.18 or later. The test suite does not call any LLM; it uses a fake `claude` binary.

The source is plain TypeScript that Node can run directly (`erasableSyntaxOnly`: no enums, namespaces or parameter properties), so `node src/cli.ts run` works without a build while you develop.

## Before you open a pull request

- **Open an issue first for anything bigger than a bug fix**, so we can agree on the shape before you spend time on it.
- **Add a test.** Runner behaviour is tested end to end in `test/runner.test.ts` with a fake two-stage check; CLI behaviour in `test/cli.test.ts`. A bug fix should come with a test that fails without it.
- **Keep the invariants** (they are what make results trustworthy):
  1. `evaluate` and `status` are pure. All slow work is an extractor.
  2. A Fact is reused only when every recorded input still matches.
  3. A result that is not proven is unconfirmed, never a confirmed failure.
  4. Finding identities contain no line numbers.
  5. A failed extraction never fails the run.
- **Update the docs** (README, `docs/`, `ARCHITECTURE.md`) and add a line under `[Unreleased]` in `CHANGELOG.md` for user-visible changes.
- **No new runtime dependencies** without discussion. factlock has none today, and that is a feature.

## Changing the store

The SQLite schema is versioned with `PRAGMA user_version`. If you change `SCHEMA` in `src/store.ts`, bump `SCHEMA_VERSION` and add a migration so existing stores keep working.

## Releasing (maintainers)

1. Move `[Unreleased]` to a new version in `CHANGELOG.md` and bump `version` in `package.json`.
2. `npm run check`, then tag `vX.Y.Z` and push the tag; the release workflow publishes to npm with provenance.

By contributing you agree that your contributions are licensed under the MIT License and that you will follow the [Code of Conduct](CODE_OF_CONDUCT.md).
