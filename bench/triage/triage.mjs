// Runs the semgrep template (Semgrep p/default, each alert triaged by the model) on a real
// project twice: at an older commit, then at a newer one with the store from the first run,
// the way CI with a cached store would. Records every alert's verdict, so they can be checked by
// hand, and how many alerts the second run had to triage again.
//
//   node triage.mjs <owner/repo> <older-rev> <newer-rev>
//   node triage.mjs report
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../../dist/index.js';
import { TEMPLATES } from '../../dist/templates.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const RESULTS = path.join(HERE, 'results');
const CLI = path.join(HERE, '../../dist/cli.js');

async function verdicts(dir) {
  const store = await Store.open(path.join(dir, '.factlock'));
  try {
    const scan = store.readBlob(store.latestBlob('scan-semgrep', 'semgrep'));
    return Object.entries(scan.alerts).map(([id, a]) => {
      const t = store.latestBlob('triage-semgrep', `${a.file}#${id}`);
      const v = t ? store.readBlob(t) : null;
      return { file: a.file, line: a.line, rule: a.rule.split('.').pop(), verdict: v?.verdict ?? 'not triaged', reason: v?.reason ?? '' };
    });
  } finally {
    store.close();
  }
}

function factlock(dir) {
  const r = spawnSync(process.execPath, [CLI, 'run', '--fail-on', 'none', '--json', '--budget-usd', '20'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(r.stderr);
  const d = JSON.parse(r.stdout);
  const sum = (k) => d.measurements.filter((m) => m.metric === `scanner.${k}`).reduce((a, m) => a + m.value, 0);
  return {
    commit: d.run.commit,
    costUsd: d.run.llmCostUsd,
    llmCalls: d.run.params.stats.llmCalls,
    reused: d.run.params.stats.llmReused,
    alerts: sum('alerts'),
    real: sum('real'),
    uncertain: sum('uncertain'),
    dismissed: sum('dismissed'),
    untriaged: sum('untriaged'),
  };
}

async function run(repo, older, newer) {
  const name = repo.split('/')[1];
  const dir = path.join(HERE, 'data', name);
  if (!fs.existsSync(dir)) execFileSync('git', ['clone', '-q', `https://github.com/${repo}`, dir]);
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' }).trim();
  fs.rmSync(path.join(dir, '.factlock'), { recursive: true, force: true });
  git('checkout', '-q', '--force', older);
  fs.mkdirSync(path.join(dir, 'factlock'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'factlock', 'semgrep.md'), TEMPLATES.semgrep.body);
  const first = factlock(dir);
  const firstVerdicts = await verdicts(dir);
  git('checkout', '-q', '--force', newer);
  const commits = Number(git('rev-list', '--count', `${older}..${newer}`));
  const second = factlock(dir);
  const out = { repo, older, newer, commits, first, second, verdicts: firstVerdicts, after: await verdicts(dir) };
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(path.join(RESULTS, `${name}.json`), `${JSON.stringify(out, null, 2)}\n`);
  console.log(`${repo}: ${first.alerts} alerts → ${first.real} real, ${first.uncertain} uncertain, ${first.dismissed} dismissed · $${first.costUsd.toFixed(2)}, ${first.llmCalls} calls`);
  console.log(`  ${commits} commits later: ${second.alerts} alerts, ${second.llmCalls} triaged again ($${second.costUsd.toFixed(2)}), ${second.reused} verdicts reused`);
}

function report() {
  for (const f of fs.readdirSync(RESULTS).filter((x) => x.endsWith('.json'))) {
    const r = JSON.parse(fs.readFileSync(path.join(RESULTS, f), 'utf8'));
    console.log(`## ${r.repo}\n`);
    console.log(`First run: ${r.first.alerts} alerts → ${r.first.real} real, ${r.first.uncertain} uncertain, ${r.first.dismissed} dismissed ($${r.first.costUsd.toFixed(2)}, ${r.first.llmCalls} calls).`);
    console.log(`${r.commits} commits later: ${r.second.alerts} alerts, ${r.second.llmCalls} triaged again ($${r.second.costUsd.toFixed(2)}), ${r.second.reused} reused.\n`);
    console.log('| Verdict | Rule | Where | Reason |\n|---|---|---|---|');
    for (const v of r.verdicts.sort((a, b) => (a.verdict + a.file < b.verdict + b.file ? -1 : 1)))
      console.log(`| ${v.verdict} | ${v.rule} | ${v.file}:${v.line} | ${v.reason.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 220)} |`);
    console.log('');
  }
}

const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'report') report();
else if (a.length === 2) await run(cmd, a[0], a[1]);
else console.log('usage: node triage.mjs <owner/repo> <older-rev> <newer-rev> | report');
