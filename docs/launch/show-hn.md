# Show HN draft

Ready to post: 0.2.2 is on npm and `emergentai/factlock@v0` is on the Marketplace. Post Tuesday–Thursday, 8–10am US Eastern, from your own account; reply to every comment in the first two hours. Don't ask anyone to upvote (HN penalizes it) and don't post the blog version to HN separately.

**Title** (80 chars max):

> Show HN: Factlock – audit your whole repo with an LLM on every commit, pay per diff

**URL:** https://github.com/emergentai/factlock

**Text:**

> I built factlock because I wanted an LLM to audit the whole repo on every commit, not just the diff. Security bugs in any file, auth on every API endpoint, docs that still match the code. Asking a model about every file on every commit cost too much.
>
> So factlock caches each answer against the files the model read to produce it: the file under review, plus anything else it opened. On the next commit it reuses the answer until one of those files changes. A check is one markdown file with a glob and a rule in plain English.
>
> I replayed the last 40 commits of three projects with a per-file Claude security review:
>
> - jq: 719 calls ($53) down to 49 ($7)
> - Fastify: 1,248 calls ($35) down to 60 ($3.58)
> - Express: 273 calls ($9.11) down to 50 ($3.12). Only 7 files, and most commits touch the biggest one.
>
> Findings on unchanged files don't flap. Across those 117 commits, 0 of 347 finding changes were on a file the commit didn't touch. If a finding cites a file the model never opened, it's marked unconfirmed and doesn't fail the build.
>
> What it doesn't do: make the review smarter. In jq's window it had flagged 5 of the 8 security bugs that were fixed later. Re-reviewing a changed file also still churns. There's a free script that predicts your repo's savings from git history, and it matched every number above.
>
> It's a CLI, a GitHub Action (PR comment with new and fixed findings, SARIF for code scanning) and a Claude Code plugin. It runs on Claude Code, the Claude API or any OpenAI-compatible API, with your own key. MIT.
>
> It's early. Tell me what you'd audit on every commit if it were cheap.

**First comment (post it yourself right after submitting):**

> How the cache works, since that's the whole idea. Every slow step stores its result with hashes of the exact inputs it read. For an LLM check, that's the file under review plus every file the model opened during the call, taken from its tool calls. Next run, the answer is reused only if all of those hashes still match.
>
> That's why doc drift works. `docs/usage.md` is re-checked when the page changes, or when `src/server.ts` changes, because the model opened it to check the page. Otherwise it's never asked again. The same list of read files is the evidence check: if a finding cites `src/auth.ts` and the model never opened it, the finding is unconfirmed.
>
> Waivers, baselines and new/fixed findings are plain code over the cached answers, so they're deterministic and free to replay. Details are in ARCHITECTURE.md. To estimate your own repo's savings without calling a model, add it to `bench/replay/projects.mjs` and run `node bench/replay/plan.mjs <name>`.

**What to watch afterwards:** stars and installs matter less than teams writing a *second* check. Point people asking "what would I use this for?" to https://github.com/emergentai/factlock/discussions/6.

**Likely questions, short answers:**

- *How is this different from Claude Code Review, CodeRabbit or Copilot?* They review the PR's diff. factlock keeps an audit of the whole repo and only re-asks where something changed. I'd use both.
- *Isn't the model nondeterministic?* Yes. That's why factlock doesn't re-ask about unchanged code. A changed file's re-review can still churn; BENCHMARKS.md shows how much.
- *What does a check look like?* One markdown file: a glob and a rule in plain English. TypeScript if you need more, like one target per API route.
- *Does it catch more bugs?* No, that's down to the prompt and the model. In jq's window it had flagged 5 of the 8 security bugs fixed later.
- *Is it tied to Claude?* Claude Code is the default. The Claude API and any OpenAI-compatible API (Gemini, local models) work too.
