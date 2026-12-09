import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  Dep,
  Measurement,
  RecordedFinding,
  Target,
  TargetResult,
} from './types.ts';
import { sha256, stableStringify } from './util.ts';

/** Bump with a migration in `migrate` when the schema changes. */
const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  commit_sha TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  params TEXT NOT NULL,
  checks TEXT NOT NULL,
  status TEXT NOT NULL,
  llm_cost_usd REAL NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS targets (
  run_id TEXT NOT NULL,
  target TEXT NOT NULL,
  kind TEXT,
  meta TEXT,
  PRIMARY KEY (run_id, target)
);
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  blob TEXT NOT NULL,
  extractor TEXT NOT NULL,
  extractor_version TEXT NOT NULL,
  subject TEXT NOT NULL,
  producer TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS facts_lookup ON facts (extractor, extractor_version, subject, id);
CREATE TABLE IF NOT EXISTS fact_deps (
  fact_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  ref TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fact_deps_fact ON fact_deps (fact_id);
CREATE TABLE IF NOT EXISTS findings (
  run_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  target TEXT NOT NULL,
  locus TEXT NOT NULL,
  rule TEXT NOT NULL,
  discriminator TEXT NOT NULL,
  state TEXT NOT NULL,
  confirmed INTEGER NOT NULL,
  fresh INTEGER NOT NULL,
  severity TEXT,
  message TEXT NOT NULL,
  detail TEXT,
  evidence TEXT NOT NULL,
  fix_hint TEXT,
  superseded_by TEXT,
  since TEXT NOT NULL,
  PRIMARY KEY (run_id, check_id, target, locus, rule, discriminator)
);
CREATE TABLE IF NOT EXISTS results (
  run_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  confirmed INTEGER NOT NULL,
  fresh INTEGER NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (run_id, check_id, target)
);
CREATE INDEX IF NOT EXISTS results_pair ON results (check_id, target);
CREATE TABLE IF NOT EXISTS measurements (
  run_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  target TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  window TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (run_id, check_id, target, metric)
);
`;

export interface StoredFact {
  id: number;
  blob: string;
  extractor: string;
  extractorVersion: string;
  subject: string;
  status: 'ok' | 'suspect';
  /** What producing it cost (LLM Facts). */
  costUsd: number;
  deps: Dep[];
}

export interface RunRow {
  id: string;
  commit: string | null;
  dirty: boolean;
  params: Record<string, unknown>;
  checks: string[];
  status: 'running' | 'ok' | 'partial';
  llmCostUsd: number;
  startedAt: string;
  finishedAt: string | null;
}

export interface GcResult {
  facts: number;
  blobs: number;
}

/**
 * Everything factlock keeps, in one directory: an SQLite index (`factlock.db`) and one JSON
 * file per distinct Fact payload (`facts/<sha256>.json`).
 */
export class Store {
  readonly dir: string;
  readonly db: DatabaseSync;

  private constructor(dir: string, db: DatabaseSync) {
    this.dir = dir;
    this.db = db;
  }

  static async open(dir: string): Promise<Store> {
    fs.mkdirSync(path.join(dir, 'facts'), { recursive: true });
    // Keeps the store out of git and out of LLM workers' searches (ripgrep honours it).
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
    const { DatabaseSync } = await importSqlite();
    const db = new DatabaseSync(path.join(dir, 'factlock.db'));
    db.exec('PRAGMA journal_mode = WAL;');
    const { user_version: v } = db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (v > SCHEMA_VERSION) {
      db.close();
      throw new Error(
        `${dir} was written by a newer factlock (schema ${v}); upgrade factlock or use another --store`,
      );
    }
    db.exec(SCHEMA);
    if (v < SCHEMA_VERSION) db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return new Store(dir, db);
  }

  close(): void {
    this.db.close();
  }

  /** Where a run's logs and scratch files go. Cleared at the start of every run. */
  get scratchDir(): string {
    return path.join(this.dir, 'scratch');
  }

  clearScratch(): void {
    fs.rmSync(this.scratchDir, { recursive: true, force: true });
    fs.mkdirSync(this.scratchDir, { recursive: true });
  }

  // ---------------------------------------------------------------- facts

  putBlob(payload: unknown): string {
    const text = stableStringify(payload ?? null);
    const key = sha256(text);
    const file = this.blobPath(key);
    if (!fs.existsSync(file)) {
      // Write then rename, so a crash never leaves a truncated blob under its final name.
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    }
    return key;
  }

  readBlob<P>(key: string): P {
    return JSON.parse(fs.readFileSync(this.blobPath(key), 'utf8')) as P;
  }

  private blobPath(key: string): string {
    return path.join(this.dir, 'facts', `${key}.json`);
  }

  /** Every stored Fact for one cache key, newest first. */
  facts(extractor: string, version: string, subject: string): StoredFact[] {
    const rows = this.db
      .prepare(
        'SELECT id, blob, extractor, extractor_version, subject, status, cost_usd FROM facts WHERE extractor = ? AND extractor_version = ? AND subject = ? ORDER BY id DESC',
      )
      .all(extractor, version, subject) as {
      id: number;
      blob: string;
      extractor: string;
      extractor_version: string;
      subject: string;
      status: 'ok' | 'suspect';
      cost_usd: number;
    }[];
    const depStmt = this.db.prepare(
      'SELECT type, ref, hash FROM fact_deps WHERE fact_id = ? ORDER BY type, ref',
    );
    return rows.map((r) => ({
      id: r.id,
      blob: r.blob,
      extractor: r.extractor,
      extractorVersion: r.extractor_version,
      subject: r.subject,
      status: r.status,
      costUsd: r.cost_usd ?? 0,
      deps: depStmt.all(r.id) as unknown as Dep[],
    }));
  }

  /** Blob key of the newest Fact for a subject, of any version. */
  latestBlob(extractor: string, subject: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT blob FROM facts WHERE extractor = ? AND subject = ? ORDER BY id DESC LIMIT 1',
      )
      .get(extractor, subject) as { blob: string } | undefined;
    return row?.blob;
  }

  /** Metadata of the Fact stored under a blob key (newest row if several share it). */
  factByBlob(blob: string):
    | {
        extractor: string;
        version: string;
        subject: string;
        producer: string;
        model: string | null;
        status: string;
        costUsd: number;
        createdAt: string;
        deps: Dep[];
      }
    | undefined {
    const r = this.db
      .prepare('SELECT * FROM facts WHERE blob = ? ORDER BY id DESC LIMIT 1')
      .get(blob) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      extractor: r.extractor as string,
      version: r.extractor_version as string,
      subject: r.subject as string,
      producer: r.producer as string,
      model: (r.model as string) ?? null,
      status: r.status as string,
      costUsd: r.cost_usd as number,
      createdAt: r.created_at as string,
      deps: this.db
        .prepare(
          'SELECT type, ref, hash FROM fact_deps WHERE fact_id = ? ORDER BY type, ref',
        )
        .all(r.id as number) as unknown as Dep[],
    };
  }

  /**
   * Records a Fact. If the newest Fact for the same key has the same payload, status and inputs,
   * that row is returned instead, so steps that re-run every run don't grow the table.
   */
  putFact(f: {
    extractor: string;
    version: string;
    subject: string;
    producer: 'code' | 'llm';
    model?: string;
    status: 'ok' | 'suspect';
    costUsd?: number;
    payload: unknown;
    deps: Dep[];
  }): StoredFact {
    const blob = this.putBlob(f.payload);
    const deps = [...f.deps].sort((a, b) =>
      `${a.type}\u0000${a.ref}` < `${b.type}\u0000${b.ref}` ? -1 : 1,
    );
    const newest = this.facts(f.extractor, f.version, f.subject)[0];
    if (
      newest &&
      newest.blob === blob &&
      newest.status === f.status &&
      stableStringify(newest.deps) === stableStringify(deps)
    )
      return newest;
    // One transaction: a facts row left without its deps would read as valid forever.
    const id = this.tx(() => {
      const res = this.db
        .prepare(
          'INSERT INTO facts (blob, extractor, extractor_version, subject, producer, model, status, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          blob,
          f.extractor,
          f.version,
          f.subject,
          f.producer,
          f.model ?? null,
          f.status,
          f.costUsd ?? 0,
          new Date().toISOString(),
        );
      const factId = Number(res.lastInsertRowid);
      const ins = this.db.prepare(
        'INSERT INTO fact_deps (fact_id, type, ref, hash) VALUES (?, ?, ?, ?)',
      );
      for (const d of deps) ins.run(factId, d.type, d.ref, d.hash);
      return factId;
    });
    return {
      id,
      blob,
      extractor: f.extractor,
      extractorVersion: f.version,
      subject: f.subject,
      status: f.status,
      costUsd: f.costUsd ?? 0,
      deps,
    };
  }

  /**
   * Deletes cached Facts that can no longer be used: those of extractor versions not in `live`
   * (extractor id → current version), and all but the newest `keep` per cache key. Then deletes
   * blob files no Fact and no finding refers to. Run records are never touched.
   */
  gc(live: Map<string, string>, keep = 3): GcResult {
    const rows = this.db
      .prepare(
        'SELECT id, extractor, extractor_version, subject FROM facts ORDER BY id DESC',
      )
      .all() as {
      id: number;
      extractor: string;
      extractor_version: string;
      subject: string;
    }[];
    const seen = new Map<string, number>();
    const drop: number[] = [];
    for (const r of rows) {
      if (live.get(r.extractor) !== r.extractor_version) {
        drop.push(r.id);
        continue;
      }
      const k = `${r.extractor}\u0000${r.extractor_version}\u0000${r.subject}`;
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (n > keep) drop.push(r.id);
    }
    this.tx(() => {
      const delFact = this.db.prepare('DELETE FROM facts WHERE id = ?');
      const delDeps = this.db.prepare('DELETE FROM fact_deps WHERE fact_id = ?');
      for (const id of drop) {
        delFact.run(id);
        delDeps.run(id);
      }
    });
    const referenced = new Set(
      (
        this.db.prepare('SELECT DISTINCT blob FROM facts').all() as {
          blob: string;
        }[]
      ).map((r) => r.blob),
    );
    for (const r of this.db
      .prepare('SELECT evidence FROM findings')
      .all() as { evidence: string }[])
      for (const e of JSON.parse(r.evidence) as string[]) referenced.add(e);
    let blobs = 0;
    const dir = path.join(this.dir, 'facts');
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      if (referenced.has(file.slice(0, -'.json'.length))) continue;
      fs.rmSync(path.join(dir, file));
      blobs++;
    }
    return { facts: drop.length, blobs };
  }

  /**
   * Copies every Fact of the store in `dir` (and its payload blobs) into this one, skipping
   * Facts this store already has with the same payload and deps. Run records are not copied.
   *
   * This is always safe for the cache: an imported Fact is reused only when every input it
   * recorded still matches, exactly like one this store produced. Import only from stores you
   * trust, though: a Fact's payload is taken as given.
   */
  importFacts(dir: string): { facts: number; skipped: number } {
    const file = path.join(dir, 'factlock.db');
    if (!fs.existsSync(file)) throw new Error(`${dir}: no factlock store (factlock.db) here`);
    this.db.prepare('ATTACH DATABASE ? AS other').run(file);
    try {
      const { user_version: v } = this.db.prepare('PRAGMA other.user_version').get() as {
        user_version: number;
      };
      if (v > SCHEMA_VERSION)
        throw new Error(`${dir} was written by a newer factlock (schema ${v}); upgrade factlock`);
      const rows = this.db.prepare('SELECT * FROM other.facts ORDER BY id').all() as Record<
        string,
        unknown
      >[];
      const depStmt = this.db.prepare(
        'SELECT type, ref, hash FROM other.fact_deps WHERE fact_id = ? ORDER BY type, ref',
      );
      let facts = 0;
      let skipped = 0;
      this.tx(() => {
        const ins = this.db.prepare(
          'INSERT INTO facts (blob, extractor, extractor_version, subject, producer, model, status, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        const insDep = this.db.prepare(
          'INSERT INTO fact_deps (fact_id, type, ref, hash) VALUES (?, ?, ?, ?)',
        );
        for (const r of rows) {
          const blob = r.blob as string;
          const deps = depStmt.all(r.id as number) as unknown as Dep[];
          const have = this.facts(
            r.extractor as string,
            r.extractor_version as string,
            r.subject as string,
          ).some((f) => f.blob === blob && stableStringify(f.deps) === stableStringify(deps));
          const src = path.join(dir, 'facts', `${blob}.json`);
          if (have || (!fs.existsSync(this.blobPath(blob)) && !fs.existsSync(src))) {
            skipped++;
            continue;
          }
          if (!fs.existsSync(this.blobPath(blob))) fs.copyFileSync(src, this.blobPath(blob));
          const res = ins.run(
            blob,
            r.extractor as string,
            r.extractor_version as string,
            r.subject as string,
            r.producer as string,
            (r.model as string | null) ?? null,
            r.status as string,
            (r.cost_usd as number) ?? 0,
            r.created_at as string,
          );
          for (const d of deps) insDep.run(Number(res.lastInsertRowid), d.type, d.ref, d.hash);
          facts++;
        }
      });
      return { facts, skipped };
    } finally {
      this.db.exec('DETACH DATABASE other');
    }
  }

  // ---------------------------------------------------------------- runs

  insertRun(r: RunRow): void {
    this.db
      .prepare(
        'INSERT INTO runs (id, commit_sha, dirty, params, checks, status, llm_cost_usd, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        r.id,
        r.commit,
        r.dirty ? 1 : 0,
        stableStringify(r.params),
        stableStringify(r.checks),
        r.status,
        r.llmCostUsd,
        r.startedAt,
        r.finishedAt,
      );
  }

  finishRun(id: string, status: RunRow['status'], llmCostUsd: number): void {
    this.db
      .prepare(
        'UPDATE runs SET status = ?, llm_cost_usd = ?, finished_at = ? WHERE id = ?',
      )
      .run(status, llmCostUsd, new Date().toISOString(), id);
  }

  run(id: string): RunRow | undefined {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? toRun(r) : undefined;
  }

  /** Newest first. */
  runs(limit = 20): RunRow[] {
    return (
      this.db
        .prepare('SELECT * FROM runs ORDER BY rowid DESC LIMIT ?')
        .all(limit) as Record<string, unknown>[]
    ).map(toRun);
  }

  latestRunId(): string | undefined {
    const r = this.db
      .prepare('SELECT id FROM runs ORDER BY rowid DESC LIMIT 1')
      .get() as { id: string } | undefined;
    return r?.id;
  }

  writeTargets(runId: string, targets: Target[]): void {
    const st = this.db.prepare(
      'INSERT INTO targets (run_id, target, kind, meta) VALUES (?, ?, ?, ?)',
    );
    this.tx(() => {
      for (const t of targets)
        st.run(runId, t.id, t.kind ?? null, stableStringify(t.meta ?? null));
    });
  }

  targets(runId: string): Target[] {
    return (
      this.db
        .prepare('SELECT * FROM targets WHERE run_id = ? ORDER BY target')
        .all(runId) as Record<string, unknown>[]
    ).map((r) => ({
      id: r.target as string,
      ...(r.kind ? { kind: r.kind as string } : {}),
      ...(r.meta && r.meta !== 'null'
        ? { meta: JSON.parse(r.meta as string) }
        : {}),
    }));
  }

  writeFindings(runId: string, findings: RecordedFinding[]): void {
    const st = this.db.prepare(
      'INSERT INTO findings (run_id, check_id, target, locus, rule, discriminator, state, confirmed, fresh, severity, message, detail, evidence, fix_hint, superseded_by, since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    this.tx(() => {
      for (const f of findings)
        st.run(
          runId,
          f.check,
          f.target,
          f.locus,
          f.rule,
          f.discriminator,
          f.state,
          f.confirmed ? 1 : 0,
          f.fresh ? 1 : 0,
          f.severity,
          f.message,
          stableStringify(f.detail ?? null),
          stableStringify(f.evidence),
          f.fixHint ?? null,
          f.supersededBy,
          f.since,
        );
    });
  }

  writeResults(runId: string, results: TargetResult[]): void {
    const st = this.db.prepare(
      'INSERT INTO results (run_id, check_id, target, status, confirmed, fresh, reason) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    this.tx(() => {
      for (const r of results)
        st.run(
          runId,
          r.check,
          r.target,
          r.status,
          r.confirmed ? 1 : 0,
          r.fresh ? 1 : 0,
          r.reason,
        );
    });
  }

  writeMeasurements(runId: string, ms: Measurement[]): void {
    const st = this.db.prepare(
      'INSERT INTO measurements (run_id, check_id, target, metric, value, window, source) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    this.tx(() => {
      for (const m of ms)
        st.run(
          runId,
          m.check,
          m.target,
          m.metric,
          m.value,
          m.window,
          m.source,
        );
    });
  }

  /**
   * The findings of the latest earlier run whose scope included this (check, target): a run
   * includes a pair exactly when it wrote a result for it.
   */
  previousFindings(
    beforeRunId: string,
    check: string,
    target: string,
  ): RecordedFinding[] {
    const prev = this.db
      .prepare(
        `SELECT o.run_id FROM results o JOIN runs r ON r.id = o.run_id
         WHERE o.check_id = ? AND o.target = ? AND o.run_id <> ?
         ORDER BY r.rowid DESC LIMIT 1`,
      )
      .get(check, target, beforeRunId) as { run_id: string } | undefined;
    if (!prev) return [];
    return this.findings(prev.run_id, { check, target });
  }

  findings(
    runId: string,
    where: { check?: string; target?: string } = {},
  ): RecordedFinding[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM findings WHERE run_id = ?
         AND (? IS NULL OR check_id = ?) AND (? IS NULL OR target = ?)
         ORDER BY check_id, target, locus, rule, discriminator`,
      )
      .all(
        runId,
        where.check ?? null,
        where.check ?? null,
        where.target ?? null,
        where.target ?? null,
      ) as Record<string, unknown>[];
    return rows.map((r) => ({
      check: r.check_id as string,
      target: r.target as string,
      locus: r.locus as string,
      rule: r.rule as string,
      discriminator: r.discriminator as string,
      state: r.state as RecordedFinding['state'],
      confirmed: r.confirmed === 1,
      fresh: r.fresh === 1,
      severity: (r.severity as RecordedFinding['severity']) ?? null,
      message: r.message as string,
      detail: JSON.parse((r.detail as string) ?? 'null'),
      evidence: JSON.parse(r.evidence as string),
      fixHint: (r.fix_hint as string) ?? null,
      supersededBy: (r.superseded_by as string) ?? null,
      since: r.since as string,
    }));
  }

  results(runId: string, check?: string): TargetResult[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM results WHERE run_id = ? AND (? IS NULL OR check_id = ?)
         ORDER BY check_id, target`,
      )
      .all(runId, check ?? null, check ?? null) as Record<string, unknown>[];
    return rows.map((r) => ({
      check: r.check_id as string,
      target: r.target as string,
      status: r.status as TargetResult['status'],
      confirmed: r.confirmed === 1,
      fresh: r.fresh === 1,
      reason: r.reason as string,
    }));
  }

  measurements(runId: string): Measurement[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM measurements WHERE run_id = ? ORDER BY check_id, target, metric',
      )
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => ({
      check: r.check_id as string,
      target: r.target as string,
      metric: r.metric as string,
      value: r.value as number,
      window: r.window as string,
      source: r.source as string,
    }));
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

function toRun(r: Record<string, unknown>): RunRow {
  return {
    id: r.id as string,
    commit: (r.commit_sha as string) ?? null,
    dirty: r.dirty === 1,
    params: JSON.parse(r.params as string),
    checks: JSON.parse(r.checks as string),
    status: r.status as RunRow['status'],
    llmCostUsd: r.llm_cost_usd as number,
    startedAt: r.started_at as string,
    finishedAt: (r.finished_at as string) ?? null,
  };
}

/** node:sqlite prints an ExperimentalWarning on some Node versions; silence only that one. */
async function importSqlite(): Promise<typeof import('node:sqlite')> {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (String(warning).includes('SQLite')) return;
    // biome-ignore lint/suspicious/noExplicitAny: forwards Node's overloaded signature
    (emit as any).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return await import('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
}
