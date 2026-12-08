# Writing checks

A check answers one question about every target: "does this endpoint validate its input?", "does this doc comment match its code?". It has two halves:

- **Extractors** do the slow work (read and parse files, query a service, ask an LLM) and return a payload together with the inputs it was derived from. Their output is cached as **Facts**.
- **`evaluate`** is a pure function from Facts to findings. It runs on every run and costs nothing.

Keeping the two apart is what makes factlock incremental: you can rewrite `evaluate` as often as you like without paying to re-extract anything.

> Runnable example checks are in [`examples/`](../examples/README.md). Most checks can start as [markdown checks](markdown-checks.md); write one in TypeScript when it needs a code stage.

## Targets and subjects

A **target** is what you report on. A **subject** is what an extractor works on. Often they are the same thing (one file), but not always:

- **Several targets, one subject.** If three endpoints are served by one resolver file, an extractor whose subject is the resolver path runs once, and all three endpoints read its Fact.
- **One target, several subjects.** An endpoint with four frontend call sites can have one subject per call site, so editing one form re-extracts only that call site.

`subjects(target, facts, ctx)` returns the subject strings for one target. Subjects are de-duplicated across all targets before anything is extracted.

Target ids must be **stable across runs**: finding history is tracked per target id. Use paths relative to the root, operation names, or table names, never something generated.

## Dependencies

Every input you don't declare is a way for a cached Fact to be silently wrong.

```ts
import { fileDep, sliceDep, pinnedDep } from 'factlock';

fileDep(ctx.root, 'src/api/users.ts');               // a file's content hash
sliceDep(facts, 'routes', subject, 'handlers.0');    // one part of another Fact
sliceDep(facts, 'target', targetId, 'meta.schema');  // part of a target's meta
pinnedDep('prometheus:2026-11-01/2026-11-30');       // immutable external data
```

A Fact is reused when **every** dep still matches. Guidelines:

- **Depend on slices, not whole Facts.** If your extractor only uses the `handlers` of an upstream Fact, depend on `handlers`. Upstream changes to anything else then won't re-run you.
- **The set of files is an input too.** A Fact that depends on "all files matching X" goes stale when a new file appears. Have a cheap, uncached (`cached: false`) code extractor list the files, and depend on a slice of its output.
- **`pinnedDep` is for data that never changes under the same name**, such as a closed time window or a dataset version. It is always considered valid.

### When to bump `version`

`version` is part of the cache key. Bump it when what `run` computes changes: its code, its prompt, or its output schema. You do **not** need to bump it when:

- you change `evaluate` or `status` (they aren't cached);
- you change the LLM model (the model is already part of the key for `producer: 'llm'` extractors).

## Stages

Give each extractor a `stage` number. Every extractor of stage 1 finishes before stage 2 starts, so a stage-2 extractor can list its subjects from stage-1 Facts:

```ts
subjects: (t, facts) =>
  facts.get<Documented>('documented', t.id)?.payload.functions.length ? [t.id] : [],
```

This is your main lever on LLM cost: a free code stage narrows the work, and only what's left reaches the model.

## Findings

```ts
{
  check: 'doc-comments',
  target: 'src/strings.ts',
  locus: 'wordCount',          // where in the target
  rule: 'doc-mismatch',        // what failed
  discriminator: '',           // tells apart several failures of one rule at one locus
  confirmed: fact.status === 'ok',
  fresh: fact.fresh,
  severity: 'medium',          // 'high' | 'medium' | 'low' | null
  message: 'Says it throws on an empty string, but returns 0.',
  evidence: [fact.key, 'src/strings.ts:11'],
  fixHint: 'Fix the comment or the code.',
}
```

- **Identity is `check|target|locus|rule|discriminator`.** Keep line numbers and anything else that moves on unrelated edits out of it; otherwise every edit above a finding looks like one finding resolved and a new one opened. Put locations in `evidence`. When a rule can fire several times at one locus, a short hash of the offending text makes a good `discriminator`.
- **`confirmed: false`** when the finding rests on evidence you couldn't verify, such as a `suspect` Fact or two readers that disagree. Unconfirmed findings are reported but don't fail `--fail-on confirmed` (the default).
- **`fresh: false`** when a Fact behind it is stale. Pass the Fact's `fresh` through.
- **`evidence`** lists Fact keys (`fact.key`) and `path:line` citations. `factlock explain` follows both and prints the cited lines.
- **`baselined: '<reason>'`** lets a check accept a finding as debt itself, for instance when an existing allow-list already permits it.
- **`supersedes`** names the identity of an earlier finding this one replaces (for example after renaming a rule), so the old one is shown as superseded rather than simply resolved.

## Inputs and status

`evaluate` may return one `inputs` entry per target, saying what it knew:

```ts
{ check: 'doc-comments', target: t.id, fresh: v?.fresh ?? true, missing: v ? [] : ['doc-judge'] }
```

With the default `status` function:

| Situation | Status |
|---|---|
| Open findings | `fail` |
| No findings, but `missing` inputs | `unknown`: the check couldn't tell |
| Otherwise | `pass` |
| `appliesTo(target)` returned false | `n/a` |

Provide your own `status(findings, inputs)` for anything else, for example to report certain `flags` as `n/a`. It must be pure too.

## Measurements

A check can also record numbers per target, such as request volume or complexity:

```ts
measurements: [{ check, target, metric: 'rps', value: 12.5, window: '2026-11-01/2026-11-30', source: 'prometheus' }]
```

They are stored with the run and shown in the report.

## Testing a check

`execute()` is a plain function. Point it at a temporary store and a fixture root, then assert on what it recorded:

```ts
import { execute, Store } from 'factlock';

const store = await Store.open(tmpStoreDir);
const s = await execute(store, fixtureRoot, { checks: [myCheck], targets });
expect(store.findings(s.runId!).map((f) => f.rule)).toEqual(['todo-without-issue']);
```

Then run it a second time and assert that nothing was extracted. It's the cheapest test there is that your deps are complete.

## Checklist

- [ ] All I/O and LLM calls happen in extractors; `evaluate` and `status` are pure.
- [ ] Every file, upstream slice and external ref an extractor reads is a dep.
- [ ] Finding identities contain no line numbers.
- [ ] Findings that rest on `suspect` or stale Facts say so (`confirmed`, `fresh`).
- [ ] A second run on an unchanged tree extracts nothing.
