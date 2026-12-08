# Show HN draft

Post after 0.2.0 is on npm and `emergentai/factlock@v0` resolves. Best on a weekday morning US time; reply to every comment in the first two hours.

**Title** (80 chars max):

> Show HN: Factlock – audit your whole repo with an LLM on every commit, pay per diff

**URL:** https://github.com/emergentai/factlock

**Text:**

> PR bots review the diff. I wanted the opposite: a standing LLM audit of the whole repository (a security sweep, every API endpoint's auth, docs that still match the code), re-run on every commit. Asking a model about every file on every commit costs too much, so nobody does it.
>
> factlock caches each answer against the exact files the model read while producing it (the file under review, plus whatever middleware, helpers or source it opened). On the next commit, an answer is reused until one of those files changes. You write a check as one markdown file: a glob and a rule in plain English.
>
> Replaying the last 40 commits of three projects with a one-call-per-file Claude security review:
>
> - jq: 719 calls / $53 → 49 calls / $7
> - Fastify: 1,248 calls / $35 → 60 calls / $3.58
> - Express (7 files, most commits touch the biggest): 273 / $9.11 → 50 / $3.12
>
> Across those 117 commits, 0 of 347 finding changes were on a file the commit didn't touch: an unchanged file keeps its answer byte for byte, so findings don't flap. Answers that cite code the model never opened are marked unconfirmed and don't fail the build.
>
> Honest limits: it doesn't make the review smarter (in jq's window it had flagged 5 of 8 later security fixes), and re-reviewing a changed file still churns. A free script predicts your own repo's savings from git history; it matched every measured number above.
>
> It ships as a CLI, a GitHub Action (sticky PR comment with new/fixed findings, annotations, SARIF for code scanning) and a Claude Code plugin. It runs on Claude Code, the Claude API, or any OpenAI-compatible API, with your own key. MIT; state is one SQLite file in your repo's CI cache.
>
> I'd love to hear which audits you'd run on every commit if they were cheap.

**First comment (from the author):** how the cache key works (Facts, deps, why the model's read set is captured from its tool calls), and the doc-drift example: a page is re-checked when the code it describes changes, not only when the page does.

**What to watch afterwards:** stars and installs matter less than teams writing a *second* check. Ask in GitHub Discussions what people's checks are.
