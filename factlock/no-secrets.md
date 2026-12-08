---
description: No secret values committed
files: ["**/*"]
exclude: ["**/*.{png,jpg,jpeg,gif,webp,ico,svg,woff,woff2}", "package-lock.json", "factlock/**", "src/templates.ts", "test/**"]
severity: high
pattern: "(sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)"
message: Possible secret
redact: true
---
Remove the secret, rotate it, and load it from the environment.
