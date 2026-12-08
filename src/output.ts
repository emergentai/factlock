import fs from 'node:fs';
import path from 'node:path';
import type { ReportData } from './report.ts';
import type { Store } from './store.ts';
import type { Check, RecordedFinding, Waiver } from './types.ts';
import { findingDisplay, sha256 } from './util.ts';
import { findingWaiver } from './waivers.ts';

/**
 * Where findings meet developers: SARIF for GitHub code scanning (and every other SARIF
 * consumer), a compact pull request summary of what changed, and GitHub Actions annotations.
 */

type Shown = RecordedFinding & { id: string; isNew: boolean };

const CITE = /^([^:\s()]+):(\d+)(?:-(\d+))?/;

/** The file and line a finding points at: its first citation of an existing file, else its target. */
export function findingLocation(
  f: Pick<RecordedFinding, 'evidence' | 'target'>,
  root: string,
  /** Prepended to the file: the root's path inside the repository, for repo-relative paths. */
  prefix = '',
): { file: string; line: number; endLine?: number } | null {
  const loc = locate(f, root);
  return loc && prefix ? { ...loc, file: path.posix.join(prefix, loc.file) } : loc;
}

function locate(
  f: Pick<RecordedFinding, 'evidence' | 'target'>,
  root: string,
): { file: string; line: number; endLine?: number } | null {
  const isFile = (p: string) => {
    try {
      return fs.statSync(path.join(root, p)).isFile();
    } catch {
      return false;
    }
  };
  for (const e of f.evidence) {
    const m = CITE.exec(e);
    if (m && isFile(m[1]!))
      return { file: m[1]!, line: Math.max(1, Number(m[2])), ...(m[3] ? { endLine: Number(m[3]) } : {}) };
  }
  return isFile(f.target) ? { file: f.target, line: 1 } : null;
}

// ---------------------------------------------------------------- SARIF

const LEVEL = { high: 'error', medium: 'warning', low: 'note' } as const;

export interface SarifOptions {
  root: string;
  version: string;
  checks?: Pick<Check, 'id' | 'description'>[];
  waivers?: Waiver[];
  /** Where SARIF locations point when a finding has no file: usually the config file. */
  fallbackFile?: string;
  /** The root's path inside the repository (see `findingLocation`). */
  prefix?: string;
}

/**
 * SARIF 2.1.0. Open findings are results; waived and baselined ones are results with a
 * suppression, so code scanning shows them as dismissed rather than new. Every result carries a
 * fingerprint of its finding identity, so code scanning tracks it across commits the way
 * factlock does. Resolved findings are left out: code scanning closes an alert when its result
 * stops appearing.
 */
