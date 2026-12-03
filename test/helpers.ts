import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execute, type RunOptions } from '../src/runner.ts';
import { Store } from '../src/store.ts';
import type { Check, Target } from '../src/types.ts';

export function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `factlock-${prefix}-`));
}

export const target = (id: string, kind = 'file', meta?: Record<string, unknown>): Target => ({
  id,
  kind,
  ...(meta ? { meta } : {}),
});

export async function harness() {
  const store = await Store.open(tmpDir('store'));
  const root = tmpDir('root');
  return {
    store,
    root,
    run: (checks: Check[], targets: Target[], o: Partial<RunOptions> = {}) =>
      execute(store, root, {
        checks,
        targets,
        budgetUsd: 10,
        concurrency: 2,
        commit: 'abc',
        today: '2026-10-30',
        ...o,
      }),
  };
}
