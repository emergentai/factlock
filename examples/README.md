# Examples

| Example | What it shows | Needs |
|---|---|---|
| [todo-issues](todo-issues/factlock.config.ts) | A code-only check: one cached extractor, a pure `evaluate`, stable finding identities. | Nothing |
| [doc-comments](doc-comments/factlock.config.ts) | An LLM check in two stages: a free code stage picks the work, an LLM stage judges it with `askClaude`, and answers that cite unread lines become unconfirmed. | The `claude` CLI, logged in |

Run one from its folder after building factlock (`npm run build` at the repo root):

```bash
cd examples/todo-issues
node ../../dist/cli.js run
node ../../dist/cli.js run        # again: everything comes from the cache
node ../../dist/cli.js explain 'todo-issue|src/server.ts||todo-without-issue|<discriminator>'
```