export function toSarif(data: ReportData, o: SarifOptions): object {
  const desc = new Map((o.checks ?? []).map((c) => [c.id, c.description ?? c.id]));
  const shown = data.findings.filter((f) => f.state !== 'resolved');
  const rules = new Map<string, object>();
  const ruleId = (f: RecordedFinding) => `${f.check}/${f.rule || 'finding'}`;
  for (const f of shown) {
    const id = ruleId(f);
    if (!rules.has(id))
      rules.set(id, {
        id,
        name: id.replace(/[^A-Za-z0-9]+/g, '_'),
        shortDescription: { text: `${desc.get(f.check) ?? f.check}: ${f.rule || 'finding'}` },
        fullDescription: { text: desc.get(f.check) ?? f.check },
        defaultConfiguration: { level: LEVEL[f.severity ?? 'medium'] },
        properties: { tags: ['factlock', f.check] },
      });
  }
  const results = shown.map((f) => {
    const loc = findingLocation(f, o.root, o.prefix);
    const where =
      loc ?? (o.fallbackFile ? { file: path.posix.join(o.prefix ?? '', o.fallbackFile), line: 1 } : null);
    const waiver = f.state === 'waived' ? findingWaiver(o.waivers ?? [], f) : undefined;
    return {
      ruleId: ruleId(f),
      level: f.confirmed ? LEVEL[f.severity ?? 'medium'] : 'note',
      message: {
        text: `${f.confirmed ? '' : '[unconfirmed: cites code the model did not read] '}${f.message}${f.fixHint ? `\nFix: ${f.fixHint}` : ''}\n(${f.id})`,
      },
      ...(where
        ? {
            locations: [
              {
                physicalLocation: {
                  artifactLocation: { uri: where.file, uriBaseId: '%SRCROOT%' },
                  region: { startLine: where.line, ...(where.endLine ? { endLine: where.endLine } : {}) },
                },
              },
            ],
          }
        : {}),
      partialFingerprints: { 'factlockFinding/v1': sha256(f.id) },
      baselineState: f.isNew ? 'new' : 'unchanged',
      ...(f.state === 'waived'
        ? {
            suppressions: [
              {
                kind: 'external',
                status: 'accepted',
                justification: waiver ? `${waiver.reason} (owner ${waiver.owner}, until ${waiver.expires})` : 'waived',
              },
            ],
          }
        : f.state === 'baselined'
          ? { suppressions: [{ kind: 'external', status: 'accepted', justification: `baselined${f.baselined ? `: ${f.baselined}` : ''}` }] }
          : {}),
      properties: {
        findingId: f.id,
        state: f.state,
        confirmed: f.confirmed,
        fresh: f.fresh,
        since: f.since,
        severity: f.severity,
      },
    };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'factlock',
            semanticVersion: o.version,
            version: o.version,
            informationUri: 'https://github.com/emergentai/factlock',
            rules: [...rules.values()],
          },
        },
        automationDetails: { id: `factlock/${data.run.id}` },
        ...(data.run.commit
          ? {
              versionControlProvenance: [
                {
                  repositoryUri:
                    process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
                      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}`
                      : 'https://localhost/local',
                  revisionId: data.run.commit,
                },
              ],
            }
          : {}),
        columnKind: 'utf16CodeUnits',
        results,
      },
    ],
  };
}

// ---------------------------------------------------------------- what changed

export interface RunStats {
  targets: number;
  reused: number;
  llmReused: number;
  llmCalls: number;
  avoidedUsd: number;
  failed: number;
  /** LLM subjects the budget never let start (out of budget, or no credential). */
  notAsked?: number;
}

export interface Changes {
  /** The run compared against, or null for "the previous run of each target". */
  baseRunId: string | null;
  new: Shown[];
  fixed: (RecordedFinding & { id: string })[];
  stillOpen: Shown[];
  waived: Shown[];
  baselined: Shown[];
  stats: RunStats | null;
  costUsd: number;
}

/** The newest run other than `runId` whose `ref` param is `ref`. */
export function baseRunFor(store: Store, runId: string, ref: string): string | null {
  return store.runs(500).find((r) => r.id !== runId && r.params.ref === ref)?.id ?? null;
}

/**
 * What a run changed. Against `baseRunId` (e.g. the latest run on the pull request's base
 * branch): new = open now and not open, waived or baselined there; fixed = open there and gone
 * now. Without one: new and resolved as recorded, i.e. relative to the previous run.
 */
export function changes(store: Store, data: ReportData, baseRunId: string | null): Changes {
  const open = data.findings.filter((f) => f.state === 'open');
  let isNew: (f: Shown) => boolean = (f) => f.isNew;
  let fixed: (RecordedFinding & { id: string })[] = data.findings.filter((f) => f.state === 'resolved');
  if (baseRunId) {
    const base = store.findings(baseRunId).map((f) => ({ ...f, id: findingDisplay(f) }));
    const known = new Set(base.filter((f) => f.state !== 'resolved').map((f) => f.id));
    const present = new Set(data.findings.filter((f) => f.state !== 'resolved').map((f) => f.id));
    const covered = new Set(store.targets(data.run.id).map((t) => t.id));
    isNew = (f) => !known.has(f.id);
    fixed = base.filter((f) => f.state === 'open' && !present.has(f.id) && covered.has(f.target));
  }
  const bySev = (a: Shown, b: Shown) =>
    sevRank(a) - sevRank(b) || Number(b.confirmed) - Number(a.confirmed) || (a.id < b.id ? -1 : 1);
  return {
    baseRunId,
    new: open.filter(isNew).sort(bySev),
    fixed,
    stillOpen: open.filter((f) => !isNew(f)).sort(bySev),
    waived: data.findings.filter((f) => f.state === 'waived'),
    baselined: data.findings.filter((f) => f.state === 'baselined'),
    stats: (data.run.params.stats as RunStats | undefined) ?? null,
    costUsd: data.run.llmCostUsd,
  };
}

const sevRank = (f: RecordedFinding) => (f.severity ? { high: 0, medium: 1, low: 2 }[f.severity] : 3);

const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/</g, '&lt;');

export const SUMMARY_MARKER = '<!-- factlock-summary -->';

/**
 * The pull request summary: what this change introduced and fixed, then what it cost and what
 * reuse saved. Markdown, for a sticky PR comment or a job summary.
 */
export function renderSummary(
  c: Changes,
  root: string,
  o: { link?: (file: string, line: number) => string; maxRows?: number; prefix?: string } = {},
): string {
  const max = o.maxRows ?? 30;
  const where = (f: RecordedFinding) => {
    const loc = findingLocation(f, root, o.prefix);
    if (!loc) return `\`${esc(f.target)}\``;
    const text = `${loc.file}:${loc.line}`;
    return o.link ? `[\`${esc(text)}\`](${o.link(loc.file, loc.line)})` : `\`${esc(text)}\``;
  };
  const L: string[] = [SUMMARY_MARKER];
  const parts = [
    `${c.new.length} new`,
    `${c.fixed.length} fixed`,
    ...(c.stillOpen.length ? [`${c.stillOpen.length} still open`] : []),
    ...(c.waived.length ? [`${c.waived.length} waived`] : []),
    ...(c.baselined.length ? [`${c.baselined.length} baselined`] : []),
  ];
  L.push(`### factlock: ${parts.join(' · ')}`, '');
  if (c.stats) {
    const s = c.stats;
    const total = s.llmCalls + s.llmReused + (s.notAsked ?? 0);
    L.push(
      `${s.targets} targets · ${s.llmCalls} LLM ${s.llmCalls === 1 ? 'call' : 'calls'} ($${c.costUsd.toFixed(2)}) · ${s.llmReused} of ${total} answers reused${s.avoidedUsd > 0 ? ` · **$${s.avoidedUsd.toFixed(2)} of LLM spend avoided**` : ''}${s.failed ? ` · ${s.failed} failed (stale results kept)` : ''}${s.notAsked ? ` · ${s.notAsked} not asked: out of budget or no credential (last results kept)` : ''}`,
      '',
    );
  }
  const table = (rows: Shown[]) => {
    const out = ['| Severity | Finding | Where |', '|---|---|---|'];
    for (const f of rows.slice(0, max))
      out.push(
        `| ${f.severity ?? '–'}${f.confirmed ? '' : ' (unconfirmed)'}${f.fresh ? '' : ' (stale)'} | **${esc(f.check)}**: ${esc(f.message.slice(0, 300))}${f.fixHint ? `<br>Fix: ${esc(f.fixHint.slice(0, 200))}` : ''} | ${where(f)} |`,
      );
    if (rows.length > max) out.push(`| | … and ${rows.length - max} more | |`);
    return out;
  };
  if (c.new.length) L.push(`**New${c.baseRunId ? ' in this change' : ''}**`, '', ...table(c.new), '');
  else L.push(`No new findings${c.baseRunId ? ' in this change' : ''}.`, '');
  if (c.fixed.length) {
    L.push(`<details><summary>Fixed (${c.fixed.length})</summary>`, '');
    for (const f of c.fixed.slice(0, max)) L.push(`- **${esc(f.check)}** ${esc(f.message.slice(0, 200))} (\`${esc(f.target)}\`)`);
    L.push('', '</details>', '');
  }
  if (c.stillOpen.length) {
    L.push(`<details><summary>Still open, not new (${c.stillOpen.length})</summary>`, '', ...table(c.stillOpen), '', '</details>', '');
  }
  if (c.waived.length || c.baselined.length) {
    L.push(`<details><summary>Waived (${c.waived.length}) and baselined (${c.baselined.length})</summary>`, '');
    for (const f of [...c.waived, ...c.baselined].slice(0, max))
      L.push(`- ${f.state}: **${esc(f.check)}** ${esc(f.message.slice(0, 160))} (\`${esc(f.target)}\`)`);
    L.push('', '</details>', '');
  }
  L.push(
    '<sub>Findings on unchanged code are reused, not re-asked, so they never flap. "Unconfirmed" means the answer cited code the model never read. Run <code>npx factlock explain \'&lt;finding&gt;\'</code> for the evidence.</sub>',
  );
  return L.join('\n');
}

// ---------------------------------------------------------------- annotations

const ANN = { high: 'error', medium: 'warning', low: 'notice' } as const;

const escData = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escProp = (s: string) => escData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** GitHub Actions workflow commands that annotate the diff, one per finding. */
export function renderAnnotations(findings: Shown[], root: string, prefix = ''): string {
  return findings
    .map((f) => {
      const loc = findingLocation(f, root, prefix);
      const level = f.confirmed ? ANN[f.severity ?? 'medium'] : 'notice';
      const props = [
        ...(loc ? [`file=${escProp(loc.file)}`, `line=${loc.line}`, ...(loc.endLine ? [`endLine=${loc.endLine}`] : [])] : []),
        `title=${escProp(`factlock ${f.check}${f.confirmed ? '' : ' (unconfirmed)'}`)}`,
      ];
      return `::${level} ${props.join(',')}::${escData(`${f.message}${f.fixHint ? `\nFix: ${f.fixHint}` : ''}\n${f.id}`)}`;
    })
    .join('\n');
}
