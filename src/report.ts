import fs from 'node:fs';
import path from 'node:path';
import type { RunRow, Store } from './store.ts';
import type { Check, RecordedFinding, TargetResult } from './types.ts';
import { findingDisplay } from './util.ts';

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const;
const sevRank = (f: RecordedFinding) =>
  f.severity ? SEVERITY_ORDER[f.severity] : 3;

/** Markdown-safe table cell. */
const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

export interface CheckSummary {
  check: string;
  targets: number;
  pass: number;
  fail: number;
  /** Failures none of whose open findings is confirmed. */
  unconfirmed: number;
  unknown: number;
  stale: number;
  waived: number;
  notApplicable: number;
  open: number;
  newOpen: number;
  resolved: number;
  baselined: number;
}

export function summarize(
  check: string,
  results: TargetResult[],
  findings: RecordedFinding[],
  runId: string,
): CheckSummary {
  const rs = results.filter((r) => r.check === check);
  const fs_ = findings.filter((f) => f.check === check);
  const open = fs_.filter((f) => f.state === 'open');
  return {
    check,
    targets: rs.filter((r) => r.status !== 'n/a').length,
    pass: rs.filter((r) => r.status === 'pass' && r.reason !== 'waived').length,
    fail: rs.filter((r) => r.status === 'fail' && r.confirmed).length,
    unconfirmed: rs.filter((r) => r.status === 'fail' && !r.confirmed).length,
    unknown: rs.filter((r) => r.status === 'unknown').length,
    stale: rs.filter((r) => !r.fresh).length,
    waived: rs.filter((r) => r.reason === 'waived').length,
    notApplicable: rs.filter((r) => r.status === 'n/a').length,
    open: open.length,
    newOpen: open.filter((f) => f.since === runId).length,
    resolved: fs_.filter((f) => f.state === 'resolved').length,
    baselined: fs_.filter((f) => f.state === 'baselined').length,
  };
}

export interface ReportData {
  run: RunRow;
  checks: CheckSummary[];
  results: TargetResult[];
  findings: (RecordedFinding & { id: string; isNew: boolean })[];
  measurements: ReturnType<Store['measurements']>;
}

export function reportData(store: Store, runId: string): ReportData {
  const run = store.run(runId);
  if (!run) throw new Error(`no run ${runId}`);
  const results = store.results(runId);
  const findings = store.findings(runId);
  return {
    run,
    checks: run.checks.map((c) => summarize(c, results, findings, runId)),
    results,
    findings: findings.map((f) => ({
      ...f,
      id: findingDisplay(f),
      isNew: f.state === 'open' && f.since === runId,
    })),
    measurements: store.measurements(runId),
  };
}

/** The run as markdown: readable in a terminal, pasteable into a PR comment. */
export function renderReport(
  data: ReportData,
  checks: Pick<Check, 'id' | 'description'>[] = [],
): string {
  const { run } = data;
  const L: string[] = [];
  const desc = new Map(checks.map((c) => [c.id, c.description]));
  L.push(`# factlock report`, '');
  L.push(
    `Run \`${run.id}\`${run.commit ? ` · commit \`${run.commit.slice(0, 10)}\`${run.dirty ? ' (uncommitted changes)' : ''}` : ''} · ${run.status}${run.llmCostUsd > 0 ? ` · LLM $${run.llmCostUsd.toFixed(2)}` : ''}`,
    '',
  );
  L.push(
    '| Check | Targets | Pass | Fail | Unconfirmed | Unknown | Stale | Waived | Open findings | New | Resolved | Baselined |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  );
  for (const c of data.checks)
    L.push(
      `| ${c.check} | ${c.targets} | ${c.pass} | ${c.fail} | ${c.unconfirmed} | ${c.unknown} | ${c.stale} | ${c.waived} | ${c.open} | ${c.newOpen} | ${c.resolved} | ${c.baselined} |`,
    );
  L.push('');

  for (const c of data.checks) {
    const mine = data.findings.filter((f) => f.check === c.check);
    const open = mine
      .filter((f) => f.state === 'open')
      .sort((a, b) => sevRank(a) - sevRank(b) || (a.id < b.id ? -1 : 1));
    const resolved = mine.filter((f) => f.state === 'resolved');
    const d = desc.get(c.check);
    L.push(`## ${c.check}${d ? ` — ${d}` : ''}`, '');
    if (!open.length) L.push('No open findings.', '');
    else {
      for (const f of open) {
        const notes = [
          f.isNew ? 'new' : `open since ${f.since}`,
          f.confirmed ? '' : 'unconfirmed',
          f.fresh ? '' : 'stale',
        ]
          .filter(Boolean)
          .join(', ');
        L.push(`- **${f.severity ?? 'finding'}** \`${f.id}\` (${notes})`);
        L.push(`  ${f.message.replace(/\n/g, ' ')}`);
        if (f.fixHint) L.push(`  Fix: ${f.fixHint.replace(/\n/g, ' ')}`);
      }
      L.push('');
    }
    if (resolved.length) {
      L.push(`Resolved since the previous run (${resolved.length}):`, '');
      for (const f of resolved)
        L.push(`- \`${f.id}\`${f.supersededBy ? ` → superseded by \`${f.supersededBy}\`` : ''}`);
      L.push('');
    }
    const scanner = scannerTotals(data.measurements, c.check);
    if (scanner) L.push(scanner, '');
    const ms = data.measurements.filter((m) => m.check === c.check && !m.metric.startsWith('scanner.'));
    if (ms.length) {
      L.push('| Target | Metric | Value | Window |', '|---|---|---:|---|');
      for (const m of ms)
        L.push(`| ${cell(m.target)} | ${m.metric} | ${m.value} | ${m.window} |`);
      L.push('');
    }
  }
  L.push(
    'Run `factlock explain \'<finding>\'` for the evidence behind a finding.',
  );
  return L.join('\n');
}

