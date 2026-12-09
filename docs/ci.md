# Running factlock in CI

factlock is built to run on every push and every pull request. The store is cached between builds, so each build pays only for what changed: a commit that touches one file re-asks each check that covers it, plus any earlier answer that read the file (a doc that describes it, say).

## The GitHub Action

```yaml
# .github/workflows/factlock.yml
name: factlock

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  pull-requests: write    # the sticky PR comment
  security-events: write  # SARIF upload to code scanning
  actions: read           # a merge reuses its pull request's answers

concurrency:
  group: factlock-${{ github.ref }}
  cancel-in-progress: true

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: emergentai/factlock@v0
        with:
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}  # or anthropic-api-key
          budget-usd: 2
```

`npx factlock init --github` writes this file.

On every run the action:

1. **Restores the store.** A pull request always starts from the newest store of its base branch, plus the answers its own earlier runs paid for. So it pays only for what it changed, and "new" means new compared with the base branch as it is now, not as it was when the pull request was opened.
2. **Reuses what a merged pull request paid for.** On a push that merges a pull request from this repository, the action imports the answers that pull request's last run stored (it uploads them as a 14-day artifact named `factlock-store-pr<number>`). The files the merge brings in were already asked about, so they aren't asked again. This needs `actions: read`; without it the step is skipped. Pull requests from forks are never imported.
3. **Runs factlock** with the branch recorded on the run (`--ref`), so a pull request can be compared with the latest run on its base branch.
4. **Posts one sticky comment** on the pull request: new findings (relative to the base branch), fixed findings, what is waived or baselined, what the run cost, and how much LLM spend reuse avoided. Later pushes edit the same comment.
5. **Annotates the diff** with each new finding, at the line it cites.
6. **Uploads SARIF** to GitHub code scanning, so findings appear in the Security tab with GitHub's own triage, dismissal and history. Waived and baselined findings are uploaded as suppressed. (Private repositories need GitHub Code Security for this step; without it the step is skipped with a warning and everything else still works.)
7. **Attaches the full report**: a readable HTML page of every open issue in the repository, not only this change's, as the artifact `factlock-report`, linked from the job summary and the PR comment. It works on private repositories without GitHub Code Security.
8. **Writes the job summary** and **saves the store**, even when the job fails.
9. **Fails the job** on `fail-on`: by default, only confirmed findings this change introduced.

### Inputs

| Input | Default | |
|---|---|---|
| `claude-code-oauth-token` | | For the `claude-code` backend: a token from `claude setup-token`. |
| `anthropic-api-key` | | For the `claude-code` or `anthropic` backend. |
| `openai-api-key`, `openai-base-url` | | For the `openai` backend (any OpenAI-compatible API). |
| `backend` | `claude-code` | `claude-code`, `anthropic` or `openai`. See [Backends](backends.md). |
| `model` | factlock's | Model for LLM checks. |
| `budget-usd` | `2` | Hard cap on one run's LLM spend. |
| `concurrency` | `4` | Parallel LLM calls. |
| `checks` | all | Comma-separated check ids. |
| `fail-on` | `new` | `new`, `confirmed`, `open` or `none`. |
| `working-directory` | `.` | Where the `factlock/` directory or config lives. |
| `comment`, `annotations`, `sarif`, `html`, `cache` | `true` | Turn a surface off. `html` attaches a readable page of every open issue to the run (artifact `factlock-report`) and links it from the job summary and the PR comment. |
| `factlock-version` | the action's own | Run a published npm version instead. |

Outputs: `new`, `open`, `cost-usd`, `avoided-usd`, `sarif-file`, `summary-file`.

### Credentials and forks

Pull requests from forks get no secrets. When the backend has no credential, the action warns, runs the free code checks (such as `pattern` checks), and keeps the last answers of LLM checks instead of failing every call.

To get a Claude Code token for a repository secret, run `claude setup-token` and save the result as `CLAUDE_CODE_OAUTH_TOKEN`. An API key works the same way as `ANTHROPIC_API_KEY`.

### Choosing a backend

Every backend works with the same checks, cache and budget, so pick on cost and on what your organization allows. Switching backend or model asks everything once again, because both are part of each answer's cache key.

```yaml
      # A Claude subscription, through Claude Code (the default)
      - uses: emergentai/factlock@v0
        with:
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}

      # The Claude API, billed per token
      - uses: emergentai/factlock@v0
        with:
          backend: anthropic
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}

      # Any OpenAI-compatible API; here Gemini
      - uses: emergentai/factlock@v0
        with:
          backend: openai
          openai-api-key: ${{ secrets.GEMINI_API_KEY }}
          openai-base-url: https://generativelanguage.googleapis.com/v1beta/openai
          model: <model>
        env:
          FACTLOCK_PRICE: <in>,<out>   # USD per million input and output tokens, so the budget is accurate
```

Don't depend on a single one. If your Claude Code token stops working in CI, set `backend: anthropic` with an API key: the first run on the new backend asks everything once, and after that each commit again pays only for what changed. See [Backends](backends.md) for how each one counts cost.

### The first run

The first run on the default branch checks everything, inside `budget-usd`. If the budget runs out first, the remaining files are reported as unknown, and the next run continues where this one stopped: answers already paid for are kept. Raise `budget-usd` for the first run if you want it done in one go; `npx factlock run --dry-run` locally tells you how many calls it needs.

## Any other CI

The audit, every report format and the fail policy are CLI flags. Caching the store and posting the comment are up to your CI (post `summary.md` as a comment, and cache `.factlock/`):

```sh
npx factlock run \
  --ref "$BRANCH" --base-ref main \
  --fail-on new --budget-usd 2 \
  --format summary -o summary.md \
  --sarif factlock.sarif
npx factlock report --format annotations --base-ref main   # GitHub workflow commands
```

Cache the `.factlock/` directory between builds under a key that changes every build, restoring the newest one (in GitLab, `cache: key: factlock-$CI_COMMIT_REF_SLUG` with a fallback to the default branch).

- `run` prints the report on stdout and progress on stderr.
- `--budget-usd` caps the whole run. If it is hit, the remaining subjects fall back to their last cached answers (marked stale) and the run is recorded as `partial`; the build still gets a report.
- `--fail-on new` fails only on confirmed findings not present in the latest run on `--base-ref` (or, without it, first seen in this run). The store's first run has nothing to compare with, so it never fails under `new`: it becomes the reference. `confirmed` fails on any confirmed open finding, `open` on unconfirmed ones too, `none` never.

## Adopting on an existing codebase

1. Run once on the main branch and read the findings.
2. Fix what is cheap. Waive what is intentional in `factlock.waivers.json`, with an owner and an expiry. Accept the rest with `npx factlock baseline`.
3. Commit both files. From then on CI fails only on findings that are new.
4. Shrink the baseline over time. A baselined finding that gets fixed shows up as resolved.

With the action's default `fail-on: new`, step 2 is optional: pull requests fail only on what they introduce, whatever the base branch already has.

## Machine-readable output

`factlock report --format json` prints the run, per-check summaries, every result and every finding (with `id` and `isNew`). `--format sarif` prints SARIF 2.1.0. Use them to feed dashboards or other tools.
