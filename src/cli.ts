#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  CONFIG_NAMES,
  findConfig,
  loadConfig,
  type ResolvedConfig,
  resolveTargets,
} from './config.ts';
import { gitHead } from './git.ts';
import { ejectMarkdownCheck, loadMarkdownChecks } from './markdown.ts';
import {
  baseRunFor,
  changes,
  renderAnnotations,
  renderSummary,
  toSarif,
} from './output.ts';
import { renderHtml } from './html.ts';
import { detect, type EngineStatus, onPath } from './engine.ts';
import { ProgressBar } from './progress.ts';
import { renderTerminal } from './terminal.ts';
import { humanTime, Ui } from './ui.ts';
import { renderExplain, renderReport, type ReportData, reportData } from './report.ts';
import { DEFAULT_TEMPLATES, README, TEMPLATES, WORKFLOW } from './templates.ts';
import {
  cacheVersion,
  DEFAULT_MODEL,
  execute,
  TARGET_EXTRACTOR,
  TARGET_VERSION,
} from './runner.ts';
import { Store } from './store.ts';
import { findingDisplay, groupBy } from './util.ts';
import { loadBaseline, loadWaivers, partitionWaivers, writeBaseline } from './waivers.ts';
import { today } from './util.ts';

const VERSION = (
  JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
).version;

const HELP = `factlock ${VERSION}: audit your whole repo on every commit for the price of a diff

Usage: factlock <command> [options]

Commands:
  init                  Add starter checks (factlock/*.md) and ignore .factlock/
  run                   Check what changed, evaluate every check, record a run (default)
  report [run]          Print a recorded run (default: latest) in any --format
  explain <finding>     Print the evidence chain behind one finding
  checks                List the checks and the files they cover
  eject <check>         Turn a markdown check into an editable TypeScript check
  runs                  List recent runs
  baseline              Accept the latest run's open findings as existing debt
  import <dir>          Copy cached answers from another store (e.g. a pull request's)
  gc                    Delete cached Facts that can no longer be used

Run options:
  --checks <a,b>        Only these checks (default: all)
  --scope <ids>         Only these target ids; '*' is a wildcard (comma-separated)
  --dry-run             List what would be asked; spend nothing, record nothing
  --no-cache            Ignore stored Facts and extract everything again
  --budget-usd <n>      LLM spend cap for this run (default: config, or 5)
  --concurrency <n>     Parallel LLM workers (default: config, or 4)
  --backend <id>        claude-code (default) | anthropic | openai
  --model <id>          Model for LLM workers (default: config, FACTLOCK_MODEL, claude-sonnet-5-5)
  --ref <name>          Branch this run is on (default: GITHUB_HEAD_REF/GITHUB_REF_NAME/git)
  --extract-only <ids>  Run only these extractors and store their Facts; record no run
  --option <k=v>        Set ctx.options[k] (repeatable)
  --fail-on <level>     Exit 1 on: confirmed (default) | open | new | none
  --base-ref <name>     With --fail-on new and summaries: compare with the latest run on this branch
  --sarif <file>        Also write SARIF 2.1.0 (GitHub code scanning)
  --summary <file>      Also write the pull request summary (markdown)
  --quiet               No progress output

Report options:
  --format <f>          markdown (default) | json | sarif | summary | annotations | html
  --base-ref <name>     summary/annotations: what changed since the latest run on this branch
  -o, --output <file>   Write to a file instead of stdout

Init options:
  --template <a,b>      ${Object.keys(TEMPLATES).join(', ')} (default: ${DEFAULT_TEMPLATES.join(', ')})
  --github              Also write .github/workflows/factlock.yml
  --typescript          Write a TypeScript config (factlock.config.ts) instead

Common options:
  --config <file>       Config file (default: nearest factlock.config.* or factlock/ directory)
  --json                Same as --format json (run, report)
  --run <id>            Run id (explain)
  --keep <n>            Facts to keep per cache key (gc, default 3)
  -v, --version         Print the version
  -h, --help            Print this help
`;

