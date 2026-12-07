// factlock replaying a real project's history: a security review of every reviewed source file,
// commit by commit. The project comes from FACTLOCK_BENCH (default jq); see projects.mjs and
// BENCHMARKS.md.
import { execFileSync } from 'node:child_process';
import { defineConfig } from 'factlock';
import { project } from './projects.mjs';
import { security } from './security.ts';

const p = project();

export default defineConfig({
  root: `data/${p.name}`,
  // One store per project, under bench/replay/.factlock/.
  store: `../../.factlock/${p.name}`,
  targets: ({ root }) =>
    execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter(p.reviewed)
      .sort()
      .map((id) => ({ id, kind: 'source-file' })),
  checks: [security],
  options: { language: p.language },
  budgetUsd: 10,
  concurrency: 8,
  model: process.env.FACTLOCK_MODEL,
});
