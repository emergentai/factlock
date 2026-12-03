# Writing checks

A check answers one question about every target, for example "does this endpoint validate its input?" It has two halves:

- **Extractors** do the slow work (read and parse files, query a service, ask an LLM) and return a payload plus the inputs it was derived from. Their output is cached as Facts.
- **`evaluate`** is a pure function from Facts to findings. It runs every time and costs nothing.

## Choosing targets and subjects

A **target** is what you report on. A **subject** is what an extractor works on. They are often the same (one file), but not always:

- Several targets can share one subject. If three endpoints are served by one resolver file, an extractor whose subject is the resolver path runs once and all three read its Fact.
- One target can have several subjects. An endpoint with four frontend call sites can have one subject per call site, so editing one form re-extracts only that call site.

`subjects(target, facts, ctx)` returns the subject strings for one target. They are de-duplicated across all targets before extraction.

## Dependencies

Every input you do not declare is a way for a cached Fact to be wrong.

```ts
import { fileDep, sliceDep, pinnedDep } from 'factlock';

fileDep(ctx.root, 'src/api/users.ts');               // a file's content hash
sliceDep(facts, 'routes', subject, 'handlers.0');    // one part of another Fact
sliceDep(facts, 'target', targetId, 'meta.schema');  // part of a target's meta
pinnedDep('prometheus:2026-11-01/2026-11-30');      // immutable external data
```

Guidelines:

- **Depend on slices, not whole Facts.** If your extractor only uses the `handlers` of an upstream Fact, depend on `handlers`. Upstream changes to anything else will not re-run you.
- **The set of files is an input too.** A Fact that depends on "all files matching X" goes stale when a new file appears. Have a cheap, uncached code extractor list the files, and depend on a slice of its output.
- **Version is part of the key.** Changing what `run` computes (code, prompt, schema, model) means bumping `version`. Changes to `evaluate` need no bump.

## Stages

Give each extractor a `stage` number. All extractors of stage 1 finish before stage 2 starts, so a stage-2 extractor can list its subjects from stage-1 Facts:

```ts
subjects: (t, facts) =>
  facts.get<Documented>('documented', t.id)?.payload.functions.length ? [t.id] : [],
```

This is the main lever on LLM cost: a free code stage narrows the work, and only what is left reaches the model.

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
  severity: 'medium',
  message: 'Says it throws on an empty string, but returns 0.',
  evidence: [fact.key, 'src/strings.ts:11'],
  fixHint: 'Fix the comment or the code.',
}
```

- **Identity is `check|target|locus|rule|discriminator`.** Keep line numbers and anything else that moves on unrelated edits out of it; otherwise every edit above a finding looks like one resolved and one new finding. Put locations in `evidence`.
- **`confirmed: false`** when the finding rests on evidence you could not verify (a `suspect` Fact, two readers that disagree). Unconfirmed findings are reported but do not fail `--fail-on confirmed`.
- **`fresh: false`** when a Fact behind it is stale. Pass the Fact's `fresh` through.
- **`evidence`** lists the Fact keys (`fact.key`) and `path:line` citations. `factlock explain` follows both.
- **`baselined: '<reason>'`** lets a check accept a finding as debt itself, for instance when an existing lint allow-list already permits it.
- **`supersedes`** names the identity of an earlier finding this one replaces (say, after you renamed a rule), so the old one is shown as superseded rather than just resolved.

## Inputs and status

`evaluate` may return one `inputs` entry per target:

```ts
{ check: 'doc-comments', target: t.id, fresh: v?.fresh ?? true, missing: v ? [] : ['doc-judge'] }
```

With the default `status`, a target with open findings is `fail`, one with `missing` inputs and no findings is `unknown` (the check could not tell), otherwise `pass`. Provide your own `status(findings, inputs)` for anything else, for example to treat certain flags as `n/a`. It must be pure too.

## Measurements

A check can also record numbers per target (`measurements: [{ check, target, metric, value, window, source }]`), such as request volume or complexity. They are stored with the run and shown in the report.

## Testing a check

`execute()` is a plain function. Point it at a temporary store and root, and assert on what it recorded:

```ts
import { execute, Store } from 'factlock';

const store = await Store.open(tmpStoreDir);
const s = await execute(store, fixtureRoot, { checks: [myCheck], targets });
expect(store.findings(s.runId!).map((f) => f.rule)).toEqual(['todo-without-issue']);
```

Run it twice and assert the second run extracted nothing: that is the cheapest test that your deps are complete.
