import { findingLocation, type RunStats } from './output.ts';
import type { CheckSummary, ReportData } from './report.ts';
import type { Check, RecordedFinding } from './types.ts';
import { humanTime, type Ui } from './ui.ts';

/**
 * The run's report for a person at a terminal: a line per check, one finding per two lines
 * (severity, file:line, check; then the reason), a summary box and what to do next. The markdown
 * report is for files and pipes; this is only drawn on a terminal.
 */

const SEV_RANK = { high: 0, medium: 1, low: 2 } as const;
const rank = (f: RecordedFinding) => (f.severity ? SEV_RANK[f.severity] : 3);

export interface TerminalOptions {
  root: string;
  prefix?: string;
  elapsedMs?: number;
  /** Findings shown before "and N more". */
  max?: number;
}

export function renderTerminal(
  data: ReportData,
  _checks: Pick<Check, 'id' | 'description'>[],
  ui: Ui,
  o: TerminalOptions,
): string {
  const L: string[] = [];
  const g = ui.g;
  const open = data.findings
    .filter((f) => f.state === 'open')
    .sort((a, b) => rank(a) - rank(b) || (a.id < b.id ? -1 : 1));
  const stats = data.run.params.stats as RunStats | undefined;
  const nameW = Math.max(8, ...data.checks.map((c) => c.check.length));

  const status = (c: CheckSummary): string => {
    const name = c.check.padEnd(nameW);
    if (c.open === 0 && c.unknown === 0)
      return ui.ok(`${name}  ${ui.s(`${c.pass} of ${c.targets} targets pass`, 'gray')}`);
    if (c.open === 0) return ui.warn(`${name}  ${ui.s(`${c.unknown} unknown, ${c.pass} pass`, 'gray')}`);
    const n = `${c.open} open${c.newOpen ? `, ${c.newOpen} new` : ''}`;
    return ui.bad(`${name}  ${ui.s(n, 'red')}${ui.s(` · ${c.pass} of ${c.targets} targets pass`, 'gray')}`);
  };
  L.push(ui.s('Checks', 'bold'));
  for (const c of data.checks) L.push(`  ${status(c)}`);

  if (open.length) {
    const max = o.max ?? 15;
    L.push('', ui.s('Findings', 'bold'));
    const sev = (f: RecordedFinding) => {
      const t = (f.severity ?? 'info').toUpperCase().padEnd(6);
      return ui.s(`${g.dot} ${t}`, f.severity === 'high' ? 'red' : f.severity === 'medium' ? 'yellow' : 'blue', 'bold');
    };
    for (const f of open.slice(0, max)) {
      const loc = findingLocation(f, o.root, o.prefix);
      const where = loc ? `${loc.file}:${loc.line}` : f.target;
      const tags = [f.isNew ? 'new' : '', f.confirmed ? '' : 'unconfirmed', f.fresh ? '' : 'stale']
        .filter(Boolean)
        .join(', ');
      L.push(`  ${sev(f)} ${ui.s(where, 'cyan')}  ${ui.s(f.check + (tags ? ` (${tags})` : ''), 'gray')}`);
      const first = f.message.split(/(?<=[.!?])\s|\n/)[0]!;
      L.push(`           ${ui.clip(first, ui.columns - 13)}`);
      if (f.fixHint) L.push(`           ${ui.s(`${g.arrow} ${ui.clip(f.fixHint, ui.columns - 16)}`, 'gray')}`);
    }
    if (open.length > max)
      L.push(`  ${ui.s(`… and ${open.length - max} more (npx factlock report --format html -o factlock.html)`, 'gray')}`);
  }

  const count = (s: 'high' | 'medium' | 'low') => open.filter((f) => f.severity === s).length;
  const resolved = data.findings.filter((f) => f.state === 'resolved').length;
  const targets = stats?.targets ?? data.checks.reduce((n, c) => Math.max(n, c.targets), 0);
  const rows = [
    open.length
      ? `${ui.s(String(open.length), 'bold', 'red')} open  ${ui.s(`(${count('high')} high, ${count('medium')} medium, ${count('low')} low)`, 'gray')}  ${open.filter((f) => f.isNew).length} new, ${resolved} fixed`
      : `${ui.s('0', 'bold', 'green')} open findings${resolved ? `  ${ui.s(`(${resolved} fixed)`, 'gray')}` : ''}`,
    `${targets} targets${stats ? `  ${g.sep}  ${stats.llmCalls} LLM ${stats.llmCalls === 1 ? 'call' : 'calls'}, ${stats.llmReused} reused` : ''}`,
    [
      o.elapsedMs !== undefined ? `time ${humanTime(o.elapsedMs)}` : '',
      `cost $${data.run.llmCostUsd.toFixed(2)}`,
      stats && stats.avoidedUsd > 0 ? ui.s(`$${stats.avoidedUsd.toFixed(2)} saved by reuse`, 'green') : '',
    ]
      .filter(Boolean)
      .join(`  ${g.sep}  `),
  ];
  if (stats?.failed) rows.push(ui.warn(`${stats.failed} extraction${stats.failed === 1 ? '' : 's'} failed (older results kept)`));
  if (stats?.notAsked) rows.push(ui.warn(`${stats.notAsked} not asked: out of budget or no credential`));
  L.push('', ui.box(`Run ${data.run.id}`, rows));

  const next: string[] = open.length
    ? [
        `npx factlock explain '${open[0]!.id}'   ${ui.s('the evidence behind a finding', 'gray')}`,
        `npx factlock report --format html -o factlock.html   ${ui.s('a page you can share', 'gray')}`,
        `npx factlock baseline   ${ui.s("accept today's findings as existing debt", 'gray')}`,
      ]
    : [
        `npx factlock init --github   ${ui.s('check every pull request', 'gray')}`,
        `npx factlock checks   ${ui.s('see what is covered', 'gray')}`,
      ];
  L.push('', ui.s('What next', 'bold'), ...next.map((n) => `  ${ui.s(g.arrow, 'cyan')} ${n}`));
  return L.join('\n');
}
