import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sliceDep } from './facts.ts';
import { globToRegExp } from './files.ts';
import { askLLM } from './llm/ask.ts';
import type { Check, Extractor, Finding, Measurement, Severity, Target, TargetInputs } from './types.ts';
import { hashValue } from './util.ts';

/**
 * Scanner checks: a markdown check with `run:` (a command that prints SARIF) or `sarif:` (SARIF
 * files an earlier CI step wrote) instead of a rule for every file. The scanner (Semgrep, CodeQL,
 * Gitleaks, any SARIF tool) finds candidate problems for free; the model then triages each alert
 * once: real, false positive, or uncertain. A verdict is cached against the alert and every file
 * the model read to reach it, so alerts on unchanged code are never triaged again.
 *
 * ```markdown
 * ---
 * description: Semgrep alerts that are real problems
 * run: semgrep scan --config p/default --sarif --quiet
 * files: ["src/**"]
 * ---
 * Optional guidance for the triage, e.g. "md5 used for cache keys is fine".
 * ```
 */

/** Bumped when the triage prompt or answer shape changes: every alert is triaged again. */
const TRIAGE_VERSION = '1';

export interface ScannerCheckDef {
  id: string;
  file: string;
  description: string;
  /** A shell command that prints SARIF on stdout (or writes the `sarif` files). */
  run: string | null;
  /** SARIF files to read, relative to the root; `*` globs allowed in the file name. */
  sarif: string[];
  severity: Severity;
  tools: 'read' | 'none';
  maxUsd: number;
  /** Optional triage guidance. */
  body: string;
}

export interface Alert {
  file: string;
  line: number;
  rule: string;
  /** The rule's short description, from the SARIF rule metadata. */
  ruleText: string;
  severity: Severity;
  message: string;
  snippet: string;
}

export interface ScanFact {
  tool: string;
  /** By alert id: a hash of the rule, file and the scanner's line-independent fingerprint. */
  alerts: Record<string, Alert>;
  /** Alerts on files outside the project, dropped. */
  outside: number;
}

export type Verdict = 'real' | 'false-positive' | 'uncertain';

export interface Triage {
  verdict: Verdict;
  severity: Severity;
  reason: string;
  evidence: string[];
  fix: string;
}

interface TriageFact extends Triage {
  untrusted: string[];
}

// ---------------------------------------------------------------- SARIF

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const text = (v: unknown): string => str(obj(v).text);

const LEVEL: Record<string, Severity> = { error: 'high', warning: 'medium', note: 'low', none: 'low' };