const STARTER = `import { defineConfig, fileDep, hashValue, type Check, type Extractor } from 'factlock';
import fs from 'node:fs';
import path from 'node:path';

// A starter check: every TODO comment must reference an issue, like "TODO(#123)".
// Replace it with your own: see "Writing a check" in the factlock README.

interface Todos {
  todos: { line: number; text: string }[];
}

const scanTodos: Extractor<Todos> = {
  id: 'todos',
  version: '1', // bump when you change what run() computes
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (target) => [target.id],
  async run(file, _facts, ctx) {
    const text = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const todos = text
      .split('\\n')
      .map((t, i) => ({ line: i + 1, text: t.trim() }))
      .filter((l) => /\\bTODO\\b/.test(l.text));
    return { payload: { todos }, deps: [fileDep(ctx.root, file)] };
  },
};

const todoNeedsIssue: Check = {
  id: 'todo-issue',
  description: 'TODO comments reference an issue',
  extractors: [scanTodos],
  evaluate(targets, facts) {
    const findings = targets.flatMap((t) => {
      const fact = facts.get<Todos>('todos', t.id);
      return (fact?.payload.todos ?? [])
        .filter((todo) => !/TODO\\(#\\d+\\)/.test(todo.text))
        .map((todo) => ({
          check: 'todo-issue',
          target: t.id,
          locus: '',
          rule: 'todo-without-issue',
          // Identities never contain line numbers, so they survive edits above them.
          discriminator: hashValue(todo.text).slice(0, 8),
          confirmed: true,
          fresh: fact?.fresh ?? true,
          severity: 'low' as const,
          message: \`TODO without an issue reference: \${todo.text.slice(0, 80)}\`,
          evidence: [\`\${t.id}:\${todo.line}\`],
          fixHint: 'Write it as TODO(#<issue>) or remove it.',
        }));
    });
    return { findings };
  },
};

export default defineConfig({
  // Every .ts and .js file under src/. Each target id must stay stable across runs.
  targets: ({ root }) =>
    (fs.existsSync(path.join(root, 'src'))
      ? fs.readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
      : [])
      .filter((f) => /\\.(ts|js)$/.test(f))
      .map((f) => ({ id: path.posix.join('src', f.split(path.sep).join('/')), kind: 'file' })),
  checks: [todoNeedsIssue],
});
`;

class UsageError extends Error {}

const err = (msg: string) => process.stderr.write(`${msg}\n`);

const FORMATS = ['markdown', 'json', 'sarif', 'summary', 'annotations', 'html'] as const;
type Format = (typeof FORMATS)[number];

