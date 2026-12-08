// Predicts a replay's LLM calls from git history alone: no model calls, no cost.
//
//   node plan.mjs <project> [N=40]
//
// The replayed check reviews a file again exactly when its content changes (its only input is
// the file), so the calls factlock makes at each commit are the reviewed files whose git blob
// differs from the previous commit's, plus new files. A full review calls once per file. Lines
// sent stand in for input tokens, so their ratio estimates the cost saving before paying for it.
// The real replay (replay.mjs) checks the prediction: for jq it predicts the measured 49 calls.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { project } from './projects.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const P = project(process.argv[2]);
const N = Number(process.argv[3] ?? 40);
const REPO = path.join(HERE, 'data', P.name);
const OUT = path.join(HERE, 'results', P.name);
const git = (...a) =>
  execFileSync('git', a, { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();

if (!fs.existsSync(REPO)) {
  fs.mkdirSync(path.dirname(REPO), { recursive: true });
  execFileSync('git', ['clone', '-q', P.url, REPO]);
}
const head = process.env.REV ?? P.rev;
const commits = git('rev-list', '--reverse', ...(P.firstParent ? ['--first-parent'] : []), `-${N}`, head, '--', ...P.paths).split('\n');

const linesOf = new Map();
const lines = (blob) => {
  if (!linesOf.has(blob)) linesOf.set(blob, git('cat-file', '-p', blob).split('\n').length);
  return linesOf.get(blob);
};
/** Reviewed files at a commit, as path → blob id. */
const tree = (sha) =>
  new Map(
    git('ls-tree', '-r', sha)
      .split('\n')
      .map((l) => /^\d+ blob (\w+)\t(.+)$/.exec(l))
      .filter((m) => m && P.reviewed(m[2]))
      .map((m) => [m[2], m[1]]),
  );

const rows = [];
let prev = null;
for (const [i, sha] of commits.entries()) {
  const files = tree(sha);
  const changed = [...files].filter(([f, blob]) => !prev || prev.get(f) !== blob);
  rows.push({
    i,
    sha: sha.slice(0, 10),
    date: git('log', '-1', '--format=%cs', sha),
    subject: git('log', '-1', '--format=%s', sha),
    files: files.size,
    calls: changed.length,
    lines: [...files.values()].reduce((s, b) => s + lines(b), 0),
    linesSent: changed.reduce((s, [, b]) => s + lines(b), 0),
    changed: changed.map(([f]) => f),
  });
  prev = files;
}

const after = rows.slice(1);
const sum = (k) => after.reduce((s, r) => s + r[k], 0);
const full = { calls: sum('files'), linesSent: sum('lines') };
const factlock = { calls: sum('calls'), linesSent: sum('linesSent') };
const summary = {
  project: P.name,
  head,
  window: { from: rows[0].date, to: rows.at(-1).date, commits: rows.length },
  coldRun: { files: rows[0].files, lines: rows[0].lines },
  replayedCommits: after.length,
  fullReviewEveryCommit: full,
  factlock,
  predictedSavings: {
    llmCalls: +(1 - factlock.calls / full.calls).toFixed(3),
    linesSent: +(1 - factlock.linesSent / full.linesSent).toFixed(3),
  },
};
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'plan.json'), `${JSON.stringify({ ...summary, rows }, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 2));
