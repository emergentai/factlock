import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadMarkdownChecks, MARKDOWN_DIR, markdownCheck } from './markdown.ts';
import { listFiles, matchesGlobs } from './files.ts';
import type { Check, Target } from './types.ts';

export interface Config {
  /** Project root; file deps are relative to it. Default: the config file's directory. */
  root?: string;
  /**
   * Lists the targets. Called once per run. Optional when every check is a markdown check:
   * their files are added as targets either way.
   */
  targets?: Target[] | ((env: { root: string }) => Target[] | Promise<Target[]>);
  /** Your TypeScript checks. Markdown checks in `checksDir` are added to them. */
  checks?: Check[];
  /** Directory of markdown checks, relative to the root. Default `factlock`. */
  checksDir?: string;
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
  /** LLM backend: `claude-code` (default), `anthropic` or `openai`. Default `FACTLOCK_BACKEND`. */
  backend?: 'claude-code' | 'anthropic' | 'openai';
  /** Passed to extractors and checks as `ctx.options`; `--option key=value` adds to it. */
  options?: Record<string, string>;
}

/** Identity function that gives your config file type checking. */
export const defineConfig = (config: Config): Config => config;

export interface ResolvedConfig
  extends Required<Omit<Config, 'model' | 'options' | 'targets' | 'backend' | 'checks'>> {
  model: string | undefined;
  backend: string | undefined;
  options: Record<string, string>;
  targets: Config['targets'];
  checks: Check[];
  /** The checks that came from markdown files, by id, with their files. */
  markdown: { id: string; file: string; files: string[]; exclude: string[] }[];
  /** The config file, or the markdown checks directory when there is no config file. */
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
    // No config file: a directory of markdown checks is enough.
    const md = path.join(dir, MARKDOWN_DIR);
    if (fs.existsSync(md) && fs.statSync(md).isDirectory() && hasMarkdown(md)) return md;
    if (path.dirname(dir) === dir) break;
  }
  throw new Error(
    `no factlock checks found in ${cwd} or its parents (looked for ${CONFIG_NAMES.join(', ')} and ${MARKDOWN_DIR}/*.md). Run \`factlock init\` to create some.`,
  );
}

const hasMarkdown = (dir: string) =>
  fs.readdirSync(dir).some((f) => f.toLowerCase().endsWith('.md') && f.toLowerCase() !== 'readme.md');

/**
 * Imports a config file, or builds a config from a directory of markdown checks. TypeScript
 * configs rely on Node's built-in type stripping (Node 22.18+).
 */
export async function loadConfig(file: string): Promise<ResolvedConfig> {
  let c: Config;
  let base: string;
  if (fs.statSync(file).isDirectory()) {
    c = { checksDir: path.basename(file) };
    base = path.dirname(file);
  } else {
    const mod = (await import(pathToFileURL(file).href)) as { default?: Config };
    if (!mod.default || typeof mod.default !== 'object')
      throw new Error(`${file} must have a default export (use defineConfig)`);
    c = mod.default;
    base = path.dirname(file);
  }
  const root = path.resolve(base, c.root ?? '.');
  const defs = loadMarkdownChecks(root, c.checksDir ?? MARKDOWN_DIR);
  const checks = [...(c.checks ?? []), ...defs.map((d) => markdownCheck(d, root))];
  if (!checks.length)
    throw new Error(`${file}: no checks: list some in "checks" or add ${c.checksDir ?? MARKDOWN_DIR}/*.md`);
  if (c.checks?.length && !c.targets) throw new Error(`${file}: "targets" is required`);
  const at = (p: string) => path.resolve(root, p);
  return {
    file,
    root,
    targets: c.targets,
    checks,
    checksDir: c.checksDir ?? MARKDOWN_DIR,
    markdown: defs.map((d) => ({ id: d.id, file: d.file, files: d.files, exclude: d.exclude })),
    backend: c.backend,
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

/** The config's targets, plus every file a markdown check covers (as a `file` target). */
export async function resolveTargets(c: ResolvedConfig): Promise<Target[]> {
  const own =
    typeof c.targets === 'function' ? await c.targets({ root: c.root }) : (c.targets ?? []);
  if (!c.markdown.length) return own;
  const ids = new Set(own.map((t) => t.id));
  const extra = listFiles(c.root)
    .filter((f) => !ids.has(f) && c.markdown.some((m) => matchesGlobs(f, m.files, m.exclude)))
    .map((id) => ({ id, kind: 'file' }));
  return [...own, ...extra];
}