async function main(argv: string[]): Promise<number> {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      checks: { type: 'string' },
      scope: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'no-cache': { type: 'boolean', default: false },
      'budget-usd': { type: 'string' },
      concurrency: { type: 'string' },
      backend: { type: 'string' },
      model: { type: 'string' },
      ref: { type: 'string' },
      'base-ref': { type: 'string' },
      'extract-only': { type: 'string' },
      option: { type: 'string', multiple: true },
      'fail-on': { type: 'string', default: 'confirmed' },
      sarif: { type: 'string' },
      summary: { type: 'string' },
      format: { type: 'string' },
      output: { type: 'string', short: 'o' },
      template: { type: 'string' },
      github: { type: 'boolean', default: false },
      typescript: { type: 'boolean', default: false },
      quiet: { type: 'boolean', default: false },
      config: { type: 'string' },
      json: { type: 'boolean', default: false },
      run: { type: 'string' },
      keep: { type: 'string' },
      version: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (v.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const [command = 'run', ...rest] = positionals;
  if (v.help || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  if (command === 'init') return init(v);
  // On a terminal with no format asked for, `run` and `report` draw a report for people; pipes,
  // files and explicit formats get the same text as ever.
  const forPeople = !v.json && !v.format && !v.output;

  const config = await loadConfig(findConfig(process.cwd(), v.config));
  const withStore = async <T>(fn: (s: Store) => Promise<T> | T): Promise<T> => {
    const store = await Store.open(config.store);
    try {
      return await fn(store);
    } finally {
      store.close();
    }
  };
  const format = (v.json ? 'json' : (v.format ?? 'markdown')) as Format;
  if (!FORMATS.includes(format))
    throw new UsageError(`--format must be one of ${FORMATS.join(', ')} (got '${format}')`);

  switch (command) {
    case 'run':
      return withStore((store) => runCommand(store, config, v, format, forPeople));
    case 'report':
      return withStore((store) => {
        const id = rest[0] ?? store.latestRunId();
        if (!id) throw new UsageError('no runs yet: run `factlock run` first');
        const data = reportData(store, id);
        const out = new Ui(process.stdout);
        if (forPeople && out.fancy) process.stdout.write(`${renderTerminal(data, config.checks, out, { root: config.root, prefix: repoPrefix(config.root) })}\n`);
        else emit(render(store, config, data, format, v['base-ref'] as string | undefined), v.output as string | undefined);
        return 0;
      });
    case 'explain':
      return withStore((store) => {
        const identity = rest[0];
        if (!identity) throw new UsageError("usage: factlock explain '<finding id>'");
        const id = v.run ?? store.latestRunId();
        if (!id) throw new UsageError('no runs yet');
        process.stdout.write(`${renderExplain(store, config.root, id, identity)}\n`);
        return 0;
      });
    case 'checks': {
      const targets = await resolveTargets(config);
      for (const c of config.checks) {
        const n = targets.filter((t) => (c.appliesTo ? c.appliesTo(t) : true)).length;
        const md = config.markdown.find((m) => m.id === c.id);
        const llm = c.extractors.some((e) => e.producer === 'llm');
        process.stdout.write(
          `${c.id.padEnd(24)} ${String(n).padStart(5)} targets  ${llm ? 'LLM ' : 'code'}  ${md ? md.file : 'config'}  ${c.description ?? ''}\n`,
        );
      }
      return 0;
    }
    case 'eject': {
      const id = rest[0];
      if (!id) throw new UsageError('usage: factlock eject <markdown check id>');
      const def = loadMarkdownChecks(config.root, config.checksDir).find((d) => d.id === id);
      if (!def)
        throw new UsageError(`no markdown check '${id}' in ${config.checksDir}/ (known: ${config.markdown.map((m) => m.id).join(', ') || 'none'})`);
      const out = path.join(config.root, config.checksDir, `${id}.check.ts`);
      if (fs.existsSync(out)) throw new UsageError(`${path.relative(process.cwd(), out)} already exists`);
      fs.writeFileSync(out, ejectMarkdownCheck(def));
      err(
        `Wrote ${path.relative(process.cwd(), out)}. Add it to the checks (and its targets) of a factlock.config.ts, then delete ${def.file} so it does not run twice.`,
      );
      return 0;
    }
    case 'runs':
      return withStore((store) => {
        for (const r of store.runs()) {
          const st = r.params.stats as { llmCalls?: number; avoidedUsd?: number } | undefined;
          process.stdout.write(
            `${r.id}  ${r.status.padEnd(7)}  ${(r.commit ?? '-').slice(0, 10)}${r.dirty ? '*' : ' '}  ${String(r.params.ref ?? '-').padEnd(16)}  ${r.checks.join(',')}  $${r.llmCostUsd.toFixed(2)}${st ? `  ${st.llmCalls ?? 0} calls, $${(st.avoidedUsd ?? 0).toFixed(2)} avoided` : ''}\n`,
          );
        }
        return 0;
      });
    case 'baseline':
      return withStore((store) => {
        const id = store.latestRunId();
        if (!id) throw new UsageError('no runs yet: run `factlock run` first');
        const run = store.run(id);
        const scope = (run?.params.scope as string[] | undefined) ?? [];
        if (scope.length)
          err(`Warning: the latest run was scoped to ${scope.join(', ')}; the baseline only covers those targets.`);
        const n = writeBaseline(
          config.baseline,
          store.findings(id).filter((f) => f.state === 'open' || f.state === 'baselined'),
        );
        err(`Wrote ${n} findings to ${path.relative(process.cwd(), config.baseline)}. Commit it.`);
        return 0;
      });
    case 'import':
      return withStore((store) => {
        const from = rest[0];
        if (!from) throw new UsageError('usage: factlock import <store directory>');
        const r = store.importFacts(path.resolve(from));
        err(`Imported ${r.facts} cached answers from ${from} (${r.skipped} already here).`);
        return 0;
      });
    case 'gc':
      return withStore((store) => {
        const live = new Map<string, string>([[TARGET_EXTRACTOR, TARGET_VERSION]]);
        const model = (v.model as string | undefined) ?? config.model ?? process.env.FACTLOCK_MODEL ?? DEFAULT_MODEL;
        const backend = (v.backend as string | undefined) ?? config.backend ?? process.env.FACTLOCK_BACKEND;
        for (const c of config.checks)
          for (const ex of c.extractors) live.set(ex.id, cacheVersion(ex, model, backend));
        const keep = v.keep ? positiveInt('--keep', v.keep) : 3;
        const r = store.gc(live, keep);
        err(`Deleted ${r.facts} Facts and ${r.blobs} blob files.`);
        return 0;
      });
    default:
      throw new UsageError(`unknown command '${command}'. Run \`factlock --help\`.`);
  }
}

async function init(v: Record<string, unknown>): Promise<number> {
  const ui = new Ui(process.stderr);
  const created: string[] = [];
  const kept: string[] = [];
  const write = (rel: string, text: string) => {
    const file = path.resolve(rel);
    if (fs.existsSync(file)) {
      kept.push(rel);
      if (!ui.fancy) err(`Kept ${rel}: it already exists`);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    created.push(rel);
  };
  if (ui.fancy) err(`${ui.header(VERSION, 'setting up this repo')}\n`);
  if (v.typescript) {
    const existing = CONFIG_NAMES.find((n) => fs.existsSync(path.resolve(n)));
    if (existing) throw new UsageError(`${existing} already exists`);
    // .mts is ESM whatever package.json says; .ts only is when the package is "type": "module".
    const pkg = path.resolve('package.json');
    const esm =
      fs.existsSync(pkg) &&
      (JSON.parse(fs.readFileSync(pkg, 'utf8')) as { type?: string }).type === 'module';
    write(esm ? 'factlock.config.ts' : 'factlock.config.mts', STARTER);
  } else {
    const names = list(v.template as string | undefined) ?? DEFAULT_TEMPLATES;
    const unknown = names.filter((n) => !TEMPLATES[n]);
    if (unknown.length)
      throw new UsageError(`unknown template: ${unknown.join(', ')} (known: ${Object.keys(TEMPLATES).join(', ')})`);
    write('factlock/README.md', README);
    for (const n of names) write(`factlock/${TEMPLATES[n]!.file}`, TEMPLATES[n]!.body);
  }
  if (v.github) write('.github/workflows/factlock.yml', WORKFLOW);
  const ignore = path.resolve('.gitignore');
  const line = '.factlock/';
  const current = fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8') : '';
  if (!current.split('\n').includes(line)) {
    fs.writeFileSync(ignore, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
    created.push('.gitignore entry for .factlock/');
  }
  if (ui.fancy) {
    for (const c of created) err(ui.ok(`Created ${c}`));
    for (const k of kept) err(ui.todo(`Kept ${k} ${ui.s('(already there)', 'gray')}`));
    err('');
  } else if (created.length) err(`Created ${created.join(', ')}.`);

  // What can run the LLM checks here, said plainly, with what to do if nothing can.
  const engine = detect(undefined);
  if (ui.fancy) showEngine(ui, engine);
  else {
    err(`Engine: ${engine.detail}`);
    if (engine.state !== 'ready') for (const f of engine.fix) err(`  - ${f}`);
  }
  const gh = v.github ? ' Add ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN as a repository secret for the workflow.' : '';
  if (!ui.fancy) {
    err(`Next: \`npx factlock run --dry-run\` to see what would be checked, then \`npx factlock run\`.${gh}`);
    return 0;
  }
  err(`\n${ui.s('What next', 'bold')}`);
  err(`  ${ui.s(ui.g.arrow, 'cyan')} Edit the rules in factlock/*.md ${ui.s('(plain English)', 'gray')}`);
  err(`  ${ui.s(ui.g.arrow, 'cyan')} npx factlock run --dry-run   ${ui.s('see what would be checked, free', 'gray')}`);
  err(`  ${ui.s(ui.g.arrow, 'cyan')} npx factlock run             ${ui.s(engine.state === 'missing' ? 'needs an engine first (above)' : 'ask the model and record a run', 'gray')}`);
  if (gh) err(`\n${ui.warn(gh.trim())}`);
  if (process.stdin.isTTY && process.stdout.isTTY) {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const a = (await rl.question(`\n${ui.s('?', 'cyan', 'bold')} Run the dry run now? ${ui.s('[Y/n]', 'gray')} `)).trim().toLowerCase();
    rl.close();
    if (a === '' || a === 'y' || a === 'yes') {
      err('');
      return main(['run', '--dry-run']);
    }
  }
  return 0;
}

/** The current branch: CI's, else git's. */
function currentRef(root: string): string | null {
  const env = process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || process.env.CI_COMMIT_REF_NAME;
  if (env) return env;
  try {
    const r = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return r && r !== 'HEAD' ? r : null;
  } catch {
    return null;
  }
}

/** The root's path inside its git repository ('' at the top), so reported paths are repo-relative. */
function repoPrefix(root: string): string {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const rel = path.relative(fs.realpathSync(top), fs.realpathSync(root));
    return rel.startsWith('..') ? '' : rel.split(path.sep).join('/');
  } catch {
    return '';
  }
}

function render(
  store: Store,
  config: ResolvedConfig,
  data: ReportData,
  format: Format,
  baseRef: string | undefined,
): string {
  if (format === 'json') return JSON.stringify(data, null, 2);
  if (format === 'markdown') return renderReport(data, config.checks);
  const prefix = repoPrefix(config.root);
  if (format === 'html')
    return renderHtml(data, {
      root: config.root,
      checks: config.checks,
      // The repository's name: GitHub's, or the directory at the top of the repository.
      project:
        process.env.GITHUB_REPOSITORY ??
        path.basename(path.resolve(config.root, ...(prefix ? prefix.split('/').map(() => '..') : []))),
      version: VERSION,
      prefix,
      link: githubLink(data),
    });
  if (format === 'sarif')
    return JSON.stringify(
      toSarif(data, {
        root: config.root,
        version: VERSION,
        checks: config.checks,
        waivers: partitionWaivers(loadWaivers(config.waivers), today()).active,
        fallbackFile: fs.statSync(config.file).isFile() ? path.relative(config.root, config.file) : undefined,
        prefix,
      }),
      null,
      2,
    );
  const base = baseRef ? baseRunFor(store, data.run.id, baseRef) : null;
  const c = changes(store, data, base);
  if (format === 'annotations') return renderAnnotations(c.new, config.root, prefix);
  return renderSummary(c, config.root, { prefix, link: githubLink(data) });
}

/** Links to the cited line on GitHub, when running in GitHub Actions. */
function githubLink(data: ReportData): ((file: string, line: number) => string) | undefined {
  const server = process.env.GITHUB_SERVER_URL;
  const repo = process.env.GITHUB_REPOSITORY;
  const sha = process.env.FACTLOCK_LINK_SHA || data.run.commit;
  return server && repo && sha ? (file, line) => `${server}/${repo}/blob/${sha}/${file}#L${line}` : undefined;
}

function emit(text: string, file: string | undefined): void {
  if (file) fs.writeFileSync(file, `${text}\n`);
  else process.stdout.write(`${text}\n`);
}

function positiveInt(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1)
    throw new UsageError(`${flag} must be a whole number, 1 or more (got '${value}')`);
  return n;
}

function dollars(flag: string, value: string): number {
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n) || n < 0)
    throw new UsageError(`${flag} must be a number of dollars, 0 or more (got '${value}')`);
  return n;
}

