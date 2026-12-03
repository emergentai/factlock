import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Check, Target } from './types.ts';

export interface Config {
  /** Project root; file deps are relative to it. Default: the config file's directory. */
  root?: string;
  /** Lists the targets. Called once per run. */
  targets: Target[] | ((env: { root: string }) => Target[] | Promise<Target[]>);
  checks: Check[];
  /** Store directory. Default `.factlock` under the root (or `FACTLOCK_HOME`). */
  store?: string;
  /** Waivers file. Default `factlock.waivers.json` under the root. */
  waivers?: string;
  /** Baseline file. Default `factlock.baseline.json` under the root. */
  baseline?: string;
  /** Default LLM spend cap per run, in USD. Default 5. */
  budgetUsd?: number;
  /** Default parallel LLM workers. Default 4. */
  concurrency?: number;
  /** Model for LLM workers. Default `FACTLOCK_MODEL` or `claude-sonnet-5-5`. */
  model?: string;
  /** Passed to extractors and checks as `ctx.options`; `--option key=value` adds to it. */
  options?: Record<string, string>;
}

/** Identity function that gives your config file type checking. */
export const defineConfig = (config: Config): Config => config;

export interface ResolvedConfig extends Required<Omit<Config, 'model' | 'options' | 'targets'>> {
  model: string | undefined;
  options: Record<string, string>;
  targets: Config['targets'];
  file: string;
}

export const CONFIG_NAMES = [
  'factlock.config.ts',
  'factlock.config.mts',
  'factlock.config.js',
  'factlock.config.mjs',
];

/** Finds the config file: `explicit`, or the first CONFIG_NAMES in `cwd` or one of its parents. */
export function findConfig(cwd: string, explicit?: string): string {
  if (explicit) {
    const file = path.resolve(cwd, explicit);
    if (!fs.existsSync(file)) throw new Error(`config not found: ${file}`);
    return file;
  }
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    for (const name of CONFIG_NAMES) {
      const file = path.join(dir, name);
      if (fs.existsSync(file)) return file;
    }
    if (path.dirname(dir) === dir) break;
  }
  throw new Error(
    `no factlock config found in ${cwd} or its parents (looked for ${CONFIG_NAMES.join(', ')}). Run \`factlock init\` to create one.`,
  );
}

/** Imports a config file. TypeScript configs rely on Node's built-in type stripping (Node 22.18+). */
export async function loadConfig(file: string): Promise<ResolvedConfig> {
  const mod = (await import(pathToFileURL(file).href)) as { default?: Config };
  const c = mod.default;
  if (!c || typeof c !== 'object')
    throw new Error(`${file} must have a default export (use defineConfig)`);
  if (!Array.isArray(c.checks) || c.checks.length === 0)
    throw new Error(`${file}: "checks" must list at least one check`);
  if (!c.targets) throw new Error(`${file}: "targets" is required`);
  const root = path.resolve(path.dirname(file), c.root ?? '.');
  const at = (p: string) => path.resolve(root, p);
  return {
    file,
    root,
    targets: c.targets,
    checks: c.checks,
    store: process.env.FACTLOCK_HOME
      ? path.resolve(process.env.FACTLOCK_HOME)
      : at(c.store ?? '.factlock'),
    waivers: at(c.waivers ?? 'factlock.waivers.json'),
    baseline: at(c.baseline ?? 'factlock.baseline.json'),
    budgetUsd: c.budgetUsd ?? 5,
    concurrency: c.concurrency ?? 4,
    model: c.model,
    options: c.options ?? {},
  };
}

export async function resolveTargets(c: ResolvedConfig): Promise<Target[]> {
  return typeof c.targets === 'function' ? await c.targets({ root: c.root }) : c.targets;
}
