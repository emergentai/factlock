import fs from 'node:fs';
import path from 'node:path';
import { fileDep } from './facts.ts';
import { isTextFile, listFiles, matchesGlobs } from './files.ts';
import { askLLM } from './llm/ask.ts';
import { scannerCheck } from './scanner.ts';
import type { Check, Extractor, Finding, Severity, Target, TargetInputs } from './types.ts';
import { hashValue } from './util.ts';

/**
 * Markdown checks: a check written as one markdown file, no code. The front matter says which
 * files it covers; the body is the rule, in plain English. factlock asks the model once per
 * file, caches each answer against the file and every other file the model read, and turns the
 * answer into findings with stable identities.
 *
 * ```markdown
 * ---
 * description: Docs match the code they describe
 * files: ["docs/**\/*.md", "README.md"]
 * severity: medium
 * ---
 * Every command, flag, path, function and default a page mentions must exist in the code...
 * ```
 *
 * A check with `pattern:` instead of a body-only rule is a plain regex check: no LLM, no cost.
 */

export const MARKDOWN_DIR = 'factlock';

/** Bumped when the prompt or answer shape below changes: every markdown answer is re-asked. */
const PROMPT_VERSION = '1';

export interface MarkdownCheckDef {
  id: string;
  /** The `.md` file, relative to the root. */
  file: string;
  description: string;
  /** Globs of the files the check covers. */
  files: string[];
  exclude: string[];
  /** Severity of findings that don't say. */
  severity: Severity;
  /** `read`: the model may open other project files. `none`: it sees only the file. */
  tools: 'read' | 'none';
  maxUsd: number;
  /** Files larger than this are skipped (reported as n/a). */
  maxBytes: number;
  /** A regex: the check is a code check that reports every match, no LLM. */
  pattern: string | null;
  flags: string;
  /** For pattern checks: the finding message. */
  message: string | null;
  /** For pattern checks: hide the matched text in messages (for secrets). */
  redact: boolean;
  /** Scanner checks: a command that prints SARIF (or writes the `sarif` files). */
  run: string | null;
  /** Scanner checks: SARIF files to read, relative to the root. */
  sarif: string[];
  /** The rule (LLM checks) or the explanation shown as the fix hint (pattern checks). */
  body: string;
}

// ---------------------------------------------------------------- parsing

/** A small YAML subset: `key: value`, `key: [a, b]`, and `key:` followed by `- item` lines. */
export function parseFrontMatter(text: string): { data: Record<string, unknown>; body: string } {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { data: {}, body: text.trim() };
  const data: Record<string, unknown> = {};
  let listKey: string | null = null;
  for (const raw of m[1]!.split(/\r?\n/)) {
    const line = stripComment(raw);
    if (!line.trim()) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (data[listKey] as unknown[]).push(scalar(item[1]!));
      continue;
    }
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`front matter: cannot read line '${raw.trim()}'`);
    const [, key, value] = kv as unknown as [string, string, string];
    if (value === '') {
      data[key] = [];
      listKey = key;
    } else {
      listKey = null;
      data[key] = value.startsWith('[') && value.endsWith(']')
        ? splitList(value.slice(1, -1)).map(scalar)
        : scalar(value);
    }
  }
  return { data, body: text.slice(m[0].length).trim() };
}

/** A line without its `# comment`; a `#` inside quotes is kept. */
function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