const list = (s: string | undefined): string[] | undefined =>
  s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined;

async function runCommand(
  store: Store,
  config: ResolvedConfig,
  v: Record<string, string | boolean | string[] | undefined>,
  format: Format,
  forPeople = false,
): Promise<number> {
  const t0 = Date.now();
  const failOn = v['fail-on'] as string;
  if (!['confirmed', 'open', 'new', 'none'].includes(failOn))
    throw new UsageError(`--fail-on must be confirmed, open, new or none (got '${failOn}')`);
  const wanted = list(v.checks as string | undefined);
  const known = config.checks.map((c) => c.id);
  const unknown = (wanted ?? []).filter((id) => !known.includes(id));
  if (unknown.length)
    throw new UsageError(`unknown check: ${unknown.join(', ')} (known: ${known.join(', ')})`);
  const checks = wanted ? config.checks.filter((c) => wanted.includes(c.id)) : config.checks;
  const options: Record<string, string> = { ...config.options };
  for (const kv of (v.option as string[] | undefined) ?? []) {
    const i = kv.indexOf('=');
    if (i < 1) throw new UsageError(`--option must be key=value (got '${kv}')`);
    options[kv.slice(0, i)] = kv.slice(i + 1);
  }
  const quiet = v.quiet === true;
  const ui = new Ui(process.stderr);
  const fancy = ui.fancy && !quiet;
  const bar = new ProgressBar(ui);
  const dry = v['dry-run'] === true;
  const backend = (v.backend as string | undefined) ?? config.backend ?? process.env.FACTLOCK_BACKEND;
  const usesLlm = checks.some((c) => c.extractors.some((e) => e.producer === 'llm'));
  const log = (msg: string) => {
    if (quiet) return;
    if (fancy) return prettyLog(ui, msg);
    bar.clear();
    err(msg);
  };
  if (fancy) {
    err(`${ui.header(VERSION, dry ? 'dry run: nothing is asked or recorded' : 'checking your repo')}\n`);
    if (usesLlm) showEngine(ui, detect(backend));
    else err(`${ui.ok('No LLM checks selected: nothing to sign in to')}`);
    err('');
  } else if (!quiet && !dry && usesLlm && (backend ?? 'claude-code') === 'claude-code' && !onPath(process.env.FACTLOCK_CLAUDE_BIN || 'claude')) {
    err('Warning: Claude Code (`claude`) is not on your PATH, so LLM checks will fail. Install it (npm install -g @anthropic-ai/claude-code) and sign in, or use --backend anthropic with ANTHROPIC_API_KEY.');
  }
  const head = gitHead(config.root);
  const ref = (v.ref as string | undefined) ?? currentRef(config.root);
  const summary = await execute(store, config.root, {
    checks,
    targets: await resolveTargets(config),
    scope: list(v.scope as string | undefined) ?? [],
    noCache: v['no-cache'] === true,
    dryRun: dry,
    budgetUsd: v['budget-usd'] ? dollars('--budget-usd', v['budget-usd'] as string) : config.budgetUsd,
    concurrency: v.concurrency ? positiveInt('--concurrency', v.concurrency as string) : config.concurrency,
    waivers: loadWaivers(config.waivers),
    baseline: loadBaseline(config.baseline),
    commit: head.commit,
    dirty: head.dirty,
    params: { checks: checks.map((c) => c.id), ...(ref ? { ref } : {}) },
    extractOnly: list(v['extract-only'] as string | undefined),
    options,
    model: (v.model as string | undefined) ?? config.model,
    backend: (v.backend as string | undefined) ?? config.backend,
    log,
    progress: quiet ? undefined : (s) => bar.update(s),
  });

  const byEx = groupBy(summary.extracted, (w) => w.extractor);
  if (!fancy)
  log(
    `${summary.selected} targets · ${summary.reused} Facts reused · extracted ${[...byEx.entries()].map(([k, w]) => `${k} ${w.length}`).join(', ') || 'nothing'} · ${summary.failed.length} failed · LLM $${summary.llmCostUsd.toFixed(2)}${summary.budgetStopped ? ' (budget stop)' : ''}${summary.avoidedUsd > 0 ? ` · $${summary.avoidedUsd.toFixed(2)} avoided by reuse` : ''}`,
  );
  for (const [k, w] of groupBy(summary.failed, (f) => `${f.extractor}: ${f.error.slice(0, 120)}`))
    log(`  failed ${w.length}× ${k}`);
  for (const w of summary.expiredWaivers)
    log(`Expired waiver (${w.expires}, owner ${w.owner}): ${w.check} ${w.targets.join(', ')}`);
  ui.stop();

  if (!summary.runId) {
    if (summary.dryRun) {
      const llm = summary.extracted.filter((w) => w.producer === 'llm');
      if (format === 'json')
        process.stdout.write(`${JSON.stringify({ dryRun: true, extracted: summary.extracted }, null, 2)}\n`);
      else if (fancy) {
        for (const w of llm) err(`  ${ui.todo(`${w.extractor}  ${ui.s(w.subject, 'gray')}`)}`);
        err(
          `\n${ui.box('Dry run', [
            `${ui.s(String(llm.length), 'bold')} LLM ${llm.length === 1 ? 'call' : 'calls'} would run, ${summary.llmReused} answers reused`,
            `${summary.selected} targets ${ui.s(ui.g.sep, 'gray')} no tokens spent, nothing recorded`,
          ])}`,
        );
        err(`\n${ui.s('What next', 'bold')}\n  ${ui.s(ui.g.arrow, 'cyan')} npx factlock run   ${ui.s(llm.length ? 'ask the model and record a run' : 'record a run', 'gray')}`);
      } else {
        for (const w of llm) process.stdout.write(`would ask LLM: ${w.extractor} ${w.subject}\n`);
        log(`Dry run: ${llm.length} LLM ${llm.length === 1 ? 'call' : 'calls'} needed, ${summary.llmReused} answers reused.`);
      }
    }
    return 0;
  }
  const data = reportData(store, summary.runId);
  const baseRef = v['base-ref'] as string | undefined;
  const out = new Ui(process.stdout);
  if (forPeople && out.fancy)
    process.stdout.write(`${renderTerminal(data, config.checks, out, { root: config.root, prefix: repoPrefix(config.root), elapsedMs: Date.now() - t0 })}\n`);
  else emit(render(store, config, data, format, baseRef), v.output as string | undefined);
  if (v.sarif) emit(render(store, config, data, 'sarif', baseRef), v.sarif as string);
  if (v.summary) emit(render(store, config, data, 'summary', baseRef), v.summary as string);

  const open = data.findings.filter((f) => f.state === 'open');
  let failing = failOn === 'none' ? [] : failOn === 'open' ? open : open.filter((f) => f.confirmed);
  if (failOn === 'new') {
    const base = baseRef ? baseRunFor(store, data.run.id, baseRef) : null;
    // With nothing to compare against (the store's first run), nothing was introduced:
    // this run becomes the reference that later runs are compared with.
    const first = !base && !store.runs(2).some((r) => r.id !== data.run.id);
    failing = first ? [] : changes(store, data, base).new.filter((f) => f.confirmed);
    if (first && open.length)
      log(`First run in this store: ${open.length} open finding(s) recorded as the reference; later runs fail only on new ones.`);
  }
  if (failing.length) {
    if (fancy) err(`\n${ui.bad(`${failing.length} ${failOn === 'open' ? 'open' : failOn === 'new' ? 'new confirmed' : 'confirmed open'} finding(s): exiting 1 (change with --fail-on)`)}`);
    else log(`${failing.length} ${failOn === 'open' ? 'open' : failOn === 'new' ? 'new confirmed' : 'confirmed open'} finding(s), e.g. ${findingDisplay(failing[0]!)}`);
    return 1;
  }
  return 0;
}

