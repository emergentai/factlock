<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/factlock-logo-dark.svg">
    <img src="docs/assets/factlock-logo.svg" alt="factlock" width="302" height="64">
  </picture>
</p>

<p align="center"><b>Audit your whole repo on every commit for the price of a diff.</b><br>
Plain-English checks that ask the model again only where the code changed.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/factlock"><img src="https://img.shields.io/npm/v/factlock.svg" alt="npm"></a>
  <a href="https://github.com/emergentai/factlock/actions/workflows/ci.yml"><img src="https://github.com/emergentai/factlock/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="package.json"><img src="https://img.shields.io/node/v/factlock.svg" alt="Node"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
</p>

<p align="center">
  <a href="https://factlock.shedcloud.app/demo/juice-shop.html">Sample report</a> ·
  <a href="docs/README.md">Docs</a> ·
  <a href="BENCHMARKS.md">Benchmarks</a>
</p>

```text
$ npx factlock run --format summary     # a commit that edited one of 38 web apps
### factlock: 0 new · 0 fixed · 35 still open
108 targets · 3 LLM calls ($0.27) · 46 of 49 answers reused · $2.82 of LLM spend avoided
```

PR bots review the diff. Nobody re-checks the rest of the repository, because asking an LLM about every file on every commit costs too much. factlock makes the whole-repo audit the cheap part. You write a check in plain English (a security sweep, an audit of every API endpoint, docs that must match the code), and factlock asks the model once per file.

It caches each answer against the exact files the model read, so on every later commit it asks again only where one of those files changed. On 40 real commits of [jq](https://github.com/jqlang/jq), a per-file Claude security review went from 719 calls and $53 to 49 calls and $7 ([benchmarks](BENCHMARKS.md)). An unchanged file keeps its answer byte for byte, so the same code can't pass on one commit and fail on the next.

Findings show up where you work: one sticky comment on the pull request, annotations on the diff, and SARIF for GitHub code scanning. Checks run on Claude Code, the Claude API or any OpenAI-compatible API, with a hard budget on your own key. Anthropic's Claude Security plugin does a deep one-off scan; factlock keeps checks current on every commit ([how they compare](docs/comparison.md)).

## Quick start

You need Node.js 22.18 or newer, and for LLM checks the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) signed in (or an API key: see [backends](docs/backends.md)).

1. Write three starter checks into your repo.

   ```sh
   npx factlock init
   ```

2. See what the first run will ask, without spending anything.

   ```sh
   npx factlock run --dry-run
   ```

3. Run it. Run it again and nothing is asked; edit one file and only that file is.

   ```sh
   npx factlock run
   ```

4. Put it in CI.

   ```sh
   npx factlock init --github   # writes .github/workflows/factlock.yml
   ```

In Claude Code, `/plugin install factlock --marketplace emergentai/factlock` adds `/factlock:audit` and `/factlock:new-check`.

## Everyday use

| To do this | Run |
|---|---|
| Add a different starter check | `npx factlock init --template api` (or `security`, `docs`, `semgrep`, `codeql`, `secrets`, `todo`) |
| Triage Semgrep or CodeQL alerts | `npx factlock init --template semgrep` |
| List what each check covers | `npx factlock checks` |
| Read a report as a web page | `npx factlock report --format html -o report.html` |
| See the evidence behind a finding | `npx factlock explain <finding-id>` |
| Accept today's findings as debt | `npx factlock baseline` |
| Turn a markdown check into TypeScript | `npx factlock eject <check>` |

A check is one markdown file in `factlock/`; [writing one](docs/checks-and-waivers.md) takes a few lines. Ideas for what to run are in [use cases](docs/use-cases.md).

## More

Every command and option is in the [CLI reference](docs/cli.md). The [documentation index](docs/README.md) links the rest: the [GitHub Action](docs/github-action.md), [backends](docs/backends.md), [waivers](docs/checks-and-waivers.md#waivers-and-baselines) and [how a run works](ARCHITECTURE.md). The engine is MIT and stays that way. If your team wants a shared result store across repositories, [tell us](https://github.com/emergentai/factlock/discussions).

Bug reports, checks and docs fixes are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Licensed [MIT](LICENSE) © EmergentAI.
