# Examples

Each example is a self-contained project with its own `factlock.config.ts` and a small `src/` to audit. Copy one as the starting point for your own check.

| Example | What it shows | Needs |
|---|---|---|
| [todo-issues](todo-issues/factlock.config.ts) | A code-only check: one cached extractor, a pure `evaluate`, stable finding identities. Free and offline. | Nothing |
| [doc-comments](doc-comments/factlock.config.ts) | A two-stage LLM check: a free code stage picks which files have documented exports, an LLM stage judges them with `askClaude`, and answers citing lines the worker never read become unconfirmed. | The `claude` CLI signed in, or `ANTHROPIC_API_KEY`. Costs a few cents. |

## Running one

Build factlock once from the repository root, then run an example from its folder:

```bash
npm install && npm run build

cd examples/todo-issues
node ../../dist/cli.js run          # extracts 2 files, reports 1 finding, exits 1
node ../../dist/cli.js run          # again: "0 to run, 2 reused"
node ../../dist/cli.js explain 'todo-issue|src/server.ts||todo-without-issue|1fd3bc6a'
node ../../dist/cli.js baseline     # accept it; the next run exits 0
```

Then edit `src/server.ts` and run again: only that file is re-extracted.

For `doc-comments`, try `--dry-run` first to see what would be sent to the model:

```bash
cd examples/doc-comments
node ../../dist/cli.js run --dry-run
node ../../dist/cli.js run --budget-usd 1
```

Each example has its own `.gitignore` for `.factlock/`, so nothing you run here ends up in the repository.

## Contributing an example

Examples that show a different kind of check (an API audit, a check over production metrics, another LLM provider) are very welcome. Keep it small, runnable without setup beyond what the table lists, and commented where a reader might copy it. See [CONTRIBUTING.md](../CONTRIBUTING.md).
