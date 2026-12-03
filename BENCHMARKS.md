# Benchmarks

factlock makes two kinds of claims, and they need different evidence:

1. **Running a check through factlock doesn't cost you accuracy.** factlock is a harness: how well a check finds problems depends on its prompt and model. The harness should not get in the way. We test this on a published benchmark with published baselines.
2. **What factlock adds is cost, speed and repeatability.** Reruns are free and identical, a change costs only what it touches, and you can add stages or switch models without redoing the rest. We test this by replaying a real project's history.

Everything here can be reproduced from [`bench/`](bench/). The raw outputs are committed under each benchmark's `results/` folder.

## 1. CASTLE: vulnerability detection in C

[CASTLE](https://github.com/CASTLE-Benchmark) ([Dubniczky et al., TASE 2025](https://arxiv.org/abs/2503.09433)) is 250 hand-written C programs covering 25 CWEs. 150 of them are vulnerable and 100 are clean. The paper scores 13 static analyzers, 2 formal verification tools and 10 LLMs with the **CASTLE Score**: +5 per vulnerable program detected (plus a bonus for top-25 CWEs), +2 per clean program left clean, −1 per false positive. Reporting nothing scores 200, and a perfect run scores 1,250.

**Setup.** [`bench/castle/factlock.config.ts`](bench/castle/factlock.config.ts) runs the paper's own LLM prompt (its Listing 0.2), one call per file with the code in the prompt and no tools, as in the paper. The only change is that the JSON format is enforced with a schema instead of markdown fences. [`score.py`](bench/castle/score.py) is the paper's scoring, ported from [CASTLE-Source](https://github.com/CASTLE-Benchmark/CASTLE-Source): the LLM wrapper's line correction, `validate_findings` and the CASTLE Score from `charts.ipynb`. It reproduces the paper's 200 points for an empty report. The dataset is CASTLE-C250 v1.3 (commit `0f11051`).

### Results

| Tool | CASTLE Score | TP | FP | FN | TN | Precision | Recall | LLM cost |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **factlock + Claude Sonnet 5.5** (run 1) | **949** | 136 | 57 | 22 | 73 | **70.5%** | 86.1% | $2.43 |
| **factlock + Claude Sonnet 5.5** (run 2, independent) | **962** | 139 | 60 | 21 | 71 | **69.8%** | 86.9% | $1.43 |
| **factlock + Claude Haiku 5.5** | 876 | 135 | 113 | 26 | 66 | 54.4% | 83.9% | $0.25 |
| factlock + Sonnet 5.5 + a second-reader stage | 904 | 124 | 45 | 33 | 77 | 73.4% | 79.0% | +$2.34 |
| GPT-o3 Mini *(paper)* | 977 | 126 | 73 | 36 | 60 | 63% | 78% | |
| GPT-o1 *(paper)* | 962 | 128 | 90 | 35 | 56 | 59% | 78% | |
| DeepSeek R1 *(paper)* | 956 | 148 | 166 | 17 | 41 | 47% | 90% | |
| GPT-4o *(paper)* | 954 | 136 | 116 | 43 | 45 | 54% | 76% | |
| GPT-4o Mini *(paper)* | 761 | 134 | 263 | 43 | 27 | 34% | 76% | |
| ESBMC, best non-LLM tool *(paper)* | 661 | 53 | 32 | 97 | 91 | 62% | 35% | |
| CodeQL *(paper)* | 634 | 45 | 49 | 112 | 79 | 48% | 29% | |
| Semgrep Code *(paper)* | 541 | 36 | 70 | 120 | 73 | 34% | 23% | |
| SonarQube *(paper)* | 511 | 43 | 135 | 107 | 68 | 24% | 29% | |

The paper rows are copied from its Table 3; the full table has 25 tools.

**What this shows:**

- **The harness costs no accuracy.** Sonnet 5.5 through factlock lands among the best LLMs in the paper (949 and 962 against 954–977). Its precision, about 70%, is higher than any tool in the paper with useful recall. Two independent runs differed by 13 points (1.4%), in line with the paper's "below 3%" run-to-run variation.
- **Every LLM row beats every static analyzer by a wide margin** on this benchmark, as the paper also found.
- **Haiku 5.5 is the budget option:** 92% of Sonnet's score for a tenth of the cost.
- **A second reader is a trade-off, not a win, under this metric.** A stage-3 extractor that tries to refute each finding raised precision from 70.5% to 73.4%. It also dropped true positives, and CASTLE rewards a find five times more than it penalises a false alarm, so the score fell to 904. Use it when false alarms are expensive for you.

### Caveats

- The paper's numbers are as printed. Some of its rows are internally inconsistent (for example TP + FN ≠ 150), and it may have used an earlier dataset version than v1.3.
- CASTLE's scoring counts a finding on a clean program as a true positive when its CWE matches the program's CWE, which is why TP + FN can exceed 150. This applies to every row equally.
- These are single runs with the benchmark's prompt, not a prompt tuned for the benchmark.
- The paper's LLMs are older models. This compares setups people would run today, not models of the same generation.

### factlock-specific measurements on CASTLE

| | Result |
|---|---|
| Warm rerun of all 250 files | **$0.00**, about 0.2 s, findings identical to the cold run |
| Adding the second-reader stage | 500 cached Facts reused; paid only for the new stage (180 files with findings) |
| Switching the model (Sonnet → Haiku) | 250 code Facts reused; only the LLM stage re-run |
| Citation check | 0 of 983 findings cited a line that does not exist; 5–7% cited the wrong line number, and the cited content was used to correct it |

The citation check has nothing to catch here: with the whole program in the prompt, the models never invented code. It matters when workers explore a repository with tools and can cite files they never opened.

## 2. Replaying a real project's history

**Setup.** [`bench/replay`](bench/replay/) runs the same security review as the CASTLE benchmark (same prompt, same extractors, Claude Sonnet 5.5) over every hand-written C file in [jq](https://github.com/jqlang/jq) (18 files growing to 19, about 13,700 lines; generated and vendored files are skipped). It reviews the oldest of jq's last 40 commits that touch `src/*.c` from scratch, then checks out each later commit in order and runs `factlock run`, keeping one store throughout, as CI with a cached `.factlock/` would.

**Baseline.** Without factlock, each commit means reviewing every file again. [`analyze.mjs`](bench/replay/analyze.mjs) prices that at each file's most recent review cost at that commit. (The cold run's own price, $0.77, is not used: it was discounted by the provider's prompt cache from an aborted earlier attempt, and a re-review of the same file cost about twice as much.)

### Results (39 commits after the cold run)

| | LLM calls | LLM cost | Wall time |
|---|---:|---:|---:|
| Review every file at every commit | 719 | $53.32 | ~69 min (at the cold run's 106 s per commit) |
| **factlock** | **49** | **$7.44** | **32 min** |
| Saved | **93%** | **86%** | 53% |

- **Only changed files are re-asked.** A commit touching one file cost one call. A commit that changed only generated files cost nothing and took 0.1 s. A new source file was picked up and reviewed on its own.
- **The cost saving is smaller than the call saving** because the files that change most often (`jv.c`, `builtin.c`, `jv_parse.c`) are also the biggest. Wall time saves less again: a commit's one or two reviews run serially, where a full review runs 8 in parallel.
- **Finding history tracks real fixes.** Over the 39 commits, 68 findings appeared and 66 were resolved. Several of jq's own security fixes resolved a finding factlock had reported *before* the fix landed:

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

All benchmarks on this page together cost about $16 in LLM calls: about $6.50 for CASTLE (all four runs) and about $9.80 for the replay, including an attempt aborted by a usage limit.

## Reproducing

```bash
npm install && npm run build

# CASTLE
cd bench/castle
./fetch.sh
node ../../dist/cli.js run --fail-on none --json > results/run.json      # FACTLOCK_MODEL=claude-haiku-5-5 for Haiku
python3 score.py results/run.json
CASTLE_VERIFY=1 node ../../dist/cli.js run --fail-on none --json > results/verify.json

# History replay
cd ../replay
JQ_REV=3d3ee5a68494dfa13844510c0e1d7992a2058a34 node replay.mjs 40 && node analyze.mjs
```

These runs call Claude through the `claude` CLI and cost real money: about $2–3 for CASTLE with Sonnet 5.5, and about $8 for the 40-commit replay.
