// Example: a per-operation API audit. The origin workload of factlock.
//
// A free code stage enumerates every route (`GET /projects/:id`), so each operation is its own
// target with its own history. An LLM stage judges each operation against four rules, with the
// route file in the prompt and read access to the middleware it calls. Every file the model
// opens becomes a dependency: change `src/auth.ts` and every operation that relied on it is
// re-judged; change one route and only that route is.
//
//   cd examples/api-audit && node ../../dist/cli.js run --budget-usd 1
//
// Needs the `claude` CLI signed in, or --backend anthropic with ANTHROPIC_API_KEY.
import fs from 'node:fs';
import path from 'node:path';
import {
  askLLM,
  type Check,
  defineConfig,
  type Extractor,
  type Finding,
  fileDep,
  sliceDep,
  type Target,
} from 'factlock';

const ROUTE = /router\.(get|post|put|patch|delete)\(\s*'([^']+)'/g;

/** Every operation in the route files, found with a regex. Free, and re-run on every run. */
function operations(root: string): Target[] {
  const dir = path.join(root, 'src/routes');
  return fs.readdirSync(dir).flatMap((f) => {
    const file = `src/routes/${f}`;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    return [...text.matchAll(ROUTE)].map((m) => ({
      id: `${m[1]!.toUpperCase()} ${m[2]}`,
      kind: 'operation',
      meta: { file, line: text.slice(0, m.index).split('\n').length },
    }));
  });
}

interface Source {
  file: string;
  line: number;
  code: string;
}

/** Stage 1 (code): the source of the route file, for the prompt. */
const source: Extractor<Source> = {
  id: 'route-source',
  version: '1',
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (t) => [t.id],
  async run(op, facts, ctx) {
    const meta = facts.get<{ meta: { file: string; line: number } }>('target', op)!.payload.meta;
    const code = fs.readFileSync(path.join(ctx.root, meta.file), 'utf8');
    return {
      payload: { file: meta.file, line: meta.line, code },
      deps: [fileDep(ctx.root, meta.file), sliceDep(facts, 'target', op, 'meta')],
    };
  },
};

const RULES = ['authentication', 'authorization', 'validation', 'limits'] as const;

interface Verdict {
  rules: { rule: (typeof RULES)[number]; ok: boolean; problem: string; evidence: string[] }[];
}

const SCHEMA = {
  type: 'object',
  required: ['rules'],
  additionalProperties: false,
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        required: ['rule', 'ok', 'problem', 'evidence'],
        additionalProperties: false,
        properties: {
          rule: { type: 'string', enum: [...RULES] },
          ok: { type: 'boolean' },
          problem: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
};

/** Stage 2 (LLM): one verdict per operation. */
const judge: Extractor<Verdict> = {
  id: 'operation-judge',
  version: '1',
  producer: 'llm',
  cached: true,
  stage: 2,
  subjects: (t) => [t.id],
  async run(op, facts, ctx) {
    const src = facts.get<Source>('route-source', op)!.payload;
    return askLLM<Verdict>(ctx, {
      name: `operation-judge/${op}`,
      prompt: `Audit the API operation \`${op}\`, defined at ${src.file}:${src.line}.

Judge each rule and answer for all four:
- authentication: requires a signed-in caller, unless deliberately public (say why).
- authorization: checks the caller may act on this specific resource (ownership, tenant, role).
- validation: validates the body, params and query before use.
- limits: list operations are paginated with a maximum; abusable operations are rate limited. Operations that are neither pass.

Open the middleware it calls to see what each guard enforces. Cite path:line evidence.

\`\`\`ts
${src.code}
\`\`\``,
      schema: SCHEMA,
      tools: 'read',
      maxUsd: 0.3,
      provided: [src.file],
      deps: [sliceDep(facts, 'route-source', op, 'code')],
      citations: (a) => a.rules.flatMap((r) => r.evidence),
    });
  },
};

const apiAudit: Check = {
  id: 'api-audit',
  description: 'Every operation enforces authentication, authorization, validation and limits',
  extractors: [source, judge],
  evaluate(targets, facts) {
    const findings: Finding[] = [];
    const inputs = targets.map((t) => {
      const v = facts.get<Verdict>('operation-judge', t.id);
      for (const r of v?.payload.rules ?? [])
        if (!r.ok)
          findings.push({
            check: 'api-audit',
            target: t.id, // the operation, not a file: history follows the endpoint
            locus: '',
            rule: r.rule,
            discriminator: '',
            confirmed: v!.status === 'ok',
            fresh: v!.fresh,
            severity: r.rule === 'limits' ? 'medium' : 'high',
            message: r.problem,
            evidence: [v!.key, ...r.evidence],
          });
      return { check: 'api-audit', target: t.id, fresh: v?.fresh ?? true, missing: v ? [] : ['operation-judge'] };
    });
    return { findings, inputs };
  },
};

export default defineConfig({
  targets: ({ root }) => operations(root),
  checks: [apiAudit],
  budgetUsd: 1,
});
