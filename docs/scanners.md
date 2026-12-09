# Scanner checks: triage Semgrep, CodeQL or any SARIF tool

Static analyzers are fast and free, and they raise a lot of alerts that aren't real problems: input that is never untrusted, a value that is escaped two calls earlier, an `md5` used for a cache key. A scanner check runs the scanner, asks the model about **each alert once**, and keeps the answer until the alert's file, or anything the model read to judge it, changes.

```markdown
---
description: Semgrep alerts that are real problems
run: semgrep scan --config p/default --sarif --quiet --metrics=off
exclude: ["**/test/**"]
tools: read
---
Dismiss alerts in code that only runs in tests, fixtures or build scripts.
```

`npx factlock init --template semgrep` writes this file; `--template codeql` writes the CodeQL one below.

## What happens on a run

1. **The scanner runs** (`run:`), or factlock reads the SARIF files an earlier step wrote (`sarif:`). This happens every run; it costs no LLM calls. The command runs in the project root without factlock's LLM credentials in its environment.
2. **Each alert is triaged.** The model gets the alert (rule, message, matched code), the whole file, and your guidance from the check's body, and answers `real`, `false-positive` or `uncertain`, with a reason and the `path:line` evidence it read. With `tools: read` it may open callers, sanitizers and middleware first.
3. **Verdicts are cached.** A verdict depends on the alert and on every file the model read. An alert on an unchanged file is never asked about again; an alert whose code changed is.
4. **Findings:**
   - `real`: an open, confirmed finding, with the model's reason, severity and fix.
   - `uncertain`: an open, unconfirmed finding. It shows up, but doesn't fail the build under the default `--fail-on`.
   - `false-positive`: no finding. It is counted in the report ("Semgrep OSS: 12 alerts, 9 dismissed as false positives, 2 real, 1 uncertain.") and `factlock explain` doesn't need it.
   - Not triaged (no API key, or the budget ran out): an unconfirmed finding with the scanner's message, so nothing is hidden.

An alert's identity comes from the scanner's own line-independent fingerprint (CodeQL's `primaryLocationLineHash`, Semgrep's `matchBasedId`), or the matched code when there is none, never the line number. An alert keeps its id, its history and its verdict when code above it moves.

## Front matter

Everything in [Markdown checks](markdown-checks.md#the-format) applies, plus:

| Key | Meaning |
|---|---|
| `run` | A shell command that prints SARIF 2.1.0 on stdout. A non-zero exit is fine as long as it printed SARIF (many scanners exit 1 when they find something). |
| `sarif` | SARIF files to read, relative to the root; `*` is allowed in the file name. With `run`, they are read after the command runs (for tools that write a file). |
| `files` | Optional here: which files' alerts the check keeps. Default: every file in the repository. |
| `max-usd` | Spend cap for one alert's triage. |

The body is optional guidance for the triage: what is safe in this project, which inputs are trusted.

## In GitHub Actions

### Semgrep

```yaml
    steps:
      - uses: actions/checkout@v4
      - run: pipx install semgrep
      - uses: emergentai/factlock@v0
        with:
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

### CodeQL

Let CodeQL write its SARIF where the check reads it, and let factlock upload the triaged result:

```yaml
    steps:
      - uses: actions/checkout@v4
      - uses: github/codeql-action/init@v3
        with: { languages: javascript-typescript }
      - uses: github/codeql-action/analyze@v3
        with:
          output: codeql-results
          upload: never        # factlock uploads the triaged alerts instead
      - uses: emergentai/factlock@v0
        with:
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

With `upload: never`, the Security tab shows factlock's alerts: the real and uncertain ones, with the model's reasoning, and none of the dismissed ones. Keep CodeQL's own upload instead if you want both.

### Any other SARIF tool

Gitleaks (`gitleaks detect --report-format sarif --report-path gitleaks.sarif`), Bandit (`bandit -r . -f sarif`), ESLint with a SARIF formatter, Trivy: anything that writes SARIF 2.1.0 works with `run:` or `sarif:`.

## Cost

One call per alert the first time, then one per alert whose code changed. Alerts with `tools: none` are cheapest. Several rules often fire on the same line; each is its own alert and its own call.
