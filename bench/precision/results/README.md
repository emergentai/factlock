# Precision on the OWASP Benchmark

435 tests from OWASP Benchmark v1.2 (BenchmarkJava), 215 truly vulnerable and 220 not, up to 40 per category (XPath injection has only 15 vulnerable tests). Each file reviewed once by each check. The checks are the templates as shipped, limited to the test files: `security` has `tools: none` (the model sees only the file), `claude-security-review` has `tools: read`, and `security-read` is `security` with `tools: read`. With `tools: read` the model may open the benchmark's helper classes, which some tests depend on. Total cost $11.08, 1305 LLM calls, 8 minutes.

| Check | Flagged | Really vulnerable (precision) | Vulnerable tests caught (recall) | Safe tests flagged (false positive rate) | Cost | Cost per real finding |
|---|---:|---:|---:|---:|---:|---:|
| `security` | 188 | 163 (**87%**) | 163 of 215 (76%) | 25 of 220 (11%) | $1.88 | $0.01 |
| `security-read` | 188 | 165 (**88%**) | 165 of 215 (77%) | 23 of 220 (10%) | $7.11 | $0.04 |
| `claude-security-review` | 156 | 135 (**87%**) | 135 of 215 (63%) | 21 of 220 (10%) | $2.09 | $0.02 |

## By category

| Category | `security` precision · recall · FPR | `security-read` precision · recall · FPR | `claude-security-review` precision · recall · FPR |
|---|---:|---:|---:|
| Path traversal | 80% · 20/20 · 5/20 | 78% · 18/20 · 5/20 | 78% · 18/20 · 5/20 |
| Command injection | 83% · 20/20 · 4/20 | 87% · 20/20 · 3/20 | 84% · 16/20 · 3/20 |
| SQL injection | 83% · 20/20 · 4/20 | 83% · 20/20 · 4/20 | 83% · 20/20 · 4/20 |
| Cross-site scripting | 91% · 20/20 · 2/20 | 91% · 20/20 · 2/20 | 91% · 20/20 · 2/20 |
| LDAP injection | 80% · 20/20 · 5/20 | 80% · 20/20 · 5/20 | 83% · 20/20 · 4/20 |
| XPath injection | 83% · 15/15 · 3/20 | 83% · 15/15 · 3/20 | 83% · 15/15 · 3/20 |
| Weak encryption | 91% · 20/20 · 2/20 | 100% · 20/20 · 0/20 | 100% · 14/20 · 0/20 |
| Weak hash | 100% · 10/20 · 0/20 | 100% · 13/20 · 0/20 | 100% · 9/20 · 0/20 |
| Weak randomness | 100% · 14/20 · 0/20 | 100% · 14/20 · 0/20 | 100% · 3/20 · 0/20 |
| Trust boundary violation | 100% · 4/20 · 0/20 | 83% · 5/20 · 1/20 | – · 0/20 · 0/20 |
| Cookie without Secure | – · 0/20 · 0/20 | – · 0/20 · 0/20 | – · 0/20 · 0/20 |

Findings about something other than the test's own category (not scored; OWASP's scoring ignores them too): `security` 11, `security-read` 19, `claude-security-review` 12.

Every test, its label and every finding are in [`results.json`](results.json).

## Notes

Costs are as Claude Code reported them. This run of `security` and `claude-security-review` came minutes after an identical earlier run, so most of their input hit the provider's prompt cache. That earlier, cold run cost $6.50 for `security` (165 true positives, $0.04 each) and $7.99 for `claude-security-review` (130, $0.06 each). `security-read` ran cold. Between the two runs, `security` found 165 and then 163 of the 215 vulnerable tests: a review asked twice can answer differently, which is why factlock reuses answers for unchanged files.

Most false positives come from one pattern: 16 of the 25 false positives of `security` in this run (and 16 of 24 in the earlier one) read input through the benchmark's `SeparateClassRequest.getTheValue()`, which returns the constant "bar" instead of the request value. With `tools: none` the model can't see that; with `tools: read` it could, but mostly didn't open the helper. In real code a method with that name reads the request, so these are arguably benchmark artifacts; they are scored as false positives anyway. No check reports missing Secure flags on cookies: the templates exclude missing hardening.