/**
 * One line for a scanner check: what the scanner reported and what triage made of it, e.g.
 * "Semgrep OSS: 12 alerts, 9 dismissed as false positives, 2 real, 1 uncertain."
 */
export function scannerTotals(ms: ReportData['measurements'], check: string): string | null {
  const mine = ms.filter((m) => m.check === check && m.metric.startsWith('scanner.'));
  if (!mine.length) return null;
  const sum = (k: string) => mine.filter((m) => m.metric === `scanner.${k}`).reduce((a, m) => a + m.value, 0);
  const parts = [
    `${sum('alerts')} alerts`,
    `${sum('dismissed')} dismissed as false positives`,
    `${sum('real')} real`,
    sum('uncertain') ? `${sum('uncertain')} uncertain` : '',
    sum('untriaged') ? `${sum('untriaged')} not triaged` : '',
  ].filter(Boolean);
  return `${mine[0]!.source}: ${parts.join(', ')}.`;
}

// ---------------------------------------------------------------- explain

const BLOB = /^[0-9a-f]{64}$/;

/** One finding with its evidence chain: the Facts behind it and the cited lines. */
export function renderExplain(
  store: Store,
  root: string,
  runId: string,
  identity: string,
): string {
  const f = store.findings(runId).find((x) => findingDisplay(x) === identity);
  if (!f) throw new Error(`${identity} is not in run ${runId}`);
  const L: string[] = [`# ${identity}`, ''];
  L.push(
    `- State: ${f.state}${f.confirmed ? '' : ' (unconfirmed)'}${f.fresh ? '' : ' (stale)'}`,
    `- Severity: ${f.severity ?? '–'}`,
    `- Message: ${f.message}`,
    `- First seen: run ${f.since}`,
  );
  if (f.fixHint) L.push(`- Fix: ${f.fixHint}`);
  if (f.supersededBy) L.push(`- Superseded by: \`${f.supersededBy}\``);
  L.push('');
  if (f.detail != null)
    L.push('## Detail', '', '```json', JSON.stringify(f.detail, null, 2), '```', '');
  if (f.evidence.length) L.push('## Evidence', '');
  for (const e of f.evidence) {
    if (BLOB.test(e)) {
      const meta = store.factByBlob(e);
      if (!meta) {
        L.push(`- Fact \`${e.slice(0, 12)}\` (no longer stored)`);
        continue;
      }
      L.push(
        `- Fact \`${e.slice(0, 12)}\`: ${meta.extractor} v${meta.version} for \`${meta.subject}\` · ${meta.producer}${meta.model ? ` (${meta.model})` : ''} · ${meta.status}${meta.costUsd ? ` · $${meta.costUsd.toFixed(3)}` : ''}`,
      );
      const files = meta.deps.filter((d) => d.type === 'file').map((d) => d.ref);
      if (files.length) L.push(`  - read: ${files.join(', ')}`);
      const slices = meta.deps.filter((d) => d.type !== 'file').map((d) => d.ref);
      if (slices.length) L.push(`  - built on: ${slices.join(', ')}`);
      let payload = '';
      try {
        payload = JSON.stringify(store.readBlob(e), null, 2);
      } catch {}
      if (payload) {
        const lines = payload.split('\n');
        L.push(
          '',
          '  ```json',
          ...lines.slice(0, 40).map((l) => `  ${l}`),
          ...(lines.length > 40 ? [`  … ${lines.length - 40} more lines`] : []),
          '  ```',
          '',
        );
      }
      continue;
    }
    L.push(`- ${e}`);
    const snippet = citeSnippet(root, e);
    if (snippet) L.push('', '  ```', ...snippet.map((l) => `  ${l}`), '  ```', '');
  }
  return L.join('\n');
}

/** The cited lines of a `path:line` or `path:a-b` citation, at most 12. */
function citeSnippet(root: string, citation: string): string[] | null {
  const m = /^([^:()\s]+):(\d+)(?:-(\d+))?/.exec(citation);
  if (!m) return null;
  const file = path.join(root, m[1]!);
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const a = Number(m[2]);
  const b = Math.min(Number(m[3] ?? m[2]), a + 11);
  return lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(4)}  ${l}`);
}
