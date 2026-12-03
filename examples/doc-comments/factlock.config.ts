// Example: doc comments must describe what the code actually does.
// An LLM check. Each file is judged once, then only again when the file (or anything else
// the worker chose to read) changes.
//
//   cd examples/doc-comments && npx factlock run --budget-usd 1
//
// Needs the Claude Code CLI (`claude`) logged in, or ANTHROPIC_API_KEY set.
import fs from 'node:fs';
import path from 'node:path';
import {
  askClaude,
  type Check,
  defineConfig,
  type Extractor,
  type Finding,
  fileDep,
  sliceDep,
} from 'factlock';

interface Documented {
  functions: string[];
}

/** Stage 1 (code, free): the exported functions that have a doc comment. */
const documented: Extractor<Documented> = {
  id: 'documented',
  version: '1',
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (t) => [t.id],
  async run(file, _facts, ctx) {
    const text = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const functions = [...text.matchAll(/\/\*\*[\s\S]*?\*\/\s*export (?:async )?function (\w+)/g)].map(
      (m) => m[1] as string,
    );
    return { payload: { functions }, deps: [fileDep(ctx.root, file)] };
  },
};

interface Verdicts {
  verdicts: { function: string; accurate: boolean; problem: string; evidence: string[] }[];
}

const SCHEMA = {
  type: 'object',
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['function', 'accurate', 'problem', 'evidence'],
        properties: {
          function: { type: 'string' },
          accurate: { type: 'boolean' },
          problem: { type: 'string', description: 'Empty when accurate.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'path:line citations' },
        },
      },
    },
  },
};

/** Stage 2 (LLM): judge each documented function. Only files with documented functions get here. */
const judge: Extractor<Verdicts> = {
  id: 'doc-judge',
  version: '1', // bump when you change the prompt or schema
  producer: 'llm',
  cached: true,
  stage: 2,
  subjects: (t, facts) =>
    facts.get<Documented>('documented', t.id)?.payload.functions.length ? [t.id] : [],
  async run(file, facts, ctx) {
    const fns = facts.get<Documented>('documented', file)?.payload.functions ?? [];
    const prompt = [
      `Read ${file}. For each of these exported functions: ${fns.join(', ')},`,
      'decide whether its doc comment accurately describes what the code does',
      '(parameters, return value, errors, side effects). Ignore style and wording.',
      'If you need a helper it calls, you may read that file too.',
      `Cite evidence as ${file}:<line>.`,
    ].join('\n');
    const r = await askClaude<Verdicts>(ctx, {
      name: `doc-judge/${file}`,
      prompt,
      schema: SCHEMA,
      maxUsd: 0.5,
      // The worker reads the file itself; every file it reads becomes a dependency.
      deps: [sliceDep(facts, 'documented', file, 'functions')],
      citations: (a) => a.verdicts.flatMap((v) => v.evidence),
    });
    return r;
  },
};

const docComments: Check = {
  id: 'doc-comments',
  description: 'Doc comments match the code',
  extractors: [documented, judge],
  evaluate(targets, facts) {
    const findings: Finding[] = [];
    const inputs = targets.map((t) => {
      const fns = facts.get<Documented>('documented', t.id)?.payload.functions ?? [];
      const v = facts.get<Verdicts>('doc-judge', t.id);
      for (const verdict of v?.payload.verdicts ?? [])
        if (!verdict.accurate)
          findings.push({
            check: 'doc-comments',
            target: t.id,
            locus: verdict.function,
            rule: 'doc-mismatch',
            discriminator: '',
            // An answer that cites lines its worker never saw is a hint, not a failure.
            confirmed: v?.status === 'ok',
            fresh: v?.fresh ?? true,
            severity: 'medium',
            message: verdict.problem,
            evidence: [...(v ? [v.key] : []), ...verdict.evidence],
            fixHint: 'Fix the comment or the code so they agree.',
          });
      return {
        check: 'doc-comments',
        target: t.id,
        fresh: v?.fresh ?? true,
        missing: fns.length && !v ? ['doc-judge'] : [],
      };
    });
    return { findings, inputs };
  },
};

export default defineConfig({
  targets: ({ root }) =>
    fs
      .readdirSync(path.join(root, 'src'))
      .filter((f) => f.endsWith('.ts'))
      .sort()
      .map((f) => ({ id: `src/${f}`, kind: 'file' })),
  checks: [docComments],
  budgetUsd: 1,
});
