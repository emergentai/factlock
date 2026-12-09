# CVE benchmark: 15 CVEs from the OpenSSF CVE Benchmark

- Security review (claude-security-review) reported the CVE (a finding within 10 lines of it) before the fix: **8 of the 9** CVEs its rules cover (89%), and 9 of all 15. The other 6 are denial of service (ReDoS, resource exhaustion, crashes), which Anthropic's rules exclude. The finding resolved after the fix in 7 of the 9 hits.
- Semgrep: 2 alerts before the fix. Triage: 0 real, 0 uncertain, 2 dismissed (100%). Semgrep flagged the CVE in 0 of 15; triage kept it (real or uncertain) in 0 of those 0.
- Cost: first full review $3.27 (140 LLM calls); after the fix commit, with the cache, $1.19 (37 calls).
- 9 of 15 vulnerable lines were more than a year old when fixed: a reviewer of diffs adopted in that year never reads them.

| CVE | Kind | Files | Line age (days) | Review hit | Fixed → resolved | Semgrep alerts | Real / uncertain / dismissed | Semgrep hit (verdict) | $ before | $ after |
|---|---|---:|---:|---|---|---:|---|---|---:|---:|
| CVE-2016-10735 | DOM text reinterpreted as HTML | 24 | 160 | yes | yes | 0 | 0 / 0 / 0 | no | 0.61 | 0.26 |
| CVE-2017-0931 | Client-side cross-site scripting | 1 | 1819 | yes | yes | 0 | 0 / 0 / 0 | no | 0.03 | 0.04 |
| CVE-2017-1000219 | Unsafe shell command constructed from library input | 1 | 1213 | yes | yes | 0 | 0 / 0 / 0 | no | 0.03 | 0.03 |
| CVE-2017-1000427 | Incomplete URL scheme check | 3 | 728 | yes | yes | 0 | 0 / 0 / 0 | no | 0.12 | 0.11 |
| CVE-2017-1001004 | Code injection | 9 | 943 | no | – | 0 | 0 / 0 / 0 | no | 0.18 | 0.09 |
| CVE-2017-10910 | Resource exhaustion (DoS: excluded by the rules) | 21 | 464 | no | – | 2 | 0 / 0 / 2 | no | 0.39 | 0.10 |
| CVE-2017-15010 | Polynomial regular expression used on uncontrolled data (DoS: excluded by the rules) | 7 | 565 | no | – | 0 | 0 / 0 / 0 | no | 0.22 | 0.09 |
| CVE-2017-16003 | Download of sensitive file through insecure connection | 10 | 176 | yes | no | 0 | 0 / 0 / 0 | no | 0.24 | 0.10 |
| CVE-2017-16014 | Server crash (DoS: excluded by the rules) | 22 | 12 | no | – | 0 | 0 / 0 / 0 | no | 0.42 | 0.04 |
| CVE-2017-16023 | Regular expression injection (DoS: excluded by the rules) | 2 | 58 | no | – | 0 | 0 / 0 / 0 | no | 0.02 | 0.02 |
| CVE-2017-16026 | Resource exhaustion (DoS: excluded by the rules) | 12 | 350 | yes | yes | 0 | 0 / 0 / 0 | no | 0.34 | 0.06 |
| CVE-2017-16028 | Insecure randomness | 7 | 63 | yes | yes | 0 | 0 / 0 / 0 | no | 0.13 | 0.06 |
| CVE-2017-16029 | Uncontrolled data used in path expression | 7 | 575 | yes | no | 0 | 0 / 0 / 0 | no | 0.16 | 0.09 |
| CVE-2017-16030 | Polynomial regular expression used on uncontrolled data (DoS: excluded by the rules) | 9 | 1515 | no | – | 0 | 0 / 0 / 0 | no | 0.29 | 0.04 |
| CVE-2017-16034 | Unsafe shell command constructed from library input | 3 | 537 | yes | yes | 0 | 0 / 0 / 0 | no | 0.08 | 0.05 |
