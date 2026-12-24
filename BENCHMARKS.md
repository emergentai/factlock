# Benchmarks

factlock does not make an LLM check smarter: how well a check finds problems depends on its prompt and its model. What factlock claims is narrower:

- you stop paying for code that didn't change;
- a rerun on the same inputs is free and gives the same answer;
- every finding keeps its history, so you can see when it appeared and when it was fixed.

This page tests those claims by replaying a real project's history, the way CI would have run. Three more benchmarks test the starter checks factlock ships for security: [precision on the OWASP Benchmark](#precision-on-the-owasp-benchmark), [Anthropic's security review on 15 real CVEs](#anthropics-security-review-on-15-real-cves) and [Semgrep and CodeQL alerts, triaged](#semgrep-and-codeql-alerts-triaged). How well those find problems is the prompt's and the model's doing, not factlock's, but you should know before you run them.

Everything here can be reproduced from [`bench/`](bench/). The raw outputs are committed next to each script, in `bench/*/results`.

| Project | Language | Files reviewed | Status |
|---|---|---:|---|
| [jq](#replaying-40-commits-of-jq) | C | 18–19 | Measured |
| [Express](#express-and-fastify) | JavaScript | 7 | Measured |
| [Fastify](#express-and-fastify) | JavaScript | 32 | Measured |

| 39 commits after the first full review | Full review | factlock | Calls saved | Cost saved | Finding changes on files the commit didn't touch |
|---|---:|---:|---:|---:|---:|
| jq | 719 calls, $53.32 | 49 calls, $7.44 | **93%** | **86%** | **0** (of 134) |
| Express | 273 calls, $9.11 | 50 calls, $3.12 | **82%** | **66%** | **0** (of 124) |
| Fastify | 1,248 calls, $35.40 | 60 calls, $3.58 | **95%** | **90%** | **0** (of 89) |

## Replaying 40 commits of jq

**Setup.** [`bench/replay`](bench/replay/) runs a one-call-per-file security review ([`security.ts`](bench/replay/security.ts), Claude Sonnet 5.5) over every hand-written C file in [jq](https://github.com/jqlang/jq) (18 files growing to 19, about 13,700 lines; generated and vendored files are skipped). It reviews the oldest of jq's last 40 commits that touch `src/*.c` from scratch, then checks out each later commit in order and runs `factlock run`, keeping one store throughout, as CI with a cached `.factlock/` would.

**Baseline.** Without factlock, each commit means reviewing every file again. [`analyze.mjs`](bench/replay/analyze.mjs) prices that at each file's most recent review cost at that commit. (The cold run's own price, $0.77, is not used: it was discounted by the provider's prompt cache from an aborted earlier attempt, and a re-review of the same file cost about twice as much.)

### Results (39 commits after the cold run)

| | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Review every file at every commit | 719 | $53.32 | ~69 min (at the cold run's 106 s per commit) |
| **factlock** | **49** | **$7.44** | **32 min** |
| Saved | **93%** | **86%** | 53% |

- **Only changed files are re-asked.** A commit touching one file cost one call. A commit that changed only generated files cost nothing and took 0.1 s. A new source file was picked up and reviewed on its own.
- **The cost saving is smaller than the call saving** because the files that change most often (`jv.c`, `builtin.c`, `jv_parse.c`) are also the biggest. Wall time saves less again: a commit's one or two reviews run serially, where a full review runs 8 in parallel.
- **Finding history tracks real fixes.** Over the 39 commits, 68 findings appeared and 66 were resolved, leaving 38 open at the end. Several of jq's own security fixes resolved a finding factlock had reported *before* the fix landed:

| jq commit | Finding factlock reported before the fix, resolved by it |
|---|---|
| Fix signed-int overflow in `tokenadd` to prevent buffer overflow | `src/jv_parse.c`: the token buffer size is doubled with no overflow check; a very large token overflows `tokenlen` |
| Detect circular module imports to prevent stack overflow | `src/linker.c`: uncontrolled recursion on circular module imports |
| Fix one-byte over-read in BASE64_DECODE_TABLE (#3547) | `src/builtin.c`: the table has 255 entries but is indexed by any byte, so 0xFF reads past the end |
| Reject raw NUL bytes in the parser instead of silently truncating tokens (#3606) | `src/jv_parse.c`: a NUL byte in the input is treated as a literal character |
| Fix undefined behavior on out-of-range array index in has() and del() (#3560) | `src/jv_aux.c`: `jv_has` and `jv_dels` cast an untrusted double to int without a range check |

Three other security fixes in the window (deep-nesting stack overflows in `jv.c`, and a heap overflow in raw file loading) were not flagged beforehand.

**Caveat: re-reviews are not perfectly stable.** Re-reviewing a changed file also adds and drops some findings unrelated to the change; for example, a Windows `pthread_key_create` shim finding was dropped at one commit and came back later. factlock makes this visible (each finding carries the run it was first seen in) and limits it to files that actually changed. Unchanged files keep exactly the answer they had.

### Total spend

The replay cost $8.21 in LLM calls ($0.77 for the cold run, $7.44 for the 39 commits after it), plus about $1.60 for an earlier attempt aborted by a usage limit.

## Express and Fastify

These two replays extend the benchmark beyond C, to two widely used Node.js web frameworks. They run the same one-call-per-file security review, with "JavaScript" in place of "C" in the prompt, over each project's last 40 commits that touch its core source (`lib/` plus `index.js` or `fastify.js`), following only the main line of history.

Before the paid runs we predicted each replay's calls from git history alone, for free ([`plan.mjs`](bench/replay/plan.mjs)): the check reviews a file again exactly when its contents change, so comparing each file's git blob between commits gives the calls factlock will make. The prediction held.

| 39 commits after the first full review | Full review | factlock | Calls saved | Cost saved | Predicted (calls, lines sent) |
|---|---:|---:|---:|---:|---:|
| Express, May 2024 – Oct 2026 | 273 calls, $9.11 | 50 calls, $3.12 | **82%** | **66%** | 81%, 66% |
| Fastify, Aug – Dec 2026 | 1,248 calls, $35.40 | 60 calls, $3.58 | **95%** | **90%** | 95%, 90% |

The "lines sent" prediction matched the measured cost saving to the point on both, so `node plan.mjs <project>` is a reliable, free estimate for your own repository. (Express made 50 calls where 51 were predicted: a commit reverting a security patch returned `lib/utils.js` to contents already reviewed, and that earlier answer was reused at no cost. The predictor doesn't count reverts.)

- **Fastify** behaves like jq: 32 files, and most commits touch one or two of them, so a commit usually costs one call where a full review costs 32.
- **Express** is the harder case for factlock. It has only 7 core files, and its changes concentrate in the largest: `lib/response.js` (about 1,050 lines) changed in 23 of the 39 commits, so each re-review is a big share of the codebase. It still saves four in five calls, but only two thirds of the cost.
- **Finding history.** Express: 65 findings appeared and 59 were resolved, 13 open at the end. Fastify: 46 appeared, 43 resolved, 25 open at the end. As with jq, most of that churn is re-reviews of changed files rather than real fixes; we have not yet matched these against each project's security fixes.

The replays cost $3.35 (Express) and $4.47 (Fastify), cold runs included. Per-commit data is in `results/<project>/replay.json` and `log.txt`.

## Precision on the OWASP Benchmark

**Setup.** [`bench/precision`](bench/precision/) takes 435 tests from the [OWASP Benchmark](https://github.com/OWASP-Benchmark/BenchmarkJava) v1.2, small Java servlets that each either really have a vulnerability or only look like they do. Every test is labelled, so every finding can be graded without anyone's judgement. The sample is 20 vulnerable and 20 safe tests from each of its 11 categories (XPath injection has only 15 vulnerable ones), picked with a fixed seed. Each test's URL path names its category (`/sqli-00/`), so that is replaced with a neutral one, and the model never sees the expected results. Each check reviews each file once with Claude Sonnet 5.5. As in OWASP's own scoring, a test counts as flagged when a finding is about the test's category, by CWE or by name.

| Check | Flagged | Really vulnerable (precision) | Vulnerable tests caught | Safe tests flagged | Cost per real finding |
|---|---:|---:|---:|---:|---:|
| `security` (default: the model sees only the file) | 188 | 163 (**87%**) | 163 of 215 (76%) | 25 of 220 (11%) | $0.04 |
| `security` with `tools: read` | 188 | 165 (**88%**) | 165 of 215 (77%) | 23 of 220 (10%) | $0.04 |
| `claude-security-review` | 156 | 135 (**87%**) | 135 of 215 (63%) | 21 of 220 (10%) | $0.06 |

- **About 7 in 8 flags are real.** All three checks land at 87–88% precision, with about a 10% false positive rate on safe code. Anthropic's prompt flags less and catches less, at the same precision.
- **Injection is where the false positives are.** Path traversal, command, SQL, XSS, LDAP and XPath injection: 78–91% precision. Weak encryption, hashing and randomness: 91–100%.
- **Most false positives are one benchmark helper.** 16 of the default check's 25 read input through `SeparateClassRequest.getTheValue()`, which returns a constant instead of the request value. The model assumes it returns the request value, as a method with that name would in real code; with `tools: read` it could have opened the helper, but mostly didn't. They are still counted as false positives.
- **What it doesn't catch.** No check reports cookies without the Secure flag (the templates exclude missing hardening), and the default check catches only half the weak hashes and a fifth of the trust boundary violations.
- **The same file, asked twice, can get a different answer.** An earlier run of the default check caught 165 of the 215; this one caught 163. That is why factlock reuses the answer for a file that didn't change.

**Limits.** The OWASP Benchmark is synthetic, single-file Java from 2016, and it is public, so the model may have seen it. Real code has fewer bugs per file, so expect lower precision on your own repository, and tune the check's rule to say what counts there. Cost per real finding is from each check's first, cold run. The `security` and `claude-security-review` runs in the results file came minutes after an earlier identical run and cost less ($1.88 and $2.09) because of the provider's prompt cache. Per-category numbers, every test, its label and every finding are in [`bench/precision/results`](bench/precision/results/). All runs together cost about $26.

## Anthropic's security review on 15 real CVEs

**Setup.** [`bench/cve`](bench/cve/) takes CVEs from the [OpenSSF CVE Benchmark](https://github.com/ossf-cve-benchmark/ossf-cve-benchmark), a set of real JavaScript vulnerabilities, each with the commit before its fix, the fix, and the vulnerable line. It picks the first 15 in the benchmark's order whose project has at most 25 source files (so a whole review stays cheap), then runs `--template claude-security-review` (Claude Sonnet 5.5) on the code just before the fix, and again on the fix with the same store, the way CI would. A CVE counts as **found** when a finding cites a line within 10 lines of the vulnerable one. It also runs Semgrep (`p/javascript` and `p/nodejs`) with triage on the same code.

| | Result |
|---|---|
| CVEs found, of the 9 the review's rules cover | **8** (89%) |
| CVEs found, of all 15 | 9 |
| Found CVEs whose finding went away after the fix | 7 of 9 |
| Vulnerable lines more than a year old when fixed | 9 of 15 |
| Cost: first full review / after the fix commit | $3.27 (140 calls) / $1.19 (37 calls) |
| Semgrep: alerts at any of the 15 CVEs | 0 (2 alerts in all, both dismissed by triage) |

- **What it missed.** Six of the 15 are denial of service (ReDoS, resource exhaustion, a crash). Anthropic's rules tell the review to skip those, so it did; it still reported one of them. The one in-scope miss is CVE-2017-1001004, a code injection.
- **Line age.** A reviewer that reads only pull request diffs never looks at a line written before it was adopted. Nine of these 15 bugs sat in their code for more than a year, 4 of them more than 2 years. That is the case for reviewing whole files, and the reason the review needs a cache to be affordable.
- **Two findings stayed after the fix** (CVE-2017-16003, CVE-2017-16029): the fix narrowed the problem without removing what the model objected to. They are not necessarily wrong.

**Limits.** These are old CVEs (2016–2017), and the model may have seen them: one finding even names its CVE number. 15 is a small sample, limited to small packages, and "within 10 lines" is a loose match; we read every hit, and each describes the actual vulnerability. The review also reported other findings in these projects that we have not graded, so this measures recall, not precision. Per-CVE results, with every finding, are in [`bench/cve/results`](bench/cve/results/). The run cost $4.46.

## Semgrep and CodeQL alerts, triaged

**Setup.** [`bench/triage`](bench/triage/) runs `--template semgrep` (Semgrep `p/default`) or `--template codeql` (CodeQL 2.27.6, the default JavaScript code scanning suite) on a project at one commit, then again at a later commit with the same store. Claude Sonnet 5.5 judges each alert.

| Project | Scanner | Alerts judged | Real | Dismissed | Cost | Later commit | Asked again | Cost |
|---|---|---:|---:|---:|---:|---|---:|---:|
| [Express](https://github.com/expressjs/express) | Semgrep | 45 | 2 | 43 | $0.53 | 30 commits later | 2 of 45 | $0.02 |
| [OWASP Juice Shop](https://github.com/juice-shop/juice-shop) | Semgrep | 68 | 27 | 41 | $1.99 | 83 commits later | 9 of 66 | $0.67 |
| [NodeBB](https://github.com/NodeBB/NodeBB) | CodeQL | 40 | 9 | 31 | $1.75 | 60 commits later | 14 of 40 | $0.58 |

- **Express**: 43 of the 45 alerts are in `examples/`, demo apps with placeholder secrets and default cookie settings; triage dismissed all of them, most with a second reason (for example, `escapeHtml()` already wraps the input, or the library's default is the safe one). The 2 kept are a missing Dependabot cooldown, which is real but minor.
- **Juice Shop** is deliberately insecure, so it has real bugs to find. Triage kept its SQL injections in login and search, the `eval` of a username, the open redirect, the hard-coded JWT and HMAC keys, and, more debatably, infrastructure hygiene such as unpinned actions and unencrypted log groups. It dismissed alerts in its code-fix challenge snippets (never run), path checks that do block traversal, and an `eval` of server-generated numbers.
- **Where triage leans on context.** A few Juice Shop dismissals rest on "this is a training app, the hole is intentional", which is true there and would be wrong in yours. Triage follows the check's body, so say what counts in your repository.
- **NodeBB** is a real, maintained forum app, so this is the closest to your own repository. CodeQL raised 52 alerts; 12 were in `test/`, which the check's file filter skips, and 40 were judged. The 31 dismissals mostly cite code CodeQL can't follow: a SHA-512 that is only a pre-hash before bcrypt, login throttling done in the auth code rather than by middleware, CSRF applied per route, a redirect target already normalized, jQuery strings that start with a selector and so can't be parsed as HTML. The 9 kept include two regular expressions run on request data that can backtrack badly, an XML upload sanitizer that blocks only some URL schemes, and registration routes with no rate limit.
- **The cache.** At the later commit, only alerts whose code changed were judged again; the rest kept their verdicts at no cost. "Code" includes every file the model read while judging: on NodeBB, 6 of the 14 alerts asked again were in a changed file, and 8 had been judged by reading one.
- **A verdict asked again can change.** 2 of NodeBB's 14 re-asked verdicts changed: a dismissal became real and another became uncertain. Like a re-review of a changed file, a new answer is a new answer; factlock confines that to alerts whose inputs changed.
- **NodeBB's real verdicts are withheld.** Its security policy asks for private reports, so the results file keeps only the rule of each alert the model called real or uncertain, and we are reporting them to its maintainers. The dismissals are published in full.

**Limits.** Three projects, all JavaScript or TypeScript. We read every verdict, not a labeled set, so these are not precision and recall numbers. Every verdict and its reason are in [`bench/triage/results`](bench/triage/results/).

## What this does not show

factlock doesn't make a review smarter. Recall depends on the prompt and the model. In jq's window, five security fixes resolved findings factlock had reported beforehand, and three were not flagged. Re-reviewing a *changed* file can add or drop findings unrelated to the change; factlock confines that churn to changed files and records when each finding first appeared. Method, caveats, per-commit data and a free predictor for your own repository are in [BENCHMARKS.md](BENCHMARKS.md).

## Stability

[`analyze.mjs`](bench/replay/analyze.mjs) also counts, at every step, the findings that appeared or disappeared, split by whether the commit changed the finding's file. Across all 117 replayed commits of the three projects, **every one of the 347 finding changes was on a file the commit changed; 0 were on an unchanged file.** That is by construction: an unchanged file's answer is reused byte for byte. What a model says when it re-reviews a changed file is not stable, and factlock does not claim it is; it confines that churn to the files a change touched.

## Reproducing

```bash
npm install && npm run build
cd bench/replay

node plan.mjs fastify                                # free: predict calls and lines from git history
node replay.mjs fastify 40 && node analyze.mjs fastify   # paid: run the review at every commit
```

```bash
cd bench/cve
node cve.mjs select 15 && node cve.mjs run && node cve.mjs report      # paid, about $4.50
cd ../triage
node triage.mjs expressjs/express <older> <newer> && node triage.mjs report   # paid; needs semgrep
cd ../precision
git clone --depth 1 https://github.com/OWASP-Benchmark/BenchmarkJava data/BenchmarkJava
node precision.mjs select 40 && node precision.mjs run      # paid, about $15 cold
```

The project is `jq`, `express` or `fastify` ([`projects.mjs`](bench/replay/projects.mjs) pins the commit each replay ends at, so windows match the ones reported here). Results go to `results/<project>/`, and each project keeps its own cache in `.factlock/<project>/`.

The replay calls Claude through the `claude` CLI and **costs real money**. With Sonnet 5.5, jq cost about $8, Express $3.35 and Fastify $4.47. Run `node plan.mjs` first to see what a replay will send.

To add a project, add an entry to `projects.mjs`. Results from other projects, models or checks are very welcome: open a pull request adding them to this page with the raw output.
