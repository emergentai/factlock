# factlock and Claude Security

Anthropic's [Claude Security](https://code.claude.com/docs/en/claude-security) plugin also scans a whole repository or a diff, triages SARIF from other scanners, and runs in GitHub Actions. If you want one deep security scan, use it. factlock is for keeping checks current on every commit:

| | Claude Security plugin | factlock |
|---|---|---|
| A later scan of mostly unchanged code | Scans again; its docs say a codebase scan "can cost a lot of tokens" | Asks again only where a file the model read changed. On Fastify, 39 commits of re-checks cost $3.58 instead of $35.40 |
| The same code, scanned twice | "Two scans of the same code can surface different findings" | An unchanged file or alert keeps its answer, byte for byte |
| What it checks | Security | Any rule you write: security, API rules, docs that must match the code, your own conventions |
| GitHub Actions on a Claude subscription | No: the job "can't sign in with a paid plan" | Yes, with `claude setup-token`; or the Claude API, or any OpenAI-compatible API |
| Fixes and patches | Yes | No: findings come with a fix hint |

Quotes are from Anthropic's Claude Security docs as of December 2026. The two work fine side by side.

