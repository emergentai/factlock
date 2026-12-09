import { findingLocation } from './output.ts';
import { type ReportData, scannerTotals } from './report.ts';
import type { Check } from './types.ts';

/**
 * One self-contained HTML page with every open issue a run knows about: grouped by check,
 * worst first, in plain words. No scripts, no external assets, so it opens anywhere: as a CI
 * artifact, from disk, or attached to an email.
 */

type Shown = ReportData['findings'][number];

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Escaped text with `inline code` shown as code. */
const prose = (s: string): string => esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>');

const SEV_RANK = { high: 0, medium: 1, low: 2 } as const;
const rank = (f: Shown) => (f.severity ? SEV_RANK[f.severity] : 3);
const worstFirst = (a: Shown, b: Shown) =>
  rank(a) - rank(b) ||
  Number(b.confirmed) - Number(a.confirmed) ||
  Number(b.isNew) - Number(a.isNew) ||
  (a.id < b.id ? -1 : 1);

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const money = (n: number) => `$${n.toFixed(2)}`;

export interface HtmlOptions {
  root: string;
  checks?: Pick<Check, 'id' | 'description'>[];
  /** Shown in the title, e.g. the repository name. */
  project?: string;
  version?: string;
  /** The root's path inside the repository (see `findingLocation`). */
  prefix?: string;
  /** A URL for a file and line, e.g. on GitHub. */
  link?: (file: string, line: number) => string;
}

