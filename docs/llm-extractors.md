# LLM extractors

LLM steps are where factlock earns its keep: they are slow, they cost money, and their answers need checking. An LLM extractor is an ordinary extractor with `producer: 'llm'`; the runner runs those in a pool of `--concurrency` workers and stops them at `--budget-usd`.

## askClaude

```ts
import { askClaude, sliceDep } from 'factlock';

async run(subject, facts, ctx) {
  return askClaude<Answer>(ctx, {
    name: `my-judge/${subject}`,   // names the log files
    prompt,                        // what to do; include the files to start from
    schema: ANSWER_SCHEMA,         // JSON Schema the answer must match
    tools: 'read',                 // 'read' (Read, Grep, Glob in the root) or 'none'
    maxUsd: 0.5,                   // cap for this call, reserved against the run budget
    provided: ['src/x.ts'],        // files whose content you pasted into the prompt
    deps: [sliceDep(facts, 'scan', subject, 'items')],
    citations: (a) => a.findings.flatMap((f) => f.evidence),
  });
}
```

It returns an extractor result:

- `payload`: the answer.
- `deps`: every file the worker **actually** saw (from its `Read` calls and the files in its content-mode `Grep` results), plus `provided` and your `deps`. The answer is cached against exactly what it was based on: change any of those files and it is asked again; change anything else and it is not.
- `status: 'suspect'` when a citation names a file the worker neither read nor was given, or a line past the end of the file. Use it to set `confirmed: false` on findings.
- `costUsd` and `model`, recorded on the Fact.

When the worker fails, `askClaude` throws an `LlmError` carrying what the call cost. The runner charges that to the budget and falls back to the last good Fact, marked stale.

## The worker

`askClaude` runs the Claude Code CLI headless:

- `claude -p --output-format stream-json --json-schema <schema>` with `--tools Read,Grep,Glob` (or none), `--setting-sources ''` (no project or user settings), `--strict-mcp-config` (no MCP servers), `--disable-slash-commands`, `--no-session-persistence`, and a short system prompt. That keeps the fixed cost of each call small and the worker read-only.
- `--max-budget-usd` is the call's reserved cap, so a worker cannot spend more than the budget has left.
- 20-minute timeout, then SIGTERM, then SIGKILL; a hung worker fails its subject, never the run.
- A provider limit ("usage limit reached", "rate limit") stops all further LLM work in the run.

Authentication and routing are whatever `claude` uses on the machine: a Claude login, `ANTHROPIC_API_KEY`, or an Anthropic-compatible gateway through `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`. `FACTLOCK_CLAUDE_BIN` points at a different binary (the test suite uses a fake one). The model is `model` in the config, else `FACTLOCK_MODEL`, else `claude-sonnet-5-5`.

The latest run's prompts and full event streams are in `.factlock/scratch/logs/`.

## Prompts that cache well

- **Make the prompt a function of declared inputs.** If the prompt includes something (a rule's text, a list from an earlier stage), declare it as a dep or it will not trigger a re-ask when it changes. Changes to the prompt template itself need a `version` bump.
- **Ask for citations as `path:line` relative to the root.** They are what makes `suspect` detection and `explain` work.
- **Give the starting files, let the worker find the rest.** Naming the files in the prompt is cheaper than making it search; letting it open helpers is what makes the dependency capture worth having.
- **Offer the previous answer.** `ctx.previousPayload(extractorId, subject)` returns the last answer of any version. "Here is what an earlier review found; confirm or correct each item" is cheaper and more stable than starting over.

## Using another provider

The runner does not care how a payload was produced. To use another model, write an extractor whose `run` calls it and returns `{ payload, deps, costUsd, status }`; throw an `LlmError(message, costUsd)` on failure so the cost is charged. Reuse `untrustedCitations` from `factlock` to check citations against the files you gave the model. Contributions of first-class workers for other providers are welcome.
