// Turns a project's replay store and results/<project>/replay.json into the numbers in
// BENCHMARKS.md:  node analyze.mjs <project>
// The full-review baseline for a commit is what reviewing every file at that commit would cost,
// priced at each file's most recent review (cold-run prices are distorted by prompt caching).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const NAME = process.argv[2] ?? 'jq';
const OUT = path.join(HERE, 'results', NAME);
// Replays before per-project stores (jq's) kept theirs in .factlock/ itself.
const dbFile = [path.join(HERE, '.factlock', NAME, 'factlock.db'), path.join(HERE, '.factlock', 'factlock.db')].find((f) =>
  fs.existsSync(f),
);
const db = new DatabaseSync(dbFile ?? path.join(HERE, '.factlock', NAME, 'factlock.db'), { readOnly: true });
const { commits } = JSON.parse(fs.readFileSync(path.join(OUT, 'replay.json'), 'utf8'));
const runs = db.prepare('SELECT id, started_at FROM runs ORDER BY rowid').all();
const facts = db
  .prepare("SELECT subject, cost_usd, created_at FROM facts WHERE producer = 'llm' ORDER BY id")
  .all();
if (runs.length !== commits.length) throw new Error('runs and commits differ');

const rows = commits.map((c, i) => {
  const end = runs[i + 1]?.started_at ?? '9999';
  const targets = db.prepare('SELECT target FROM targets WHERE run_id = ?').all(runs[i].id).map((r) => r.target);
  const price = new Map();
  for (const f of facts) if (f.created_at < end) price.set(f.subject, f.cost_usd);
  const full = targets.reduce((s, t) => s + (price.get(t) ?? 0), 0);
  return { ...c, fullReviewUsd: full };
});
const incr = rows.slice(1);
const sum = (xs, k) => xs.reduce((s, x) => s + x[k], 0);
const out = {
  commits: rows.length,
  replayedCommits: incr.length,
  coldRun: { llmCalls: rows[0].llmCalls, costUsd: rows[0].costUsd, seconds: rows[0].seconds },
  factlock: {
    llmCalls: sum(incr, 'llmCalls'),
    costUsd: +sum(incr, 'costUsd').toFixed(2),
    seconds: +sum(incr, 'seconds').toFixed(0),
  },
  fullReviewEveryCommit: {
    llmCalls: sum(incr, 'targets'),
    costUsd: +sum(incr, 'fullReviewUsd').toFixed(2),
    seconds: +(incr.length * rows[0].seconds).toFixed(0),
  },
  findings: { new: sum(incr, 'new'), resolved: sum(incr, 'resolved'), openAtEnd: rows.at(-1).open },
};
out.savings = {
  llmCalls: +(1 - out.factlock.llmCalls / out.fullReviewEveryCommit.llmCalls).toFixed(3),
  costUsd: +(1 - out.factlock.costUsd / out.fullReviewEveryCommit.costUsd).toFixed(3),
};

// Stability: which findings appeared or disappeared at each commit, and whether their file
// changed in that commit. factlock reuses the answer for an unchanged file, so a finding on an
// unchanged file can never flap; churn on changed files is the model's own variance plus real
// fixes and regressions.
const REPO = path.join(HERE, 'data', NAME);
const changedAt = (i) =>
  new Set(
    execFileSync('git', ['diff', '--name-only', commits[i - 1].sha, commits[i].sha], { cwd: REPO, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean),
  );
const moved = db.prepare(
  "SELECT target, state, since FROM findings WHERE run_id = ? AND (state = 'resolved' OR since = ?)",
);
let onChanged = 0;
let onUnchanged = 0;
for (let i = 1; i < runs.length; i++) {
  const changed = changedAt(i);
  for (const f of moved.all(runs[i].id, runs[i].id)) (changed.has(f.target) ? onChanged++ : onUnchanged++);
}
out.stability = {
  findingChangesOnChangedFiles: onChanged,
  findingChangesOnUnchangedFiles: onUnchanged,
};

fs.writeFileSync(path.join(OUT, 'summary.json'), `${JSON.stringify({ ...out, rows }, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
