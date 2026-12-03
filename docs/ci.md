# Running factlock in CI

factlock is built to run on every pull request: with the store cached between builds, each build only pays for what changed.

## GitHub Actions

```yaml
name: audit
on: [pull_request]

jobs:
  factlock:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci

      # Restore the newest store from any earlier build, save a new one under this commit.
      - uses: actions/cache@v4
        with:
          path: .factlock
          key: factlock-${{ github.sha }}
          restore-keys: factlock-

      - name: Install Claude Code (only for LLM checks)
        run: npm install -g @anthropic-ai/claude-code

      - name: Audit
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: npx factlock run --budget-usd 2 --fail-on confirmed | tee factlock-report.md

      - name: Comment the report
        if: always()
        run: gh pr comment ${{ github.event.pull_request.number }} --body-file factlock-report.md --edit-last || gh pr comment ${{ github.event.pull_request.number }} --body-file factlock-report.md
        env:
          GH_TOKEN: ${{ github.token }}
```

Notes:

- `run` prints the markdown report on stdout and progress on stderr, so `tee` captures a clean report.
- `--budget-usd` caps the whole run. If it is hit, the remaining subjects fall back to their last cached Facts (marked stale) and the run is recorded as `partial`; the build still gets a report.
- `--fail-on confirmed` (the default) fails only on findings with verified evidence. Use `open` to also fail on unconfirmed ones, or `none` to report without failing.
- Pull requests from forks do not get secrets. Run only code checks there (`--checks`), or skip LLM work with a budget of 0.

## Adopting on an existing codebase

1. Run once on the main branch and look at the findings.
2. Fix what is cheap, waive what is intentional (`factlock.waivers.json`, with an owner and an expiry), and accept the rest with `factlock baseline`.
3. Commit both files. From then on CI fails only on findings that are new.
4. Shrink the baseline over time. A baselined finding that gets fixed shows up as resolved.

## Machine-readable output

`factlock run --json` and `factlock report --json` print the run, per-check summaries, every result and every finding (with `id` and `isNew`). Use them to feed dashboards or other tools.