/** Says what engine was found and, when it is not ready, what to do. Goes to stderr. */
function showEngine(ui: Ui, e: EngineStatus): void {
  if (e.state === 'ready') err(ui.ok(`Engine: ${e.detail}`));
  else if (e.state === 'unverified') err(ui.warn(`Engine: ${e.detail}`));
  else err(ui.bad(`Engine: ${e.detail}`));
  if (e.state !== 'ready') for (const f of e.fix) err(`    ${ui.s(ui.g.arrow, 'cyan')} ${f}`);
  if (e.state === 'missing') err(`    ${ui.s('Code-only checks still work; LLM checks need an engine.', 'gray')}`);
}

/** Restyles the runner's plain log lines for a terminal. Anything unrecognised prints dim. */
function prettyLog(ui: Ui, msg: string): void {
  let m: RegExpExecArray | null;
  if ((m = /^Select: (\d+) of (\d+) targets · checks (.*)$/.exec(msg)))
    return ui.line(ui.ok(`${m[1]} targets ${ui.s(`· checks ${m[3]}`, 'gray')}`));
  if ((m = /^Extract stage (\d+)\/(\d+): (.*) · (\d+) to (?:run|extract \(dry run\)), (\d+) reused$/.exec(msg)))
    return ui.line(`${ui.s('›', 'cyan')} ${ui.s(`Stage ${m[1]}/${m[2]}`, 'bold')}  ${m[3]}  ${ui.s(`${m[4]} to run, ${m[5]} reused`, 'gray')}`);
  if ((m = /^ {2}stage (\d+)\/(\d+) done in ([\d.]+s)(.*)$/.exec(msg)))
    return ui.line(ui.ok(`Stage ${m[1]}/${m[2]} done in ${m[3]}${ui.s(m[4]!.replace(/ · LLM (\$[\d.]+) of .*/, ' · $1'), 'gray')}`));
  if (/^(Dry run: nothing|Evaluate |Recorded run|Extract only)/.test(msg)) return;
  if (/^ {2}failed /.test(msg) || /^Expired waiver/.test(msg) || /^First run/.test(msg)) return ui.line(ui.warn(msg.trim()));
  if (/^ {2}\S+ \S+: /.test(msg)) return ui.line(ui.bad(ui.clip(msg, ui.columns - 2)));
  ui.line(ui.s(msg, 'gray'));
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    err(`factlock: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  },
);
