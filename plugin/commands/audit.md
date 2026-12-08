---
description: Run factlock on this repository and triage what it found
argument-hint: "[check ids, comma-separated]"
allowed-tools: Bash(npx factlock:*), Read, Grep, Glob
---
Run the project's factlock checks and help me act on the results.

1. If there is no `factlock/` directory and no `factlock.config.*`, say so and offer `/factlock:new-check`. Stop.
2. Run `npx -y factlock@latest run --fail-on none $ARGUMENTS` (add `--checks $ARGUMENTS` only if arguments were given). It reuses every cached answer, so a rerun on unchanged code costs nothing.
3. Read the report. For each **new** or **high** severity finding, open the cited lines and say in one line whether it is real. Use `npx factlock explain '<finding id>'` for the evidence chain.
4. Group your answer: real problems (with the fix), likely false positives (and why), and unconfirmed findings (the model cited code it never read: treat them as leads, not facts).
5. For each false positive, offer a waiver for `factlock.waivers.json` with an owner, a reason and an expiry date no more than 90 days out. Do not write it until I agree.