function splitList(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let depth = 0;
  for (const c of s) {
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === '{') {
      depth++;
      cur += c;
    } else if (c === '}') {
      depth--;
      cur += c;
    } else if (c === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

function scalar(v: string): unknown {
  const s = v.trim();
  if (/^".*"$/.test(s)) return JSON.parse(s);
  if (/^'.*'$/.test(s)) return s.slice(1, -1).replace(/''/g, "'");
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

const strings = (v: unknown, where: string): string[] => {
  if (v === undefined) return [];
  const list = Array.isArray(v) ? v : [v];
  if (!list.every((x) => typeof x === 'string' && x))
    throw new Error(`${where}: expected a list of strings`);
  return list as string[];
};

/** Reads one markdown check. `rel` is its path relative to `root`. */
export function parseMarkdownCheck(root: string, rel: string): MarkdownCheckDef {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const { data: d, body } = parseFrontMatter(text);
  const where = rel;
  const id = typeof d.id === 'string' ? d.id : path.basename(rel).replace(/\.md$/i, '');
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id))
    throw new Error(`${where}: id '${id}' may use only letters, digits, '.', '_' and '-'`);
  const run = typeof d.run === 'string' && d.run.trim() ? d.run.trim() : null;
  const sarif = strings(d.sarif, `${where}: sarif`);
  const scanner = !!run || sarif.length > 0;
  // A scanner decides which files it looks at: by default every file may carry its alerts.
  const files = strings(d.files, `${where}: files`);
  if (!files.length && scanner) files.push('**/*');
  if (!files.length) throw new Error(`${where}: needs "files", e.g. files: ["src/**/*.ts"]`);
  const severity = (d.severity ?? 'medium') as Severity;
  if (!['high', 'medium', 'low'].includes(severity))
    throw new Error(`${where}: severity must be high, medium or low`);
  const tools = (d.tools ?? 'read') as 'read' | 'none';
  if (!['read', 'none'].includes(tools)) throw new Error(`${where}: tools must be read or none`);
  const pattern = typeof d.pattern === 'string' ? d.pattern : null;
  const flags = typeof d.flags === 'string' ? d.flags : '';
  if (scanner && pattern)
    throw new Error(`${where}: use either run/sarif (a scanner whose alerts are triaged) or pattern, not both`);
  if (pattern) {
    try {
      new RegExp(pattern, flags);
    } catch (e) {
      throw new Error(`${where}: pattern is not a valid regular expression: ${(e as Error).message}`);
    }
  } else if (!body && !scanner) throw new Error(`${where}: write the rule below the front matter`);
  return {
    id,
    file: rel,
    description: typeof d.description === 'string' ? d.description : id,
    files,
    exclude: strings(d.exclude, `${where}: exclude`),
    severity,
    tools,
    maxUsd: typeof d['max-usd'] === 'number' ? d['max-usd'] : 0.5,
    maxBytes: typeof d['max-bytes'] === 'number' ? d['max-bytes'] : 200_000,
    pattern,
    flags,
    message: typeof d.message === 'string' ? d.message : null,
    redact: d.redact === true,
    run,
    sarif,
    body,
  };
}

/** Every markdown check in `dir` (relative to root), sorted by file name. README.md is skipped. */
export function loadMarkdownChecks(root: string, dir = MARKDOWN_DIR): MarkdownCheckDef[] {
  const full = path.join(root, dir);
  if (!fs.existsSync(full) || !fs.statSync(full).isDirectory()) return [];
  const defs = fs
    .readdirSync(full)
    .filter((f) => f.toLowerCase().endsWith('.md') && f.toLowerCase() !== 'readme.md')
    .sort()
    .map((f) => parseMarkdownCheck(root, path.posix.join(dir.split(path.sep).join('/'), f)));
  const seen = new Set<string>();
  for (const d of defs) {
    if (seen.has(d.id)) throw new Error(`two markdown checks have the id '${d.id}'`);
    seen.add(d.id);
  }
  return defs;
}

// ---------------------------------------------------------------- the LLM check

export interface MarkdownAnswer {
  findings: {
    key: string;
    severity: Severity;
    line: number;
    symbol: string;
    message: string;
    evidence: string[];
    fix: string;
  }[];
}

/** What a markdown LLM extractor stores: the answer, plus the citations that did not hold up. */
export interface MarkdownFact extends MarkdownAnswer {
  untrusted: string[];
}

export const ANSWER_SCHEMA = {
  type: 'object',
  required: ['findings'],
  additionalProperties: false,
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['key', 'severity', 'line', 'symbol', 'message', 'evidence', 'fix'],
        additionalProperties: false,
        properties: {
          key: {
            type: 'string',
            description:
              'Short kebab-case slug naming the problem, e.g. "missing-auth-check". Reuse the same key for the same problem.',
          },
          severity: { type: 'string', enum: ['high', 'medium', 'low'] },
          line: { type: 'integer', description: 'Line in the reviewed file.' },
          symbol: {
            type: 'string',
            description: 'The function, class, heading or config key the problem is in, or "".',
          },
          message: { type: 'string', description: 'One or two sentences: what is wrong.' },
          evidence: {
            type: 'array',
            items: { type: 'string' },
            description: 'path:line citations that prove it, relative to the project root.',
          },
          fix: { type: 'string', description: 'How to fix it, briefly.' },
        },
      },
    },
  },
} as const;

