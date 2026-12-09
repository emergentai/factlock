# Checks to copy

Each file here is a complete markdown check. Copy one into your repository's `factlock/` directory, adjust `files` to your layout, and edit the rule to say what counts in your codebase. The [built-in templates](../../src/templates.ts) (`npx factlock init --template ...`) are the other starting point.

| Check | Catches | Model reads |
|---|---|---|
| [logs-no-personal-data.md](logs-no-personal-data.md) | Logging calls that record emails, tokens, cookies or whole request bodies | The file, plus the types it logs |
| [env-vars-documented.md](env-vars-documented.md) | Environment variables the code reads that no doc mentions | The file, README.md, .env.example, docs/ |
| [errors-dont-leak.md](errors-dont-leak.md) | Error responses that send stack traces, SQL or library messages to clients | The file, plus its error middleware |
| [migrations-safe.md](migrations-safe.md) | Migrations that drop columns still in use, lock big tables, or add NOT NULL columns without a default | The migration only (`tools: none`) |
| [routes-have-tests.md](routes-have-tests.md) | API operations no test calls | The file, plus the tests it finds |

Run `npx factlock checks` to see how many files each covers, and `npx factlock run --dry-run` to see what the first run will ask before it spends anything.

Wrote a check your team keeps? Share it in [Discussions](https://github.com/emergentai/factlock/discussions): the useful ones get added here.