export function renderHtml(data: ReportData, o: HtmlOptions): string {
  const { run } = data;
  const desc = new Map((o.checks ?? []).map((c) => [c.id, c.description]));
  const open = data.findings.filter((f) => f.state === 'open');
  const fixed = data.findings.filter((f) => f.state === 'resolved');
  const accepted = data.findings.filter((f) => f.state === 'waived' || f.state === 'baselined');
  const urgent = open.filter((f) => f.confirmed && f.severity === 'high').length;
  const stats = run.params.stats as { llmCalls?: number; llmReused?: number; avoidedUsd?: number } | undefined;
  const when = new Date(run.finishedAt ?? run.startedAt);
  const title = `${o.project ? `${o.project}: ` : ''}${plural(open.length, 'open issue')}`;

  const where = (f: Shown) => {
    const loc = findingLocation(f, o.root, o.prefix);
    if (!loc) return `<code>${esc(f.target)}</code>`;
    const text = esc(`${loc.file}:${loc.line}`);
    return o.link ? `<a href="${esc(o.link(loc.file, loc.line))}"><code>${text}</code></a>` : `<code>${text}</code>`;
  };

  const card = (f: Shown) => {
    const sev = f.severity ?? 'low';
    const tags = [
      `<span class="sev sev-${sev}">${sev[0]!.toUpperCase()}${sev.slice(1)}</span>`,
      f.isNew ? '<span class="tag">New</span>' : '',
      f.confirmed ? '' : '<span class="tag muted" title="The evidence did not hold up, or the scanner alert was not confirmed: check it before acting.">Not confirmed</span>',
      f.fresh ? '' : '<span class="tag muted" title="This answer could not be refreshed in this run, so it may be out of date.">May be out of date</span>',
    ].join('');
    return `<li class="issue">
<div class="tags">${tags}<span class="where">${where(f)}</span></div>
<p class="msg">${prose(f.message)}</p>
${f.fixHint ? `<p class="fix"><b>How to fix:</b> ${prose(f.fixHint)}</p>` : ''}
<p class="id">${esc(f.id)}</p>
</li>`;
  };

  const sections = data.checks
    .map((c) => ({ c, mine: open.filter((f) => f.check === c.check).sort(worstFirst) }))
    .sort((a, b) => b.mine.length - a.mine.length || (a.c.check < b.c.check ? -1 : 1))
    .map(({ c, mine }) => {
      const gone = fixed.filter((f) => f.check === c.check);
      const scanner = scannerTotals(data.measurements, c.check);
      const heading = desc.get(c.check) || c.check;
      return `<section>
<h2>${esc(heading)}</h2>
<p class="meta"><code>${esc(c.check)}</code> · ${plural(c.targets, 'item')} checked · ${mine.length ? plural(mine.length, 'open issue') : 'no open issues'}${c.newOpen ? ` · ${c.newOpen} new` : ''}</p>
${scanner ? `<p class="meta">${esc(scanner)}</p>` : ''}
${mine.length ? `<ol class="issues">${mine.map(card).join('\n')}</ol>` : '<p class="clear">Nothing to fix here.</p>'}
${gone.length ? `<details><summary>Fixed in this run (${gone.length})</summary><ul class="plain">${gone.map((f) => `<li>${esc(f.message)} <code>${esc(f.target)}</code></li>`).join('')}</ul></details>` : ''}
</section>`;
    })
    .join('\n');

  const tile = (label: string, value: string, note = '') =>
    `<div class="tile"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>${note ? `<div class="note">${esc(note)}</div>` : ''}</div>`;

  const headline = !open.length
    ? 'No open issues. Everything factlock checks passed.'
    : urgent
      ? `${plural(urgent, 'issue')} need${urgent === 1 ? 's' : ''} attention first: confirmed and high severity. They are at the top of each section.`
      : 'No confirmed high-severity issues. The list below is worst first.';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · factlock</title>
<style>
:root { color-scheme: light dark; --bg: #ffffff; --panel: #f6f6f4; --ink: #0b0b0b; --ink2: #5c5c5c; --line: rgba(11,11,11,0.10); --accent: #2a5bd7; }
@media (prefers-color-scheme: dark) { :root { --bg: #161616; --panel: #202020; --ink: #f2f2f2; --ink2: #a8a8a8; --line: rgba(255,255,255,0.10); --accent: #8fb0ff; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
header .kicker { color: var(--ink2); font-size: 14px; margin: 0 0 4px; }
h1 { font-size: 30px; line-height: 1.2; margin: 0 0 8px; }
.lede { margin: 0 0 24px; color: var(--ink2); }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin: 0 0 32px; }
.tile { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; }
.tile .label { font-size: 14px; color: var(--ink2); }
.tile .value { font-size: 28px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tile .note { font-size: 13px; color: var(--ink2); }
section { border-top: 1px solid var(--line); padding: 24px 0 8px; }
h2 { font-size: 20px; margin: 0 0 4px; }
.meta { color: var(--ink2); font-size: 14px; margin: 0 0 8px; }
.issues { list-style: none; padding: 0; margin: 16px 0; }
.issue { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 0 0 10px; }
.tags { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-size: 13px; }
.sev, .tag { border-radius: 4px; padding: 1px 8px; font-weight: 600; }
.sev-high { background: #dc3c3d; color: #ffffff; }
.sev-medium { background: #fbb315; color: #0b0b0b; }
.sev-low { background: var(--line); color: var(--ink); }
.tag { border: 1px solid var(--line); }
.tag.muted { color: var(--ink2); font-weight: 400; }
.where { margin-left: auto; }
.msg { margin: 8px 0 0; }
.fix { margin: 6px 0 0; color: var(--ink2); }
.id { margin: 6px 0 0; font: 12px ui-monospace, monospace; color: var(--ink2); overflow-wrap: anywhere; }
.clear { color: var(--ink2); }
a { color: var(--accent); }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; overflow-wrap: anywhere; }
details { margin: 8px 0 16px; }
summary { cursor: pointer; color: var(--ink2); }
.plain { padding-left: 20px; }
footer { border-top: 1px solid var(--line); margin-top: 24px; padding-top: 16px; color: var(--ink2); font-size: 14px; }
footer dt { font-weight: 600; color: var(--ink); }
footer dd { margin: 0 0 8px; }
</style>
</head>
<body>
<main>
<header>
<p class="kicker">factlock audit${o.project ? ` · ${esc(o.project)}` : ''}${run.commit ? ` · commit <code>${esc(run.commit.slice(0, 10))}</code>` : ''} · ${esc(when.toUTCString().replace(/:\d\d GMT$/, ' UTC'))}</p>
<h1>${esc(plural(open.length, 'open issue'))}</h1>
<p class="lede">${esc(headline)}</p>
</header>
<div class="tiles">
${tile('Open issues', open.length.toLocaleString('en-US'), urgent ? `${urgent} confirmed high severity` : '')}
${tile('New in this run', String(open.filter((f) => f.isNew).length))}
${tile('Fixed in this run', String(fixed.length))}
${tile('Cost of this run', money(run.llmCostUsd), stats?.avoidedUsd ? `${money(stats.avoidedUsd)} saved by reusing ${plural(stats.llmReused ?? 0, 'earlier answer')}` : '')}
</div>
${sections}
${
  accepted.length
    ? `<section><h2>Accepted for now</h2><p class="meta">Known issues someone decided not to fix yet. They don't fail the build.</p><details><summary>Show ${plural(accepted.length, 'issue')}</summary><ul class="plain">${accepted
        .map((f) => `<li>${f.state === 'waived' ? 'Waived' : 'Baselined'}: ${esc(f.message)} <code>${esc(f.target)}</code></li>`)
        .join('')}</ul></details></section>`
    : ''
}
<footer>
<dl>
<dt>Not confirmed</dt><dd>The answer cited code the model never read, or a scanner alert the model couldn't settle. Check it before acting; it doesn't fail the build.</dd>
<dt>New</dt><dd>First reported in this run.</dd>
<dt>Why the cost is low</dt><dd>factlock only asks again about files that changed. Everything else reuses the earlier answer, so the same code gets the same answer every time.</dd>
</dl>
<p>Generated by factlock${o.version ? ` ${esc(o.version)}` : ''}. Run <code>npx factlock explain '&lt;id&gt;'</code> to see the evidence behind an issue.</p>
</footer>
</main>
</body>
</html>`;
}
