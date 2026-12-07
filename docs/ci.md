# Running factlock in CI

factlock is built to run on every pull request. With the store cached between builds, each build pays only for what changed.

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

      # Restore the newest store from any earlier build; save a new one under this commit.
      - uses: actions/cache@v4
        with:
          path: .factlock
          key: factlock-${{ github.sha }}
          restore-keys: factlock-

      - name: Install Claude Code (only needed for LLM checks)
        run: npm install -g @anthropic-ai/claude-code

      - name: Audit
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: npx factlock run --budget-usd 2 --fail-on confirmed | tee factlock-report.md

      - name: Comment the report
        if: always()
        env:
          GH_TOKEN: ${{ github.token }}
          PR: ${{ github.event.pull_request.number }}
        run: |
          gh pr comment "$PR" --body-file factlock-report.md --edit-last \
            || gh pr comment "$PR" --body-file factlock-report.md
```

What each piece does:

- **The cache step** is what makes this cheap. `restore-keys: factlock-` restores the most recent store from any earlier build, so a PR starts from main's Facts and pays only for its own changes.
- **`--budget-usd`** caps the whole run. If it's hit, the remaining subjects fall back to their last cached Facts (marked stale) and the run is recorded as `partial`. The build still gets a full report.
- **`--fail-on confirmed`** (the default) fails only on open findings with verified evidence. Use `open` to also fail on unconfirmed ones, or `none` to report without failing.
- **`| tee`** works because `run` prints the markdown report on stdout and progress on stderr.
- **The comment step** edits factlock's previous comment if there is one, so a PR gets one comment that stays current rather than one per push.

### Pull requests from forks

Forks don't get secrets, so LLM checks can't authenticate. Either run only code checks there with `--checks`, or pass `--budget-usd 0` so LLM subjects fall back to the cached Facts restored from main.

## Adopting on an existing codebase

Turning on a new check against a large codebase usually produces a wall of findings. Don't fix them all first:

1. **Run once on main** and read the findings.
2. **Fix what's cheap.**
3. **Waive what's intentional** in `factlock.waivers.json`, each with an owner and an expiry date (see [configuration](configuration.md#waivers)).
4. **Accept the rest** with `npx factlock baseline`.
5. **Commit both files.** From then on CI fails only on new findings.
6. **Shrink the baseline over time.** A baselined finding that gets fixed shows up as resolved; regenerate the baseline to lock in progress.

## Machine-readable output

`factlock run --json` and `factlock report --json` print the run, per-check summaries, every result and every finding (each with its `id` and `isNew`). Use them to feed dashboards, chat notifications or other tools.

`factlock run --dry-run --json` lists the extraction work a run would do without calling any LLM, which is handy for sizing a PR's cost before paying for it. (Subjects that a later stage would derive from LLM answers not yet cached can't be listed in advance.)

## Other CI systems

Nothing above is GitHub-specific apart from the cache and comment steps. On any CI:

1. Restore `.factlock/` from the most recent build (or a shared volume).
2. Run `npx factlock run`, with `ANTHROPIC_API_KEY` set if you have LLM checks.
3. Save `.factlock/` again, even when the step failed, so the next build reuses this one's Facts.

Exit codes are `0` (passed), `1` (findings at or above `--fail-on`) and `2` (usage or configuration error).
