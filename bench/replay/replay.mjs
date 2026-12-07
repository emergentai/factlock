// Replays the last N commits of a project that touch its reviewed files, running factlock at
// each one, and records what each run cost against what a from-scratch review of every file
// would have cost.
//
//   node replay.mjs <project> [N=40] && node analyze.mjs <project>
//
// Projects are listed in projects.mjs. REV overrides the commit the replay ends at.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { project } from './projects.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const P = project(process.argv[2]);
const N = Number(process.argv[3] ?? 40);
const REPO = path.join(HERE, 'data', P.name);
const OUT = path.join(HERE, 'results', P.name);
const CLI = path.join(HERE, '../../dist/cli.js');
const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8' }).trim();

if (!fs.existsSync(REPO)) {
  fs.mkdirSync(path.dirname(REPO), { recursive: true });
  execFileSync('git', ['clone', '-q', P.url, REPO]);
}
const head = process.env.REV ?? P.rev;
const commits = git('rev-list', '--reverse', ...(P.firstParent ? ['--first-parent'] : []), `-${N}`, head, '--', ...P.paths).split('\n');
fs.mkdirSync(OUT, { recursive: true });

const steps = [];
let prev = null;
for (const [i, sha] of commits.entries()) {
  git('checkout', '-q', '--detach', sha);
  const changed = prev
    ? git('diff', '--name-only', prev, sha, '--', ...P.paths).split('\n').filter((f) => f && P.reviewed(f))
    : null;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, 'run', '--fail-on', 'none', '--json'], {
    cwd: HERE,
    env: { ...process.env, FACTLOCK_BENCH: P.name },
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  const ms = Date.now() - t0;
  if (r.status !== 0) throw new Error(`run failed at ${sha}: ${r.stderr}`);
  const data = JSON.parse(r.stdout);
  // A step whose extraction failed (e.g. a provider limit) is not a measurement: stop.
  const failed = /· (\d+) failed ·/.exec(r.stderr);
  if (failed && failed[1] !== '0') throw new Error(`extraction failed at ${sha}:\n${r.stderr}`);
  const llm = Number(/extracted [^\n]*security-review (\d+)/.exec(r.stderr)?.[1] ?? 0);
  const fs_ = data.findings;
  steps.push({
    i,
    sha: sha.slice(0, 10),
    subject: git('log', '-1', '--format=%s', sha),
    targets: data.checks[0].targets,
    changedFiles: changed?.length ?? null,
    llmCalls: llm,
    costUsd: data.run.llmCostUsd,
    seconds: ms / 1000,
    open: fs_.filter((f) => f.state === 'open').length,
    new: fs_.filter((f) => f.isNew).length,
    resolved: fs_.filter((f) => f.state === 'resolved').length,
  });
  const s = steps.at(-1);
  console.log(
    `${String(i).padStart(2)} ${s.sha} files ${s.targets} changed ${s.changedFiles ?? 'all'} · LLM calls ${s.llmCalls} · $${s.costUsd.toFixed(3)} · ${s.seconds.toFixed(1)}s · open ${s.open} (+${s.new} / -${s.resolved})  ${s.subject.slice(0, 60)}`,
  );
  prev = sha;
}
git('checkout', '-q', '--detach', head);
fs.writeFileSync(path.join(OUT, 'replay.json'), `${JSON.stringify({ head, commits: steps }, null, 2)}\n`);
