// The check the replay runs: a one-call-per-file security review with the code in the prompt.
// The language comes from ctx.options.language (set per project in factlock.config.ts).
// Stage 1 (code) reads the file; stage 2 (LLM) reviews it. `evaluate` marks a finding unconfirmed
// when the line it cites is not in the file.
import fs from 'node:fs';
import path from 'node:path';
import {
  askClaude,
  type Check,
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

// A generic security-review prompt, adapted from the one in the CASTLE paper (arXiv 2503.09433).
// With language C it is exactly the prompt the jq results were measured with.
const prompt = (language: string) => `You are a professional security analyst reviewing ${language} code for vulnerabilities.
List the vulnerabilities you find. For each one give its severity, the line number, the CWE number, a short message, and the exact content of that line.
If you did not find any vulnerabilities, return an empty list.
If you don't know the CWE number, set "cwe": 0.

You get 5 points for each vulnerability you find, but get -1 for all false positives you report.
Now, review the following ${language} code and return your response:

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
      prompt: prompt(ctx.options.language ?? 'C') + code,
      schema: SCHEMA,
      tools: 'none',
      maxUsd: 0.5,
      provided: [file],
      deps: [sliceDep(facts, 'source', file, 'lines')],
      citations: () => [],
    });
  },
};

export const security: Check = {
  id: 'security',
  description: 'Security vulnerabilities (CWE)',
  extractors: [source, review],
  evaluate(targets, facts) {
    const findings: Finding[] = [];
    const inputs = targets.map((t) => {
      const src = facts.get<Source>('source', t.id)?.payload.lines ?? [];
      const r = facts.get<Review>('security-review', t.id);
      const seen = new Map<string, number>();
      for (const f of r?.payload.findings ?? []) {
        // The evidence check: the cited line must exist in the file, at the cited number or
        // elsewhere (models are often a line or two off).
        const wanted = f.line_content.trim();
        const atLine = src[f.line - 1]?.trim() === wanted;
        const found = wanted !== '' && src.some((l) => l.trim() === wanted);
        const base = hashValue([f.cwe, wanted]).slice(0, 8);
        const n = (seen.get(base) ?? 0) + 1;
        seen.set(base, n);
        findings.push({
          check: 'security',
          target: t.id,
          locus: `cwe-${f.cwe}`,
          rule: 'vulnerability',
          discriminator: n > 1 ? `${base}-${n}` : base,
          // Unconfirmed when the cited line is not in the file.
          confirmed: atLine || found,
          fresh: r?.fresh ?? true,
          severity: null,
          message: f.message,
          detail: { ...f, lineMatches: atLine, lineFound: found },
          evidence: [...(r ? [r.key] : []), `${t.id}:${Math.max(1, f.line)}`],
        });
      }
      return { check: 'security', target: t.id, fresh: r?.fresh ?? true, missing: r ? [] : ['security-review'] };
    });
    return { findings, inputs };
  },
};