/** A SARIF location URI as a path relative to `root`, or null when it is outside the root. */
function relativePath(uri: string, root: string): string | null {
  let p = uri;
  if (/^file:/i.test(p)) {
    try {
      p = new URL(p).pathname;
    } catch {
      p = p.replace(/^file:\/*/i, '/');
    }
  }
  try {
    p = decodeURIComponent(p);
  } catch {}
  if (path.isAbsolute(p)) {
    const rel = path.relative(root, p);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    p = rel;
  }
  p = p.split(path.sep).join('/').replace(/^\.\//, '');
  return p && !p.startsWith('../') ? p : null;
}

/** Severity from CodeQL's `security-severity` (CVSS-like) when present, else the SARIF level. */
function severityOf(level: string, props: Json): Severity {
  const score = Number(props['security-severity']);
  if (Number.isFinite(score) && str(props['security-severity']) !== '')
    return score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
  return LEVEL[level] ?? 'medium';
}

/** A rule's one-line description. Semgrep's short description is only the rule id again. */
function ruleText(meta: Json): string {
  const short = text(meta.shortDescription);
  const useful = /^Semgrep Finding:/.test(short) ? '' : short;
  return (useful || text(meta.fullDescription) || short || str(meta.name)).split('\n')[0]!.slice(0, 300);
}

/** Reads SARIF 2.1.0 output from any tool into alerts with line-independent ids. */
export function parseSarif(output: string, root: string): ScanFact {
  let doc: Json;
  try {
    doc = obj(JSON.parse(output));
  } catch {
    throw new Error(`scanner output is not SARIF JSON: ${output.trim().slice(0, 200) || '(empty)'}`);
  }
  if (!Array.isArray(doc.runs)) throw new Error('scanner output is not SARIF: it has no "runs"');
  const fact: ScanFact = { tool: '', alerts: {}, outside: 0 };
  const seen = new Map<string, number>();
  for (const run of arr(doc.runs).map(obj)) {
    const tool = obj(run.tool);
    const driver = obj(tool.driver);
    fact.tool ||= str(driver.name);
    const components = [driver, ...arr(tool.extensions).map(obj)];
    const rules = new Map<string, Json>();
    for (const c of components)
      for (const r of arr(c.rules).map(obj)) if (str(r.id)) rules.set(str(r.id), r);
    for (const res of arr(run.results).map(obj)) {
      const ref = obj(res.rule);
      let rule = str(res.ruleId) || str(ref.id);
      let meta = rules.get(rule);
      if (!meta) {
        const comp = components[Number(obj(ref.toolComponent).index ?? -1) + 1] ?? driver;
        const idx = typeof res.ruleIndex === 'number' ? res.ruleIndex : ref.index;
        meta = typeof idx === 'number' ? obj(arr(comp.rules)[idx]) : {};
        rule ||= str(meta.id);
      }
      if (!rule) rule = 'unknown-rule';
      const phys = obj(obj(arr(res.locations)[0]).physicalLocation);
      const region = obj(phys.region);
      const file = relativePath(str(obj(phys.artifactLocation).uri), root);
      if (!file) {
        fact.outside++;
        continue;
      }
      const level = str(res.level) || str(obj(meta.defaultConfiguration).level) || 'warning';
      // Semgrep without a login prints "requires login" instead of a fingerprint.
      const prints = Object.fromEntries(
        Object.entries({ ...obj(res.fingerprints), ...obj(res.partialFingerprints) }).filter(
          ([, v]) => typeof v === 'string' && v && !/requires login/i.test(v),
        ),
      ) as Record<string, string>;
      const snippet = text(region.snippet);
      const message = text(res.message);
      // Never the line number: an alert keeps its id when code above it moves.
      const fingerprint =
        prints.primaryLocationLineHash ||
        prints['matchBasedId/v1'] ||
        snippet.replace(/\s+/g, ' ').trim() ||
        Object.values(prints)[0] ||
        message;
      const base = hashValue([rule, file, fingerprint]).slice(0, 16);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      fact.alerts[n > 1 ? `${base}-${n}` : base] = {
        file,
        line: Number(region.startLine) || 1,
        rule,
        ruleText: ruleText(meta),
        severity: severityOf(level, obj(meta.properties)),
        message,
        snippet,
      };
    }
  }
  return fact;
}

// ---------------------------------------------------------------- running the scanner

/** The environment the scanner runs in: the caller's, without LLM credentials. */
function scannerEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env))
    if (/^(ANTHROPIC_|CLAUDE_CODE_|OPENAI_)/.test(k) || k === 'FACTLOCK_CLAUDE_BIN') delete env[k];
  return env;
}

/** The SARIF files named by `sarif`, which may use `*` in the file name. */
function sarifFiles(root: string, patterns: string[]): string[] {
  const out: string[] = [];
  for (const p of patterns) {
    const full = path.resolve(root, p);
    if (!p.includes('*')) {
      if (!fs.existsSync(full)) throw new Error(`SARIF file ${p} does not exist`);
      out.push(full);
      continue;
    }
    const dir = path.dirname(full);
    const re = globToRegExp(`/${path.basename(full)}`);
    const found = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => re.test(f)) : [];
    if (!found.length) throw new Error(`no SARIF files match ${p}`);
    out.push(...found.sort().map((f) => path.join(dir, f)));
  }
  return out;
}

function scan(def: ScannerCheckDef, root: string): ScanFact {
  const outputs: string[] = [];
  if (def.run) {
    const r = spawnSync('sh', ['-c', def.run], {
      cwd: root,
      env: scannerEnv(),
      encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 1024,
      timeout: 30 * 60_000,
    });
    if (r.error) throw new Error(`could not run \`${def.run}\`: ${r.error.message}`);
    const stderr = (r.stderr ?? '').trim().split('\n').slice(-5).join(' ').slice(0, 400);
    if (!def.sarif.length) {
      // Many scanners exit non-zero when they find something: judge by the output instead.
      if (!r.stdout.trim())
        throw new Error(`\`${def.run}\` exited ${r.status} without SARIF output${stderr ? `: ${stderr}` : ''}`);
      outputs.push(r.stdout);
    } else if (r.status !== 0 && r.status !== 1)
      throw new Error(`\`${def.run}\` exited ${r.status}${stderr ? `: ${stderr}` : ''}`);
  }
  for (const f of sarifFiles(root, def.sarif)) outputs.push(fs.readFileSync(f, 'utf8'));
  const merged: ScanFact = { tool: '', alerts: {}, outside: 0 };
  for (const o of outputs) {
    const one = parseSarif(o, root);
    merged.tool ||= one.tool;
    merged.outside += one.outside;
    for (const [id, a] of Object.entries(one.alerts)) {
      let k = id;
      for (let i = 2; merged.alerts[k]; i++) k = `${id}-f${i}`;
      merged.alerts[k] = a;
    }
  }
  return merged;
}

