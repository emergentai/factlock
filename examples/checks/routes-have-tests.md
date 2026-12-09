---
description: Every API route has at least one test
files: ["**/{routes,controllers,handlers,resolvers,api}/**/*.{ts,js,mjs,py,go,rb}"]
exclude: ["**/*.{test,spec}.*", "**/*.d.ts"]
severity: low
# read: the model searches the tests for each route. The test files it opens become dependencies,
# so adding a test clears the finding on the next run.
tools: read
max-usd: 0.4
---
List the API operations this file defines (method and path, resolver, or RPC name). For each one,
search the repository's tests for a test that calls it. Report an operation that no test calls,
using the operation (for example "DELETE /projects/:id") as the finding's symbol. Do not report
health checks or routes that only redirect.
