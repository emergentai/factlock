---
description: Error responses don't leak internals to clients
files: ["**/{routes,controllers,handlers,resolvers,api,middleware}/**/*.{ts,js,mjs,py,go,rb,java,kt,php}"]
exclude: ["**/*.{test,spec}.*", "**/*.d.ts"]
severity: medium
tools: read
max-usd: 0.3
---
Check every place this file turns an error into a response to a client (HTTP, GraphQL, RPC).
Report one that sends any of these to the client in production:

- a stack trace, or `err.message` from a database, file system or third-party library;
- SQL, file paths, hostnames, internal ids of other users, or configuration values;
- a different message for "user does not exist" and "wrong password".

Open the error handler or middleware the file relies on before deciding: a central handler that
replaces messages in production makes this file fine. Cite the line that sends the response.