// ---------------------------------------------------------------- the triage

export const TRIAGE_SCHEMA = {
  type: 'object',
  required: ['verdict', 'severity', 'reason', 'evidence', 'fix'],
  additionalProperties: false,
  properties: {
    verdict: {
      type: 'string',
      enum: ['real', 'false-positive', 'uncertain'],
      description: 'real: the problem is present and reachable here. false-positive: it is not. uncertain: the code you can read does not settle it.',
    },
    severity: { type: 'string', enum: ['high', 'medium', 'low'] },
    reason: { type: 'string', description: 'One or two sentences: why, naming the input and the sink, or what makes it safe.' },
    evidence: {
      type: 'array',
      items: { type: 'string' },
      description: 'path:line citations that prove the verdict, relative to the project root.',
    },
    fix: { type: 'string', description: 'How to fix it, briefly, when it is real. Otherwise "".' },
  },
} as const;

export function triagePrompt(
  def: Pick<ScannerCheckDef, 'id' | 'description' | 'body' | 'tools' | 'severity'>,
  tool: string,
  alert: Alert,
  content: string | null,
): string {
  const L: string[] = [];
  L.push(
    `You are triaging one alert from the static analyzer ${tool || 'a scanner'} for the check "${def.id}": ${def.description}.`,
    '',
    '## The alert',
    '',
    `- Rule: \`${alert.rule}\`${alert.ruleText ? `: ${alert.ruleText}` : ''}`,
    `- Location: \`${alert.file}\`, line ${alert.line}`,
    `- Scanner's message: ${alert.message || '(none)'}`,
  );
  if (alert.snippet) L.push(`- Matched code: \`${alert.snippet.trim().slice(0, 300)}\``);
  L.push('', `## The file \`${alert.file}\``, '');
  if (content != null) {
    const numbered = content
      .split('\n')
      .map((l, i) => `${String(i + 1).padStart(5)}  ${l}`)
      .join('\n');
    L.push('```', numbered, '```', '');
  } else L.push('It is too large to include here: read it with your tools.', '');
  if (def.body) L.push('## Guidance for this check', '', def.body, '');
  L.push(
    '## What to do',
    '',
    'Decide whether the problem this rule describes is really present at this location:',
    '',
    '- `real`: it is present and reachable: name the input that reaches it and what an attacker or user can do.',
    '- `false-positive`: it is not: the input is not untrusted, it is validated or escaped before use, the code is unreachable or test-only, or the rule matched something harmless. Say which.',
    '- `uncertain`: the code you can read does not settle it.',
    '',
  );
  if (def.tools === 'read')
    L.push(
      'Open any other project file you need (callers, sanitizers, middleware, config). Cite only lines you have actually seen.',
    );
  L.push(
    `Give a severity for real problems (high, medium or low; the scanner said ${alert.severity}, the check's default is ${def.severity}), a short reason, path:line evidence for your verdict, and a fix when it is real.`,
  );
  return L.join('\n');
}

/** The first sentence of a scanner message, at most 240 characters. */
const firstSentence = (s: string): string => {
  const one = /^.*?[.!?](?=\s|$)/s.exec(s.trim())?.[0] ?? s.trim();
  return one.length > 240 ? `${one.slice(0, 239)}…` : one;
};

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'alert';

