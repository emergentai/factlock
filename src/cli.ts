#!/usr/bin/env node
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
import { ProgressBar } from './progress.ts';
import { renderExplain, renderReport, reportData } from './report.ts';
import {
  cacheVersion,
  DEFAULT_MODEL,
  execute,
  TARGET_EXTRACTOR,
  TARGET_VERSION,
} from './runner.ts';
import { Store } from './store.ts';
import { findingDisplay, groupBy } from './util.ts';
import { loadBaseline, loadWaivers, writeBaseline } from './waivers.ts';

const VERSION = (
  JSON.parse(
    fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version: string }
).version;

const HELP = `factlock ${VERSION}: incremental, evidence-checked code audits

Usage: factlock <command> [options]

Commands:
  init                  Create a starter factlock config in this directory
  run                   Extract what changed, evaluate every check, record a run (default)
  report [run]          Print a recorded run (default: latest)
  explain <finding>     Print the evidence chain behind one finding
  runs                  List recent runs
  baseline              Accept the latest run's open findings as existing debt
  gc                    Delete cached Facts that can no longer be used

Run options:
  --checks <a,b>        Only these checks (default: all)
  --scope <ids>         Only these target ids; '*' is a wildcard (comma-separated)
  --dry-run             List what would be extracted; spend nothing, record nothing
  --no-cache            Ignore stored Facts and extract everything again
  --budget-usd <n>      LLM spend cap for this run (default: config, or 5)
  --concurrency <n>     Parallel LLM workers (default: config, or 4)
  --extract-only <ids>  Run only these extractors and store their Facts; record no run
  --option <k=v>        Set ctx.options[k] (repeatable)
  --fail-on <level>     Exit 1 on: confirmed (default) | open | none
  --quiet               No progress output

Common options:
  --config <file>       Config file (default: nearest factlock.config.{ts,mts,js,mjs})
  --json                Machine-readable output (run, report)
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
      'extract-only': { type: 'string' },
      option: { type: 'string', multiple: true },
      'fail-on': { type: 'string', default: 'confirmed' },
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

  if (command === 'init') {
    const existing = CONFIG_NAMES.find((n) => fs.existsSync(path.resolve(n)));
    if (existing) throw new UsageError(`${existing} already exists`);
    // .mts is ESM whatever package.json says; .ts only is when the package is "type": "module".
    const pkg = path.resolve('package.json');
    const esm =
      fs.existsSync(pkg) &&
      (JSON.parse(fs.readFileSync(pkg, 'utf8')) as { type?: string }).type === 'module';
    const file = path.resolve(esm ? 'factlock.config.ts' : 'factlock.config.mts');
    fs.writeFileSync(file, STARTER);
    const ignore = path.resolve('.gitignore');
    const line = '.factlock/';
    const current = fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8') : '';
    if (!current.split('\n').includes(line))
      fs.writeFileSync(ignore, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
    err(`Created ${path.relative(process.cwd(), file)} and ignored .factlock/. Next: npx factlock run`);
    return 0;
  }

  const config = await loadConfig(findConfig(process.cwd(), v.config));
  const withStore = async <T>(fn: (s: Store) => Promise<T> | T): Promise<T> => {
    const store = await Store.open(config.store);
    try {
      return await fn(store);
    } finally {
      store.close();
    }
  };

  switch (command) {
    case 'run':
      return withStore((store) => runCommand(store, config, v));
    case 'report':
      return withStore((store) => {
        const id = rest[0] ?? store.latestRunId();
        if (!id) throw new UsageError('no runs yet: run `factlock run` first');
        const data = reportData(store, id);
        process.stdout.write(
          v.json ? `${JSON.stringify(data, null, 2)}\n` : `${renderReport(data, config.checks)}\n`,
        );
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
    case 'runs':
      return withStore((store) => {
        for (const r of store.runs())
          process.stdout.write(
            `${r.id}  ${r.status.padEnd(7)}  ${(r.commit ?? '-').slice(0, 10)}${r.dirty ? '*' : ' '}  ${r.checks.join(',')}  $${r.llmCostUsd.toFixed(2)}\n`,
          );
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
    case 'gc':
      return withStore((store) => {
        const live = new Map<string, string>([[TARGET_EXTRACTOR, TARGET_VERSION]]);
        const model = config.model ?? process.env.FACTLOCK_MODEL ?? DEFAULT_MODEL;
        for (const c of config.checks)
          for (const ex of c.extractors) live.set(ex.id, cacheVersion(ex, model));
        const keep = v.keep ? positiveInt('--keep', v.keep) : 3;
        const r = store.gc(live, keep);
        err(`Deleted ${r.facts} Facts and ${r.blobs} blob files.`);
        return 0;
      });
    default:
      throw new UsageError(`unknown command '${command}'. Run \`factlock --help\`.`);
  }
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
): Promise<number> {
  const failOn = v['fail-on'] as string;
  if (!['confirmed', 'open', 'none'].includes(failOn))
    throw new UsageError(`--fail-on must be confirmed, open or none (got '${failOn}')`);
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
  const bar = new ProgressBar();
  const log = (msg: string) => {
    if (quiet) return;
    bar.clear();
    err(msg);
  };
  const head = gitHead(config.root);
  const summary = await execute(store, config.root, {
    checks,
    targets: await resolveTargets(config),
    scope: list(v.scope as string | undefined) ?? [],
    noCache: v['no-cache'] === true,
    dryRun: v['dry-run'] === true,
    budgetUsd: v['budget-usd'] ? dollars('--budget-usd', v['budget-usd'] as string) : config.budgetUsd,
    concurrency: v.concurrency ? positiveInt('--concurrency', v.concurrency as string) : config.concurrency,
    waivers: loadWaivers(config.waivers),
    baseline: loadBaseline(config.baseline),
    commit: head.commit,
    dirty: head.dirty,
    params: { checks: checks.map((c) => c.id) },
    extractOnly: list(v['extract-only'] as string | undefined),
    options,
    model: config.model,
    log,
    progress: quiet ? undefined : (s) => bar.update(s),
  });

  const byEx = groupBy(summary.extracted, (w) => w.extractor);
  log(
    `${summary.selected} targets · ${summary.reused} Facts reused · extracted ${[...byEx.entries()].map(([k, w]) => `${k} ${w.length}`).join(', ') || 'nothing'} · ${summary.failed.length} failed · LLM $${summary.llmCostUsd.toFixed(2)}${summary.budgetStopped ? ' (budget stop)' : ''}`,
  );
  for (const [k, w] of groupBy(summary.failed, (f) => `${f.extractor}: ${f.error.slice(0, 120)}`))
    log(`  failed ${w.length}× ${k}`);
  for (const w of summary.expiredWaivers)
    log(`Expired waiver (${w.expires}, owner ${w.owner}): ${w.check} ${w.targets.join(', ')}`);

  if (!summary.runId) {
    if (summary.dryRun) {
      const llm = summary.extracted.filter((w) => w.producer === 'llm');
      if (v.json)
        process.stdout.write(`${JSON.stringify({ dryRun: true, extracted: summary.extracted }, null, 2)}\n`);
      else
        for (const w of llm) process.stdout.write(`would ask LLM: ${w.extractor} ${w.subject}\n`);
    }
    return 0;
  }
  const data = reportData(store, summary.runId);
  process.stdout.write(
    v.json ? `${JSON.stringify(data, null, 2)}\n` : `${renderReport(data, checks)}\n`,
  );
  const open = data.findings.filter((f) => f.state === 'open');
  const failing = failOn === 'none' ? [] : failOn === 'open' ? open : open.filter((f) => f.confirmed);
  if (failing.length) {
    log(`${failing.length} ${failOn === 'open' ? 'open' : 'confirmed open'} finding(s), e.g. ${findingDisplay(failing[0]!)}`);
    return 1;
  }
  return 0;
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
