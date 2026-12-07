# Contributing to factlock

Thanks for helping. Bug reports, docs fixes, examples and features are all welcome, and small fixes don't need an issue first.

## Ways to help

- **Report a bug.** A minimal config that reproduces it is the fastest way to a fix. Use the [bug report template](https://github.com/emergentai/factlock/issues/new?template=bug_report.md).
- **Improve the docs.** If something confused you, it will confuse the next person. A pull request that fixes one unclear sentence is worth sending.
- **Add an example.** A different kind of check (an API audit, a check over metrics, another LLM provider) helps everyone. See [examples/README.md](examples/README.md).
- **Propose a feature.** Open an issue describing the problem first, so we can agree on the shape before you spend time on code.

Security issues go through private reporting instead: see [SECURITY.md](SECURITY.md).

## Development setup

Requires Node.js 22.18 or later.

```bash
git clone https://github.com/emergentai/factlock.git
cd factlock
npm install
npm run check     # build + typecheck + tests
```

The test suite never calls an LLM and needs no API key: it uses a fake `claude` binary (via `FACTLOCK_CLAUDE_BIN`).

The source is plain TypeScript that Node runs directly (`erasableSyntaxOnly`: no enums, namespaces or parameter properties), so you can run the CLI from `src/` while iterating:

```bash
npm run build     # once: the examples import 'factlock', which resolves to dist/
node src/cli.ts run --config examples/todo-issues/factlock.config.ts
```

| Script | What it does |
|---|---|
| `npm run build` | Compile `src/` to `dist/`. |
| `npm run typecheck` | Type-check `src/` and `test/`. |
| `npm test` | Build, then run the tests. |
| `npm run check` | Everything CI runs. Run it before you push. |

### Where things are

Start with [ARCHITECTURE.md](ARCHITECTURE.md): it has a table of every source file and a "where to change things" guide. Tests live in `test/`: runner behaviour is tested end to end in `test/runner.test.ts` with a fake two-stage check, and CLI behaviour in `test/cli.test.ts`.

## Pull requests

- **Add a test.** A bug fix should come with a test that fails without it.
- **Keep the invariants.** They are what make results trustworthy, and a change that breaks one will not be merged:
  1. `evaluate` and `status` are pure. All slow work is an extractor.
  2. A Fact is reused only when every recorded input still matches.
  3. A result that isn't proven is unconfirmed, never a confirmed failure.
  4. Finding identities contain no line numbers.
  5. A failed extraction never fails the run.
- **No new runtime dependencies** without discussion first. factlock has none today, and that is a feature.
- **Update the docs** (README, `docs/`, `ARCHITECTURE.md`) for anything user-visible, and add a line under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md).
- **Keep pull requests focused.** One change per PR is easier to review and quicker to merge.

CI runs `npm run check` on Ubuntu and macOS with Node 22.18 and 24.

### Changing the store

The SQLite schema is versioned with `PRAGMA user_version`. If you change `SCHEMA` in `src/store.ts`, bump `SCHEMA_VERSION` and add a migration so existing stores keep working. A store written by a newer factlock is refused rather than misread, so never skip this step.

## Releasing (maintainers)

1. Move `[Unreleased]` to a new version in `CHANGELOG.md`, and bump `version` in `package.json`.
2. Run `npm run check`.
3. Tag `vX.Y.Z` and push the tag. The release workflow publishes to npm with provenance.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE) and that you will follow the [Code of Conduct](CODE_OF_CONDUCT.md).
