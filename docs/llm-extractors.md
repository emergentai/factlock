# Using Claude in checks

LLM steps are where factlock earns its keep: they are slow, they cost money, and their answers need checking. An LLM step is an ordinary [extractor](writing-checks.md) with `producer: 'llm'`. The runner runs those in parallel, up to `--concurrency` at a time, and stops when the run reaches `--budget-usd`.

## A complete example

This is the LLM half of [`examples/doc-comments`](../examples/doc-comments/factlock.config.ts), which checks that doc comments match the code they describe:

```ts
import { askClaude, sliceDep, type Extractor } from 'factlock';

const judge: Extractor<Verdicts> = {
  id: 'doc-judge',
  version: '1',          // bump when you change the prompt or schema
  producer: 'llm',
  cached: true,
  stage: 2,
  // Only files where the free stage-1 extractor found documented functions reach Claude.
  subjects: (t, facts) =>
    facts.get<Documented>('documented', t.id)?.payload.functions.length ? [t.id] : [],
  async run(file, facts, ctx) {
    return askClaude<Verdicts>(ctx, {
      name: `doc-judge/${file}`,
      prompt: `Read ${file}. For each documented export, does the comment match the code? Cite path:line.`,
      schema: VERDICTS_SCHEMA,
      deps: [sliceDep(facts, 'documented', file, 'functions')],
      citations: (a) => a.verdicts.flatMap((v) => v.evidence),
    });
  },
};
```

The pattern worth copying is the **two stages**. A cheap code extractor in stage 1 finds the documented functions in each file. The Claude extractor in stage 2 runs only on files that have some, so files with nothing to judge never cost a call.

The answer is cached against the files Claude actually opened, plus the list of functions from stage 1. Editing a file Claude never opened doesn't trigger a new call.

## askClaude

```ts
import { askClaude, sliceDep } from 'factlock';

async run(subject, facts, ctx) {
  return askClaude<Answer>(ctx, {
    name: `my-judge/${subject}`,   // names the log files
    prompt,                        // what to do; name the files to start from
    schema: ANSWER_SCHEMA,         // JSON Schema the answer must match
    tools: 'read',                 // 'read' (Read, Grep, Glob in the root; default) or 'none'
    maxUsd: 0.5,                   // cap for this call, reserved against the run budget
    provided: ['src/x.ts'],        // files whose content you pasted into the prompt
    deps: [sliceDep(facts, 'scan', subject, 'items')],
    citations: (a) => a.findings.flatMap((f) => f.evidence),
  });
}
```

It returns a ready-to-store extractor result:

| Field | Value |
|---|---|
| `payload` | The answer, validated against `schema`. |
| `deps` | Every file the worker **actually saw** (its `Read` calls, and files in its content-mode `Grep` results), plus `provided` and your `deps`. Change any of those and the question is asked again; change anything else and it isn't. |
| `status` | `'suspect'` when a citation names a file the worker neither read nor was given, or a line past the end of the file. Use it to set `confirmed: false` on findings. |
| `costUsd`, `model` | Recorded on the Fact, and summed into the run's cost. |

When the worker fails, `askClaude` throws an `LlmError` carrying what the call cost. The runner charges that to the budget and falls back to the last good Fact for the subject, marked stale.

## The worker

`askClaude` runs the Claude Code CLI headless, locked down:

- `claude -p --output-format stream-json --json-schema <schema>`, with `--tools Read,Grep,Glob` (or none), `--setting-sources ''` (no project or user settings), `--strict-mcp-config` (no MCP servers), `--disable-slash-commands`, `--no-session-persistence`, and a short system prompt. That keeps each call's fixed cost small and the worker read-only.
- `--max-budget-usd` is set to the call's reserved cap, so a worker can't spend more than the run has left.
- After 20 minutes the worker gets SIGTERM, then SIGKILL. A hung worker fails its subject, never the run.
- A provider limit ("usage limit reached", "rate limit") stops all further LLM work in the run. Remaining subjects fall back to stale Facts.

Read-only is not sandboxed: see [SECURITY.md](../SECURITY.md) for what the worker can read and what is sent to the provider.

### Authentication and model

Authentication and routing are whatever `claude` uses on the machine: a Claude login, `ANTHROPIC_API_KEY`, or an Anthropic-compatible gateway via `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`.

The model is `model` in the config, else `FACTLOCK_MODEL`, else `claude-sonnet-5-5`. It is part of the cache key, so switching models re-asks every subject once.

### Logs

The latest run's prompts and full event streams are in `.factlock/scratch/logs/`, named after each call's `name`. The folder is cleared at the start of every run.

## Prompts that cache well

- **Make the prompt a function of declared inputs.** If the prompt includes something (a rule's text, a list from an earlier stage), declare it as a dep, or a change to it won't trigger a re-ask. Changes to the prompt template itself need a `version` bump.
- **Ask for citations as `path:line`, relative to the root.** They power `suspect` detection and `factlock explain`.
- **Name the starting files; let the worker find the rest.** Naming files is cheaper than making the worker search, and letting it open helpers is what makes dependency capture worth having.
- **Offer the previous answer.** `ctx.previousPayload(extractorId, subject)` returns the last answer of any version. "Here is what an earlier review found; confirm or correct each item" is cheaper and more stable than starting over. It is deliberately not a dep.
- **Narrow first.** Put a free code stage in front of the LLM stage so only subjects that need judging reach the model.

## Using another provider

The runner doesn't care how a payload was produced. To use another model, write an extractor whose `run` calls it and returns `{ payload, deps, costUsd, status }`:

```ts
import { LlmError, untrustedCitations, fileDep, type Extractor } from 'factlock';

const judge: Extractor<Answer> = {
  id: 'judge', version: '1', producer: 'llm', cached: true, stage: 2,
  subjects: (t) => [t.id],
  async run(file, _facts, ctx) {
    const source = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const { answer, costUsd, error } = await callMyModel(promptFor(file, source));
    if (error) throw new LlmError(error, costUsd);           // the cost is still charged
    const bad = untrustedCitations(answer.citations, new Set(), new Set([file]), ctx.root);
    return {
      payload: answer,
      deps: [fileDep(ctx.root, file)],
      costUsd,
      status: bad.length ? 'suspect' : 'ok',
    };
  },
};
```

Two things to keep: throw `LlmError(message, costUsd)` on failure so the spend is counted, and check citations against the files the model was actually given. Note that a custom worker should also respect `ctx.budget` if it can run up meaningful cost.

First-class workers for other providers are on the [roadmap](../README.md#roadmap), and contributions are welcome.