/** The prompt for one file. Exported so `factlock eject` writes the same one. */
export function markdownPrompt(
  def: Pick<MarkdownCheckDef, 'id' | 'description' | 'body' | 'tools' | 'severity'>,
  file: string,
  content: string | null,
  previous: MarkdownAnswer | undefined,
): string {
  const L: string[] = [];
  L.push(`You are running the check "${def.id}": ${def.description}.`, '');
  L.push('## The rule', '', def.body, '');
  L.push(`## The file to review: \`${file}\``, '');
  if (content != null) {
    const numbered = content
      .split('\n')
      .map((l, i) => `${String(i + 1).padStart(5)}  ${l}`)
      .join('\n');
    L.push('```', numbered, '```', '');
  } else L.push('It is too large to include here: read it with your tools.', '');
  L.push(
    '## What to do',
    '',
    `Report every violation of the rule in \`${file}\`, and only violations of this rule. If there are none, return an empty list.`,
  );
  if (def.tools === 'read')
    L.push(
      'Open any other project file you need to judge the rule (callers, the code a doc describes, config). Cite only lines you have actually seen.',
    );
  L.push(
    `For each finding give: a short kebab-case key naming the problem; a severity (high, medium or low; default ${def.severity}); the line in \`${file}\`; the symbol it is in; a message; evidence as path:line citations; and a fix.`,
    'Report a problem only when you can point at the lines that prove it. Do not report style preferences or speculation.',
  );
  if (previous?.findings.length) {
    L.push(
      '',
      '## An earlier review of this file found',
      '',
      'The file may have changed since. For each item below that still applies, keep its key so its history is kept; drop items that no longer apply.',
      '',
      ...previous.findings.map((f) => `- key \`${f.key}\` in \`${f.symbol || '-'}\`: ${f.message}`),
    );
  }
  return L.join('\n');
}

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'violation';

/** Builds a Check from a markdown check definition. */
export function markdownCheck(def: MarkdownCheckDef, root: string): Check {
  const covered = new Set(
    listFiles(root).filter((f) => matchesGlobs(f, def.files, def.exclude)),
  );
  const applies = (t: Target) =>
    covered.has(t.id) &&
    (() => {
      const full = path.join(root, t.id);
      try {
        return fs.statSync(full).size <= def.maxBytes && isTextFile(full);
      } catch {
        return false;
      }
    })();
  if (def.run || def.sarif.length) return scannerCheck(def, applies);
  return def.pattern ? patternCheck(def, applies) : llmCheck(def, applies);
}

