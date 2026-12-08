# Security policy

## Supported versions

factlock is pre-1.0. Security fixes are released for the latest minor version only; upgrade to receive them.

| Version | Supported |
|---|---|
| 0.2.x (latest) | Yes |
| Older | No |

## Reporting a vulnerability

**Please do not open a public issue.** Use GitHub's [private vulnerability reporting](https://github.com/emergentai/factlock/security/advisories/new) ("Report a vulnerability" under the repository's Security tab).

Include what you can of: the affected version, a description of the issue and its impact, and steps or a config to reproduce it. You should get a reply within a week. We will keep you updated while we work on a fix, and credit you in the advisory unless you would rather we didn't.

## Running factlock safely

factlock runs your code and, for LLM checks, sends your code to a model provider. Know what that means:

- **Your config is code.** `factlock.config.ts` and every check it imports run with your user's permissions. Review checks from others as you would any dependency.
- **Markdown checks are prompts, and their front matter can't run code.** A `factlock/*.md` file decides what the model is asked and which files it sees, nothing more.
- **LLM workers are read-only.** With the `anthropic` and `openai` backends, factlock runs every tool call itself: the model can read files only inside the project root, never `.git` or `.factlock`, and only lists files git doesn't ignore. With the default `claude-code` backend the worker is read-only but not sandboxed: `askLLM` gives the worker only `Read`, `Grep` and `Glob`: no shell, no network tools, no MCP servers and no project settings, with the project root as its working directory. It can still read any file your user can read if it is given a path, and **whatever it reads is sent to the model provider**. Don't run LLM checks on repositories containing secrets you don't want sent to your provider.
- **The store contains extracted data.** `.factlock/` holds Fact payloads and the latest run's prompts and full transcripts. Keep it out of version control (`factlock init` adds it to `.gitignore`), and treat CI caches of it like build artifacts.
- **Findings are published where you send them.** PR comments, annotations and SARIF uploads quote finding messages and, for `pattern` checks, the matching line. Use `redact: true` on checks that match secrets.
- **Forks and secrets.** In CI, don't expose an API key to workflows triggered by untrusted pull requests. The action runs only free code checks when it has no credential. See [docs/ci.md](docs/ci.md#credentials-and-forks).
