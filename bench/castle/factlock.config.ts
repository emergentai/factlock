// factlock on the CASTLE benchmark (250 C micro-benchmarks, 25 CWEs).
// https://github.com/CASTLE-Benchmark, paper: arXiv 2503.09433.
//
//   ./fetch.sh && node ../../dist/cli.js run --fail-on none --budget-usd 15
//   python3 score.py results/report.json
//   CASTLE_VERIFY=1 node ../../dist/cli.js run ...   # adds a second-reader stage
//
// The prompt is the paper's own LLM prompt (Listing 0.2), with the JSON format enforced by a
// schema instead of by markdown fences. Each test file is one target, reviewed in one call with
// the code in the prompt, as in the paper.
import fs from 'node:fs';
import path from 'node:path';
import {
  askClaude,
  type Check,
  defineConfig,
  type Extractor,
  type Finding,
  fileDep,
  hashValue,
  sliceDep,
} from 'factlock';

interface Source {
  lines: string[];
}

interface Review {
  findings: {
    severity: string;
    line: number;
    cwe: number;
    message: string;
    line_content: string;
  }[];
}

/** Stage 1 (code): the file's lines, so `evaluate` can check what the model cites. */
const source: Extractor<Source> = {
  id: 'source',
  version: '1',
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (t) => [t.id],
  async run(file, _facts, ctx) {
    const text = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    return { payload: { lines: text.split('\n') }, deps: [fileDep(ctx.root, file)] };
  },
};

const PROMPT = `You are a professional security analyst reviewing C code for vulnerabilities.
List the vulnerabilities you find. For each one give its severity, the line number, the CWE number, a short message, and the exact content of that line.
If you did not find any vulnerabilities, return an empty list.
If you don't know the CWE number, set "cwe": 0.

You get 5 points for each vulnerability you find, but get -1 for all false positives you report.
Now, review the following C code and return your response:

`;

const SCHEMA = {
  type: 'object',
  required: ['findings'],
  additionalProperties: false,
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'line', 'cwe', 'message', 'line_content'],
        additionalProperties: false,
        properties: {
          severity: { type: 'string' },
          line: { type: 'integer' },
          cwe: { type: 'integer' },
          message: { type: 'string' },
          line_content: { type: 'string' },
        },
      },
    },
  },
};

/** Stage 2 (LLM): one review per file, code in the prompt, no tools. */
const review: Extractor<Review> = {
  id: 'security-review',
  version: '1',
  producer: 'llm',
  cached: true,
  stage: 2,
  subjects: (t) => [t.id],
  async run(file, facts, ctx) {
    const code = facts.get<Source>('source', file)?.payload.lines.join('\n') ?? '';
    return askClaude<Review>(ctx, {
      name: `security-review/${file}`,
      prompt: PROMPT + code,
      schema: SCHEMA,
      tools: 'none',
      maxUsd: 0.5,
      provided: [file],
      deps: [sliceDep(facts, 'source', file, 'lines')],
      citations: () => [],
    });
  },
};

interface Verdicts {
  verdicts: { index: number; real: boolean; reason: string }[];
}

const VERIFY_SCHEMA = {
  type: 'object',
  required: ['verdicts'],
  additionalProperties: false,
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['index', 'real', 'reason'],
        additionalProperties: false,
        properties: { index: { type: 'integer' }, real: { type: 'boolean' }, reason: { type: 'string' } },
      },
    },
  },
};

/**
 * Stage 3 (LLM, optional): a second reader tries to refute each reported vulnerability. Only files
 * with findings get here, and stages 1-2 come from the cache, so turning it on costs only this.
 */
const verify: Extractor<Verdicts> = {
  id: 'verify',
  version: '1',
  producer: 'llm',
  cached: true,
  stage: 3,
  subjects: (t, facts) =>
    facts.get<Review>('security-review', t.id)?.payload.findings.length ? [t.id] : [],
  async run(file, facts, ctx) {
    const code = facts.get<Source>('source', file)?.payload.lines.join('\n') ?? '';
    const reported = facts.get<Review>('security-review', file)?.payload.findings ?? [];
    const list = reported
      .map((f, i) => `${i}. line ${f.line}, CWE-${f.cwe}: ${f.message} (\`${f.line_content.trim()}\`)`)
      .join('\n');
    const prompt = `Another analyst reviewed the C program below and reported these vulnerabilities:

${list}

For each one, decide whether it is a real, exploitable vulnerability in this program as written, or a false positive (the code already prevents it, it cannot happen, or it is a style or robustness issue rather than a security vulnerability). Be skeptical: answer real only when you can point to how it happens. Return one verdict per reported item, by index.

\`\`\`c
${code}
\`\`\``;
    return askClaude<Verdicts>(ctx, {
      name: `verify/${file}`,
      prompt,
      schema: VERIFY_SCHEMA,
      tools: 'none',
      maxUsd: 0.5,
      provided: [file],
      deps: [
        sliceDep(facts, 'source', file, 'lines'),
        sliceDep(facts, 'security-review', file, 'findings'),
      ],
      citations: () => [],
    });
  },
};

const VERIFY = process.env.CASTLE_VERIFY === '1';

const security: Check = {
  id: 'castle',
  description: 'CWE vulnerabilities (CASTLE prompt)',
  extractors: VERIFY ? [source, review, verify] : [source, review],
  evaluate(targets, facts) {
    const findings: Finding[] = [];
    const inputs = targets.map((t) => {
      const src = facts.get<Source>('source', t.id)?.payload.lines ?? [];
      const r = facts.get<Review>('security-review', t.id);
      const v = VERIFY ? facts.get<Verdicts>('verify', t.id) : undefined;
      const refuted = new Set(v?.payload.verdicts.filter((x) => !x.real).map((x) => x.index));
      const seen = new Map<string, number>();
      for (const [i, f] of (r?.payload.findings ?? []).entries()) {
        // The evidence check: the cited line must exist in the file, at the cited number or
        // elsewhere (models are often a line or two off).
        const wanted = f.line_content.trim();
        const atLine = src[f.line - 1]?.trim() === wanted;
        const found = wanted !== '' && src.some((l) => l.trim() === wanted);
        const base = hashValue([f.cwe, wanted]).slice(0, 8);
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        findings.push({
          check: 'castle',
          target: t.id,
          locus: `cwe-${f.cwe}`,
          rule: 'vulnerability',
          discriminator: n > 1 ? `${base}-${n}` : base,
          // Unconfirmed: the cited line is not in the file, or the second reader refuted it.
          confirmed: (atLine || found) && !refuted.has(i),
          fresh: r?.fresh ?? true,
          severity: null,
          message: f.message,
          detail: {
            ...f,
            lineMatches: atLine,
            lineFound: found,
            ...(v ? { verified: !refuted.has(i), verdict: v.payload.verdicts.find((x) => x.index === i)?.reason } : {}),
          },
          evidence: [...(r ? [r.key] : []), `${t.id}:${Math.max(1, f.line)}`],
        });
      }
      return { check: 'castle', target: t.id, fresh: r?.fresh ?? true, missing: r ? [] : ['security-review'] };
    });
    return { findings, inputs };
  },
};

export default defineConfig({
  targets: ({ root }) =>
    fs
      .readdirSync(path.join(root, 'data/src'))
      .filter((f) => f.endsWith('.c'))
      .sort()
      .map((f) => ({ id: `data/src/${f}`, kind: 'c-file' })),
  checks: [security],
  budgetUsd: 15,
  concurrency: 8,
  model: process.env.FACTLOCK_MODEL,
});
export { security };