function llmCheck(def: MarkdownCheckDef, applies: (t: Target) => boolean): Check {
  const exId = `md-${def.id}`;
  const extractor: Extractor<MarkdownFact> = {
    id: exId,
    // The rule is part of the key: edit the markdown and every file is asked again.
    version: hashValue([PROMPT_VERSION, def.body, def.description, def.tools, def.severity]).slice(0, 12),
    producer: 'llm',
    cached: true,
    stage: 1,
    subjects: (t) => [t.id],
    async run(file, _facts, ctx) {
      const full = path.join(ctx.root, file);
      const content = fs.readFileSync(full, 'utf8');
      const inline = content.length <= 120_000;
      const previous = ctx.previousPayload<MarkdownFact>(exId, file);
      const r = await askLLM<MarkdownAnswer>(ctx, {
        name: `${exId}/${file}`,
        prompt: markdownPrompt(def, file, inline ? content : null, previous),
        schema: ANSWER_SCHEMA,
        tools: def.tools === 'read' || !inline ? 'read' : 'none',
        maxUsd: def.maxUsd,
        provided: inline ? [file] : [],
        deps: inline ? [] : [fileDep(ctx.root, file)],
        citations: (a) => a.findings.flatMap((f) => [`${file}:${f.line}`, ...f.evidence]),
      });
      return { ...r, payload: { ...r.payload, untrusted: r.untrusted } };
    },
  };
  return {
    id: def.id,
    description: def.description,
    appliesTo: applies,
    extractors: [extractor],
    evaluate(targets, facts) {
      const findings: Finding[] = [];
      const inputs: TargetInputs[] = [];
      for (const t of targets) {
        const fact = facts.get<MarkdownFact>(exId, t.id);
        inputs.push({
          check: def.id,
          target: t.id,
          fresh: fact?.fresh ?? true,
          missing: fact ? [] : [exId],
        });
        if (!fact) continue;
        const untrusted = new Set(fact.payload.untrusted ?? []);
        const seen = new Map<string, number>();
        for (const f of fact.payload.findings ?? []) {
          const locus = (f.symbol ?? '').slice(0, 120);
          const rule = slug(f.key ?? f.message);
          const k = `${locus}|${rule}`;
          const n = (seen.get(k) ?? 0) + 1;
          seen.set(k, n);
          const cites = [`${t.id}:${f.line}`, ...(f.evidence ?? [])];
          findings.push({
            check: def.id,
            target: t.id,
            locus,
            rule,
            discriminator: n > 1 ? String(n) : '',
            confirmed: fact.status === 'ok' || !cites.some((c) => untrusted.has(c)),
            fresh: fact.fresh,
            severity: (['high', 'medium', 'low'] as const).includes(f.severity) ? f.severity : def.severity,
            message: f.message,
            detail: { line: f.line, untrusted: cites.filter((c) => untrusted.has(c)) },
            evidence: [fact.key, ...[...new Set(cites)]],
            fixHint: f.fix || null,
          });
        }
      }
      return { findings, inputs };
    },
  };
}

// ---------------------------------------------------------------- the pattern check

interface Matches {
  matches: { line: number; text: string; match: string }[];
}

function patternCheck(def: MarkdownCheckDef, applies: (t: Target) => boolean): Check {
  const exId = `pat-${def.id}`;
  const flags = def.flags.includes('g') ? def.flags : `${def.flags}g`;
  const extractor: Extractor<Matches> = {
    id: exId,
    version: hashValue([def.pattern, flags]).slice(0, 12),
    producer: 'code',
    cached: true,
    stage: 1,
    subjects: (t) => [t.id],
    async run(file, _facts, ctx) {
      const lines = fs.readFileSync(path.join(ctx.root, file), 'utf8').split('\n');
      const re = new RegExp(def.pattern as string, flags);
      const matches: Matches['matches'] = [];
      for (const [i, l] of lines.entries())
        for (const m of l.matchAll(re)) matches.push({ line: i + 1, text: l.trim().slice(0, 200), match: m[0] });
      return { payload: { matches }, deps: [fileDep(ctx.root, file)] };
    },
  };
  return {
    id: def.id,
    description: def.description,
    appliesTo: applies,
    extractors: [extractor],
    evaluate(targets, facts) {
      const findings: Finding[] = [];
      for (const t of targets) {
        const fact = facts.get<Matches>(exId, t.id);
        const seen = new Map<string, number>();
        for (const m of fact?.payload.matches ?? []) {
          // Identity from the matched text, not the line number, so it survives edits above it.
          const base = hashValue(m.match).slice(0, 10);
          const n = (seen.get(base) ?? 0) + 1;
          seen.set(base, n);
          const shown = def.redact ? m.text.split(m.match).join('****') : m.text;
          findings.push({
            check: def.id,
            target: t.id,
            locus: '',
            rule: 'match',
            discriminator: n > 1 ? `${base}-${n}` : base,
            confirmed: true,
            fresh: fact?.fresh ?? true,
            severity: def.severity,
            message: `${def.message ?? def.description}: ${shown}`.slice(0, 300),
            evidence: [`${t.id}:${m.line}`],
            fixHint: def.body ? def.body.split('\n')[0]!.slice(0, 300) : null,
          });
        }
      }
      return { findings };
    },
  };
}

