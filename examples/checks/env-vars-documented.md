---
description: Every environment variable the code reads is documented
files: ["**/*.{ts,js,mjs,py,go,rb}"]
exclude: ["**/{test,tests,__tests__,spec,fixtures,vendor,dist,build,scripts}/**", "**/*.{test,spec}.*", "**/*.d.ts"]
severity: low
# read: the model opens the README and .env.example. They become dependencies of the answer, so
# this file is asked again when the docs change, too.
tools: read
max-usd: 0.2
---
List the environment variables this file reads (process.env.X, os.environ["X"], os.Getenv("X"),
ENV["X"] and similar). For each one, look for it in README.md, .env.example, and docs/. Report a
variable that none of them mentions, and say what it controls and its default, so the fix is a
one-line doc change. Report nothing for a file that reads no environment variables.
