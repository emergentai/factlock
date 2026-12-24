# factlock on GitHub

```yaml
# .github/workflows/factlock.yml
on:
  push: { branches: [main] }
  pull_request:
permissions: { contents: read, pull-requests: write, security-events: write, actions: read }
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

The action keeps the result store in the Actions cache. Every pull request starts from its base branch's newest answers plus its own, so four open pull requests each pay only for what they changed, and when one merges, the push to main reuses what it already paid for. Then it:

- posts **one sticky comment**: findings this pull request introduced, findings it fixed, what is waived or baselined, the run's cost and the spend reuse avoided;
- **annotates the diff** at the line each new finding cites;
- uploads **SARIF** to code scanning, with a stable fingerprint per finding and waived or baselined findings suppressed, so the Security tab's triage and history work as they do for CodeQL;
- attaches **the full report**: one readable page with every open issue in the repository, worst first, with how to fix each (also `npx factlock report --format html`);
- fails the job only on **confirmed findings the change introduced** (`fail-on: new`).

Forks get no secrets: the action then runs the free checks and keeps LLM checks' last answers. Every step is also a CLI flag, for any other CI. See [Running in CI](ci.md).

**Security of this action.** It runs on `pull_request`, never `pull_request_target`, so fork code never sees your secrets. It asks only for the permissions listed above, and every action it uses inside is pinned to a commit SHA. The model's workers are read-only. To pin factlock itself, use a commit instead of `v0` and let Dependabot bump it, and set `claude-code-version` to pin the Claude Code CLI too:

```yaml
      - uses: emergentai/factlock@c968fc52049bcf73eaabec9945472b5de7a8f9c7 # v0.3.1
```