// ---------------------------------------------------------------- eject

/** TypeScript source for a markdown check, written out in full so it can be edited as code. */
export function ejectMarkdownCheck(def: MarkdownCheckDef): string {
  if (def.run || def.sarif.length)
    throw new Error(`${def.id} is a scanner check (run/sarif): eject supports rule and pattern checks only`);
  const name = def.id.replace(/[^A-Za-z0-9]+(.)/g, (_, c: string) => c.toUpperCase()).replace(/^[^A-Za-z_]/, '_$&');
  const j = (v: unknown) => JSON.stringify(v, null, 2);
  if (def.pattern)
    return `// Ejected from ${def.file} by \`factlock eject ${def.id}\`. Add it to your config's checks.
import fs from 'node:fs';
import path from 'node:path';
import { type Check, type Extractor, fileDep, hashValue, isTextFile, listFiles, matchesGlobs } from 'factlock';

const FILES: string[] = ${j(def.files)};
const EXCLUDE: string[] = ${j(def.exclude)};
const MAX_BYTES = ${def.maxBytes};
/** A covered file: matches the globs, and is a text file of at most MAX_BYTES. */
const covers = (root: string, file: string) =>
  matchesGlobs(file, FILES, EXCLUDE) &&
  fs.existsSync(path.join(root, file)) &&
  fs.statSync(path.join(root, file)).size <= MAX_BYTES &&
  isTextFile(path.join(root, file));
const PATTERN = new RegExp(${j(def.pattern)}, ${j(def.flags.includes('g') ? def.flags : `${def.flags}g`)});

interface Matches {
  matches: { line: number; text: string; match: string }[];
}

const scan: Extractor<Matches> = {
  id: 'pat-${def.id}',
  version: '1',
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (t) => [t.id],
  async run(file, _facts, ctx) {
    const lines = fs.readFileSync(path.join(ctx.root, file), 'utf8').split('\\n');
    const matches: Matches['matches'] = [];
    for (const [i, l] of lines.entries())
      for (const m of l.matchAll(PATTERN)) matches.push({ line: i + 1, text: l.trim().slice(0, 200), match: m[0] });
    return { payload: { matches }, deps: [fileDep(ctx.root, file)] };
  },
};

export const ${name}: Check = {
  id: ${j(def.id)},
  description: ${j(def.description)},
  // Targets come from the helper below, which also applies the size and text-file filters.
  appliesTo: (t) => matchesGlobs(t.id, FILES, EXCLUDE),
  extractors: [scan],
  evaluate(targets, facts) {
    return {
      findings: targets.flatMap((t) => {
        const fact = facts.get<Matches>('pat-${def.id}', t.id);
        return (fact?.payload.matches ?? []).map((m, i, all) => ({
          check: ${j(def.id)},
          target: t.id,
          locus: '',
          rule: 'match',
          discriminator: hashValue(m.match).slice(0, 10) + (all.slice(0, i).some((x) => x.match === m.match) ? \`-\${i}\` : ''),
          confirmed: true,
          fresh: fact?.fresh ?? true,
          severity: ${j(def.severity)} as const,
          message: \`${(def.message ?? def.description).replace(/[`$\\]/g, '\\$&')}: \${${def.redact ? "m.text.split(m.match).join('****')" : 'm.text'}}\`,
          evidence: [\`\${t.id}:\${m.line}\`],
        }));
      }),
    };
  },
};

/** The files this check covers, as targets: spread into your config's targets. */
export const ${name}Targets = (root: string) =>
  listFiles(root).filter((f) => covers(root, f)).map((id) => ({ id, kind: 'file' }));
`;
  return `// Ejected from ${def.file} by \`factlock eject ${def.id}\`. Add it to your config's checks.
// It is now ordinary code: change the prompt, the schema, or how answers become findings.
import fs from 'node:fs';
import path from 'node:path';
import {
  askLLM,
  type Check,
  type Extractor,
  type Finding,
  isTextFile,
  listFiles,
  MARKDOWN_ANSWER_SCHEMA,
  type MarkdownAnswer,
  markdownPrompt,
  matchesGlobs,
} from 'factlock';

const FILES: string[] = ${j(def.files)};
const EXCLUDE: string[] = ${j(def.exclude)};
const MAX_BYTES = ${def.maxBytes};
/** A covered file: matches the globs, and is a text file of at most MAX_BYTES. */
const covers = (root: string, file: string) =>
  matchesGlobs(file, FILES, EXCLUDE) &&
  fs.existsSync(path.join(root, file)) &&
  fs.statSync(path.join(root, file)).size <= MAX_BYTES &&
  isTextFile(path.join(root, file));
const RULE = {
  id: ${j(def.id)},
  description: ${j(def.description)},
  severity: ${j(def.severity)} as const,
  tools: ${j(def.tools)} as const,
  body: ${j(def.body)},
};

interface Review extends MarkdownAnswer {
  untrusted: string[];
}

const review: Extractor<Review> = {
  id: 'md-${def.id}',
  version: '1', // bump when you change the prompt or the schema
  producer: 'llm',
  cached: true,
  stage: 1,
  subjects: (t) => [t.id],
  async run(file, _facts, ctx) {
    const content = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const r = await askLLM<MarkdownAnswer>(ctx, {
      name: \`md-${def.id}/\${file}\`,
      prompt: markdownPrompt(RULE, file, content, ctx.previousPayload<MarkdownAnswer>('md-${def.id}', file)),
      schema: MARKDOWN_ANSWER_SCHEMA,
      tools: RULE.tools,
      maxUsd: ${def.maxUsd},
      provided: [file],
      citations: (a) => a.findings.flatMap((f) => [\`\${file}:\${f.line}\`, ...f.evidence]),
    });
    return { ...r, payload: { ...r.payload, untrusted: r.untrusted } };
  },
};

export const ${name}: Check = {
  id: RULE.id,
  description: RULE.description,
  // Targets come from the helper below, which also applies the size and text-file filters.
  appliesTo: (t) => matchesGlobs(t.id, FILES, EXCLUDE),
  extractors: [review],
  evaluate(targets, facts) {
    const findings: Finding[] = [];
    const inputs = targets.map((t) => {
      const fact = facts.get<Review>('md-${def.id}', t.id);
      const untrusted = new Set(fact?.payload.untrusted ?? []);
      const seen = new Map<string, number>();
      for (const f of fact?.payload.findings ?? []) {
        const rule = f.key.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'violation';
        const n = (seen.get(\`\${f.symbol}|\${rule}\`) ?? 0) + 1;
        seen.set(\`\${f.symbol}|\${rule}\`, n);
        const cites = [\`\${t.id}:\${f.line}\`, ...f.evidence];
        findings.push({
          check: RULE.id,
          target: t.id,
          locus: f.symbol,
          rule,
          discriminator: n > 1 ? String(n) : '',
          confirmed: !cites.some((c) => untrusted.has(c)),
          fresh: fact?.fresh ?? true,
          severity: f.severity,
          message: f.message,
          evidence: [fact!.key, ...cites],
          fixHint: f.fix || null,
        });
      }
      return { check: RULE.id, target: t.id, fresh: fact?.fresh ?? true, missing: fact ? [] : ['md-${def.id}'] };
    });
    return { findings, inputs };
  },
};

/** The files this check covers, as targets: spread into your config's targets. */
export const ${name}Targets = (root: string) =>
  listFiles(root).filter((f) => covers(root, f)).map((id) => ({ id, kind: 'file' }));
`;
}
