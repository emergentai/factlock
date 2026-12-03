// factlock replaying a real project's history: the CASTLE security review (same prompt and
// extractors as bench/castle) over every C source file of jq, commit by commit.
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'factlock';
import { security } from '../castle/factlock.config.ts';

// Generated (bison/flex) and vendored files are not reviewed.
const SKIP = new Set(['src/parser.c', 'src/lexer.c', 'src/jv_dtoa.c']);

export default defineConfig({
  root: 'data/jq',
  store: '../../.factlock',
  targets: ({ root }) =>
    fs
      .readdirSync(path.join(root, 'src'))
      .filter((f) => f.endsWith('.c'))
      .map((f) => `src/${f}`)
      .filter((f) => !SKIP.has(f))
      .sort()
      .map((id) => ({ id, kind: 'c-file' })),
  checks: [security],
  budgetUsd: 10,
  concurrency: 8,
  model: process.env.FACTLOCK_MODEL,
});