/** Builds a Check from a scanner check definition. `applies` decides which files are targets. */
export function scannerCheck(def: ScannerCheckDef, applies: (t: Target) => boolean): Check {
  const scanId = `scan-${def.id}`;
  const triageId = `triage-${def.id}`;
  const scanner: Extractor<ScanFact> = {
    id: scanId,
    version: hashValue([def.run, def.sarif]).slice(0, 12),
    producer: 'code',
    // Scanners are free and fast next to an LLM, and what they read is their business: run
    // every time. Identical output is stored once, and the triage below is what's cached.
    cached: false,
    stage: 0,
    subjects: () => [def.id],
    async run(_subject, _facts, ctx) {
      const fact = scan(def, ctx.root);
      if (fact.outside) ctx.log(`  ${def.id}: ${fact.outside} alerts outside the project were ignored`);
      return { payload: fact, deps: [] };
    },
  };
  const alertsIn = (facts: Parameters<Extractor['subjects']>[1], file: string): [string, Alert][] =>
    Object.entries(facts.get<ScanFact>(scanId, def.id)?.payload.alerts ?? {})
      .filter(([, a]) => a.file === file)
      .sort(([a], [b]) => (a < b ? -1 : 1));
  const triage: Extractor<TriageFact> = {
    id: triageId,
    version: hashValue([TRIAGE_VERSION, def.body, def.description, def.tools, def.severity]).slice(0, 12),
    producer: 'llm',
    cached: true,
    stage: 1,
    subjects: (t, facts) => alertsIn(facts, t.id).map(([id]) => `${t.id}#${id}`),
    async run(subject, facts, ctx) {
      const id = subject.slice(subject.lastIndexOf('#') + 1);
      const scanFact = facts.get<ScanFact>(scanId, def.id);
      const alert = scanFact?.payload.alerts[id];
      if (!alert) throw new Error(`alert ${id} is not in this run's scan`);
      const content = fs.readFileSync(path.join(ctx.root, alert.file), 'utf8');
      const inline = content.length <= 120_000;
      const r = await askLLM<Triage>(ctx, {
        name: `${triageId}/${subject}`,
        prompt: triagePrompt(def, scanFact.payload.tool, alert, inline ? content : null),
        schema: TRIAGE_SCHEMA,
        tools: def.tools === 'read' || !inline ? 'read' : 'none',
        maxUsd: def.maxUsd,
        provided: [alert.file],
        // The verdict is about this alert: a new rule text or message asks again.
        deps: [sliceDep(facts, scanId, def.id, `alerts.${id}`)],
        citations: (a) => a.evidence ?? [],
      });
      return { ...r, payload: { ...r.payload, untrusted: r.untrusted } };
    },
  };
  return {
    id: def.id,
    description: def.description,
    appliesTo: applies,
    extractors: [scanner, triage],
    evaluate(targets, facts) {
      const scanFact = facts.get<ScanFact>(scanId, def.id);
      const tool = scanFact?.payload.tool || 'scanner';
      const findings: Finding[] = [];
      const measurements: Measurement[] = [];
      const inputs: TargetInputs[] = [];
      for (const t of targets) {
        const alerts = alertsIn(facts, t.id);
        let fresh = scanFact?.fresh ?? true;
        const count = { alerts: alerts.length, real: 0, uncertain: 0, dismissed: 0, untriaged: 0 };
        for (const [id, a] of alerts) {
          const tf = facts.get<TriageFact>(triageId, `${t.id}#${id}`);
          if (tf && !tf.fresh) fresh = false;
          const v = tf?.payload;
          if (v?.verdict === 'false-positive') {
            count.dismissed++;
            continue;
          }
          if (!v) count.untriaged++;
          else if (v.verdict === 'real') count.real++;
          else count.uncertain++;
          const untrusted = new Set(v?.untrusted ?? []);
          const cites = [`${t.id}:${a.line}`, ...(v?.evidence ?? [])];
          findings.push({
            check: def.id,
            target: t.id,
            locus: '',
            rule: slug(a.rule),
            discriminator: id.slice(0, 10) + (id.includes('-') ? id.slice(id.indexOf('-')) : ''),
            confirmed: v?.verdict === 'real' && (tf?.status === 'ok' || !v.evidence.some((c) => untrusted.has(c))),
            fresh: (scanFact?.fresh ?? true) && (tf?.fresh ?? true),
            severity: v?.verdict === 'real' ? v.severity : a.severity,
            message: v
              ? `${v.verdict === 'uncertain' ? 'uncertain: ' : ''}${v.reason}`
              : `not triaged: ${firstSentence(a.message || a.ruleText || a.rule)}`,
            detail: {
              tool,
              rule: a.rule,
              line: a.line,
              scanner: a.message,
              verdict: v?.verdict ?? 'not triaged',
              untrusted: cites.filter((c) => untrusted.has(c)),
            },
            evidence: [...(scanFact ? [scanFact.key] : []), ...(tf ? [tf.key] : []), ...new Set(cites)],
            fixHint: v?.fix || null,
          });
        }
        inputs.push({ check: def.id, target: t.id, fresh, missing: scanFact ? [] : [scanId] });
        if (alerts.length)
          for (const [k, n] of Object.entries(count))
            measurements.push({ check: def.id, target: t.id, metric: `scanner.${k}`, value: n, window: '', source: tool });
      }
      return { findings, measurements, inputs };
    },
  };
}
