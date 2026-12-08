import { DepChecker, newestValid, RunFacts, slicesFresh } from './facts.ts';
import { BUDGET_EXHAUSTED, DEFAULT_BACKEND, LlmError, parseBackend } from './llm/worker.ts';
import type { Store } from './store.ts';
import type {
  Check,
  Ctx,
  Extractor,
  ExtractResult,
  FactView,
  Finding,
  Measurement,
  RecordedFinding,
  Target,
  TargetInputs,
  TargetResult,
  Waiver,
} from './types.ts';
import { byKey, findingDisplay, globMatch, pool } from './util.ts';
import {
  findingWaiver,
  partitionWaivers,
  wholeTargetWaiver,
} from './waivers.ts';

/** Every target's `meta` is stored as a Fact of this pseudo-extractor, so others can depend on it. */
export const TARGET_EXTRACTOR = 'target';
export const TARGET_VERSION = '1';

export const DEFAULT_MODEL = 'claude-sonnet-5-5';

/**
 * The version a Fact is cached under. An LLM extractor's answers depend on the model, so the
 * model is part of its key: switching models re-asks instead of reusing another model's answers.
 */
export const cacheVersion = (
  ex: Pick<Extractor, 'version' | 'producer'>,
  model: string,
  backend: string = DEFAULT_BACKEND,
): string =>
  ex.producer !== 'llm'
    ? ex.version
    : backend === DEFAULT_BACKEND
      ? `${ex.version}@${model}`
      : `${ex.version}@${backend}:${model}`;

export interface ProgressState {
  /** 1-based. */
  stageIndex: number;
  stageCount: number;
  done: number;
  total: number;
  /** The extractors with work in this stage. */
  extractors: string[];
  costUsd: number;
  /** Facts reused from the cache so far in the run. */
  reused: number;
}

export interface RunOptions {
  checks: Check[];
  targets: Target[];
  /** Target ids or `*` patterns to run; empty = every target. */
  scope?: string[];
  /** Ignore stored Facts and extract everything again. */
  noCache?: boolean;
  /** Walk every stage, run code extractors in memory, list LLM work, record nothing. */
  dryRun?: boolean;
  /** LLM spend cap for the run, in USD. Default 5. */
  budgetUsd?: number;
  /** Parallel LLM workers. Default 4. */
  concurrency?: number;
  waivers?: Waiver[];
  /** Finding identities accepted as existing debt. */
  baseline?: Set<string>;
  commit?: string | null;
  dirty?: boolean;
  /** Recorded with the run, for your own bookkeeping. */
  params?: Record<string, unknown>;
  /** YYYY-MM-DD, for waiver expiry. Default: today (UTC). */
  today?: string;
  /** Run only these extractors, store their Facts, and record no run. */
  extractOnly?: string[];
  /** Passed to extractors as `ctx.options`. */
  options?: Record<string, string | undefined>;
  model?: string;
  /** LLM backend. Default `FACTLOCK_BACKEND`, else `claude-code`. */
  backend?: string;
  log?: (msg: string) => void;
  /** Called as extraction work finishes, once per subject. */
  progress?: (state: ProgressState) => void;
}

export interface WorkItem {
  extractor: string;
  producer: 'code' | 'llm';
  subject: string;
  stage: number;
}

export interface RunSummary {
  runId: string | null;
  dryRun: boolean;
  /** Targets in scope. */
  selected: number;
  extracted: WorkItem[];
  reused: number;
  /** LLM answers reused from the cache instead of asked again. */
  llmReused: number;
  /** What the reused LLM answers cost when they were first asked: the spend this run avoided. */
  avoidedUsd: number;
  failed: { extractor: string; subject: string; error: string }[];
  llmCostUsd: number;
  budgetStopped: boolean;
  expiredWaivers: Waiver[];
  /** The Facts this run used. */
  facts: FactView;
}

export function inScope(target: Target, scope: string[]): boolean {
  return scope.length === 0 || scope.some((p) => globMatch(p, target.id));
}

const applies = (check: Check, t: Target): boolean =>
  check.appliesTo ? check.appliesTo(t) : true;

/**
 * The status a check gets when it does not define its own: `fail` with any open finding
 * (confirmed if any of them is), `unknown` when inputs are missing, otherwise `pass`.
 */
export function defaultStatus(
  findings: RecordedFinding[],
  inputs: TargetInputs,
): TargetResult {
  const open = findings.filter((f) => f.state === 'open');
  const base = { check: inputs.check, target: inputs.target, fresh: inputs.fresh };
  if (open.length)
    return {
      ...base,
      status: 'fail',
      confirmed: open.some((f) => f.confirmed),
      reason: '',
    };
  if (inputs.missing.length)
    return {
      ...base,
      status: 'unknown',
      confirmed: false,
      reason: `missing: ${inputs.missing.join(', ')}`,
    };
  return { ...base, status: 'pass', confirmed: true, reason: '' };
}

function newRunId(store: Store): string {
  const base = new Date().toISOString().replace(/[:.]/g, '-');
  let id = base;
  for (let i = 2; store.run(id); i++) id = `${base}-${i}`;
  return id;
}

/** Throws on configuration mistakes that would otherwise corrupt the cache or the history. */
export function validateChecks(checks: Check[]): void {
  const checkIds = new Set<string>();
  const extractors = new Map<string, Extractor>();
  for (const c of checks) {
    if (!c.id || c.id.includes('|'))
      throw new Error(`check id '${c.id}' must be non-empty and contain no '|'`);
    if (checkIds.has(c.id)) throw new Error(`duplicate check id '${c.id}'`);
    checkIds.add(c.id);
    for (const ex of c.extractors) {
      if (!ex.id || ex.id.includes('/') || ex.id === TARGET_EXTRACTOR)
        throw new Error(
          `extractor id '${ex.id}' must be non-empty, contain no '/', and not be '${TARGET_EXTRACTOR}'`,
        );
      const other = extractors.get(ex.id);
      if (other && other !== ex)
        throw new Error(
          `two different extractors share the id '${ex.id}'; share the object or rename one`,
        );
      extractors.set(ex.id, ex);
    }
  }
}

/**
 * One audit run:
 *
 * 1. Store every target's `meta` as a Fact.
 * 2. Select the targets in scope, and for each check the targets it applies to.
 * 3. Extract, stage by stage: reuse every stored Fact whose inputs all still match, run the rest
 *    (code one by one, LLM in a budgeted pool, batch extractors at once). A failure keeps the
 *    last stored Fact, marked stale; it never fails the run.
 * 4. Record the run, evaluate each check, apply waivers and the baseline, carry finding history
 *    (new, still open, resolved), and write the results.
 *
 * Only the (check, target) pairs in scope get new results; every other pair keeps the results of
 * the last run that covered it.
 */
export async function execute(
  store: Store,
  root: string,
  opts: RunOptions,
): Promise<RunSummary> {
  validateChecks(opts.checks);
  const log = opts.log ?? (() => {});
  const scope = opts.scope ?? [];
  const dryRun = opts.dryRun ?? false;
  const concurrency = opts.concurrency ?? 4;
  const budget = {
    limitUsd: opts.budgetUsd ?? 5,
    spentUsd: 0,
    stopped: null as string | null,
  };
  const facts = new RunFacts();
  const checker = new DepChecker(root, facts);
  if (!dryRun) store.clearScratch();
  const ctx: Ctx = {
    root,
    options: opts.options ?? {},
    scratchDir: store.scratchDir,
    budget,
    log,
    model: opts.model ?? process.env.FACTLOCK_MODEL ?? DEFAULT_MODEL,
    backend: parseBackend(opts.backend ?? process.env.FACTLOCK_BACKEND),
    previousPayload: <P>(extractor: string, subject: string) => {
      const blob = store.latestBlob(extractor, subject);
      try {
        return blob ? store.readBlob<P>(blob) : undefined;
      } catch {
        return undefined;
      }
    },
  };
  const summary: RunSummary = {
    runId: null,
    dryRun,
    selected: 0,
    extracted: [],
    reused: 0,
    llmReused: 0,
    avoidedUsd: 0,
    failed: [],
    llmCostUsd: 0,
    budgetStopped: false,
    expiredWaivers: [],
    facts,
  };

  const ids = new Set<string>();
  for (const t of opts.targets) {
    if (ids.has(t.id)) throw new Error(`duplicate target id '${t.id}'`);
    ids.add(t.id);
  }

  // 1. Target Facts.
  for (const t of opts.targets) {
    const payload = { kind: t.kind ?? null, meta: t.meta ?? null };
    const stored = dryRun
      ? null
      : store.putFact({
          extractor: TARGET_EXTRACTOR,
          version: TARGET_VERSION,
          subject: t.id,
          producer: 'code',
          status: 'ok',
          payload,
          deps: [],
        });
    facts.set({
      key: stored?.blob ?? '',
      extractor: TARGET_EXTRACTOR,
      subject: t.id,
      payload,
      status: 'ok',
      fresh: true,
    });
  }

  // 2. Select.
  const selected = opts.targets
    .filter((t) => inScope(t, scope))
    .sort(byKey((t) => t.id));
  summary.selected = selected.length;
  const applicable = new Map<string, Target[]>(
    opts.checks.map((c) => [c.id, selected.filter((t) => applies(c, t))]),
  );
  log(
    `Select: ${selected.length} of ${opts.targets.length} targets · checks ${opts.checks.map((c) => c.id).join(', ')}${scope.length ? ` · scope ${scope.join(', ')}` : ''}${opts.noCache ? ' · cache off' : ''}`,
  );

  // 3. Extract, one stage at a time.
  const extractors = new Map<string, { ex: Extractor; checks: Check[] }>();
  for (const c of opts.checks)
    for (const ex of c.extractors) {
      const entry = extractors.get(ex.id);
      if (entry) entry.checks.push(c);
      else extractors.set(ex.id, { ex, checks: [c] });
    }
  const stages = [
    ...new Set([...extractors.values()].map((e) => e.ex.stage)),
  ].sort((a, b) => a - b);

  for (const stage of stages) {
    const stageNo = stages.indexOf(stage) + 1;
    const stageStart = Date.now();
    const reusedBefore = summary.reused;
    const failedBefore = summary.failed.length;
    const work: { ex: Extractor; subject: string }[] = [];
    for (const { ex, checks } of [...extractors.values()]
      .filter(
        (e) =>
          e.ex.stage === stage &&
          (!opts.extractOnly || opts.extractOnly.includes(e.ex.id)),
      )
      .sort(byKey((e) => e.ex.id))) {
      const subjects = new Set<string>();
      for (const c of checks)
        for (const t of applicable.get(c.id) ?? [])
          for (const s of ex.subjects(t, facts, ctx)) subjects.add(s);
      for (const subject of [...subjects].sort()) {
        const hit =
          ex.cached && !opts.noCache
            ? newestValid(store, checker, ex.id, cacheVersion(ex, ctx.model, ctx.backend), subject)
            : undefined;
        if (hit) {
          facts.set({
            key: hit.blob,
            extractor: ex.id,
            subject,
            payload: store.readBlob(hit.blob),
            status: hit.status,
            fresh: slicesFresh(hit.deps, facts),
          });
          summary.reused++;
          if (ex.producer === 'llm') {
            summary.llmReused++;
            summary.avoidedUsd += hit.costUsd;
          }
        } else work.push({ ex, subject });
      }
    }
    const workIds = [...new Set(work.map((w) => w.ex.id))].sort();
    if (work.length || summary.reused > reusedBefore)
      log(
        `Extract stage ${stageNo}/${stages.length}: ${workIds.join(', ') || 'all cached'} · ${work.length} to ${dryRun ? 'extract (dry run)' : 'run'}, ${summary.reused - reusedBefore} reused`,
      );

    let done = 0;
    const total = dryRun ? 0 : work.length;
    const tick = (advance: boolean) => {
      if (advance) done++;
      if (total > 0)
        opts.progress?.({
          stageIndex: stageNo,
          stageCount: stages.length,
          done,
          total,
          extractors: workIds,
          costUsd: budget.spentUsd,
          reused: summary.reused,
        });
    };
    tick(false);

    // Why an LLM extractor may not start now, or null when it may.
    const budgetBlock = (ex: Extractor): string | null =>
      ex.producer !== 'llm'
        ? null
        : budget.stopped ||
          (budget.spentUsd >= budget.limitUsd ? BUDGET_EXHAUSTED : null);

    const record = (ex: Extractor, subject: string, res: ExtractResult) => {
      if (!res.costCounted) budget.spentUsd += res.costUsd ?? 0;
      summary.llmCostUsd = budget.spentUsd;
      const status = res.status ?? 'ok';
      const stored = dryRun
        ? null
        : store.putFact({
            extractor: ex.id,
            version: cacheVersion(ex, ctx.model, ctx.backend),
            subject,
            producer: ex.producer,
            model: res.model,
            status,
            costUsd: res.costUsd,
            payload: res.payload,
            deps: res.deps,
          });
      facts.set({
        key: stored?.blob ?? '',
        extractor: ex.id,
        subject,
        payload: res.payload,
        status,
        fresh: slicesFresh(res.deps, facts),
      });
      tick(true);
    };

    // A failed refresh keeps the newest stored Fact, marked stale. A failed worker call still
    // cost money, so it counts toward the budget, once: a failed batch call hands the same
    // error to every subject it covered.
    const charged = new WeakSet<LlmError>();
    const fallBack = (ex: Extractor, subject: string, e: unknown) => {
      const error = e instanceof Error ? e.message : String(e);
      if (e instanceof LlmError && !charged.has(e)) {
        charged.add(e);
        budget.spentUsd += e.costUsd;
        summary.llmCostUsd = budget.spentUsd;
        if (e.limited) budget.stopped = e.message;
      }
      if (error === BUDGET_EXHAUSTED) summary.budgetStopped = true;
      summary.failed.push({ extractor: ex.id, subject, error });
      log(`  ${ex.id} ${subject}: ${error}`);
      const old = store.facts(ex.id, cacheVersion(ex, ctx.model, ctx.backend), subject)[0];
      if (old)
        facts.set({
          key: old.blob,
          extractor: ex.id,
          subject,
          payload: store.readBlob(old.blob),
          status: old.status,
          fresh: false,
        });
      tick(true);
    };

    const runOne = async ({ ex, subject }: { ex: Extractor; subject: string }) => {
      summary.extracted.push({ extractor: ex.id, producer: ex.producer, subject, stage });
      if (dryRun && ex.producer === 'llm') return;
      const blocked = budgetBlock(ex);
      if (blocked) {
        summary.budgetStopped = true;
        fallBack(ex, subject, blocked);
        return;
      }
      try {
        record(ex, subject, await ex.run(subject, facts, ctx));
      } catch (e) {
        fallBack(ex, subject, e);
      }
    };

    const batched = new Map<Extractor, string[]>();
    for (const w of work)
      if (w.ex.runBatch) batched.set(w.ex, [...(batched.get(w.ex) ?? []), w.subject]);
    for (const [ex, subjects] of batched) {
      for (const subject of subjects)
        summary.extracted.push({ extractor: ex.id, producer: ex.producer, subject, stage });
      if (dryRun && ex.producer === 'llm') continue;
      const blocked = budgetBlock(ex);
      if (blocked) {
        summary.budgetStopped = true;
        for (const subject of subjects) fallBack(ex, subject, blocked);
        continue;
      }
      let results: Map<string, ExtractResult | Error>;
      try {
        results = await (ex.runBatch as NonNullable<Extractor['runBatch']>)(
          subjects,
          facts,
          ctx,
        );
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        results = new Map(subjects.map((s) => [s, err]));
      }
      for (const subject of subjects) {
        const r = results.get(subject) ?? new Error('no result for subject');
        if (r instanceof Error) fallBack(ex, subject, r);
        else record(ex, subject, r);
      }
    }
    const single = work.filter((w) => !w.ex.runBatch);
    for (const w of single.filter((w) => w.ex.producer === 'code')) await runOne(w);
    await pool(
      single.filter((w) => w.ex.producer === 'llm'),
      concurrency,
      runOne,
    );
    if (work.length && !dryRun) {
      const failed = summary.failed.length - failedBefore;
      log(
        `  stage ${stageNo}/${stages.length} done in ${((Date.now() - stageStart) / 1000).toFixed(1)}s${failed ? ` · ${failed} failed` : ''}${budget.spentUsd > 0 ? ` · LLM $${budget.spentUsd.toFixed(2)} of $${budget.limitUsd}` : ''}`,
      );
    }
  }
  if (budget.stopped) summary.budgetStopped = true;

  if (dryRun || opts.extractOnly) {
    log(
      dryRun
        ? 'Dry run: nothing extracted or recorded'
        : 'Extract only: Facts stored, no run recorded',
    );
    return summary;
  }

  // 4. Record, evaluate, write.
  const runId = newRunId(store);
  summary.runId = runId;
  store.insertRun({
    id: runId,
    commit: opts.commit ?? null,
    dirty: opts.dirty ?? false,
    params: {
      ...(opts.params ?? {}),
      scope,
      backend: ctx.backend,
      model: ctx.model,
      stats: {
        targets: selected.length,
        reused: summary.reused,
        llmReused: summary.llmReused,
        // Subjects the budget never let start were not calls: count them apart.
        llmCalls:
          summary.extracted.filter((w) => w.producer === 'llm').length -
          summary.failed.filter((f) => f.error === BUDGET_EXHAUSTED).length,
        avoidedUsd: +summary.avoidedUsd.toFixed(4),
        failed: summary.failed.filter((f) => f.error !== BUDGET_EXHAUSTED).length,
        notAsked: summary.failed.filter((f) => f.error === BUDGET_EXHAUSTED).length,
      },
    },
    checks: opts.checks.map((c) => c.id),
    status: 'running',
    llmCostUsd: 0,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  });
  store.writeTargets(runId, selected);

  const { active, expired } = partitionWaivers(
    opts.waivers ?? [],
    opts.today ?? new Date().toISOString().slice(0, 10),
  );
  summary.expiredWaivers = expired;
  const baseline = opts.baseline ?? new Set<string>();
  const recorded: RecordedFinding[] = [];
  const results: TargetResult[] = [];
  const measurements: Measurement[] = [];

  for (const check of opts.checks) {
    const targets = applicable.get(check.id) ?? [];
    const inCheck = new Set(targets.map((t) => t.id));
    const out = check.evaluate(targets, facts, ctx);
    const own = (kind: string, rows: { check: string; target: string }[]) => {
      for (const r of rows)
        if (r.check !== check.id || !inCheck.has(r.target))
          throw new Error(
            `check '${check.id}' returned a ${kind} for '${r.check}' on '${r.target}', which is not one of its targets in this run`,
          );
    };
    own('finding', out.findings ?? []);
    own('measurement', out.measurements ?? []);
    own('inputs entry', out.inputs ?? []);
    measurements.push(...(out.measurements ?? []));

    const byTarget = new Map<string, Finding[]>();
    for (const f of out.findings ?? [])
      byTarget.set(f.target, [...(byTarget.get(f.target) ?? []), f]);
    const inputsByTarget = new Map((out.inputs ?? []).map((i) => [i.target, i]));

    for (const t of targets) {
      const whole = wholeTargetWaiver(active, check.id, t.id);
      const previous = store.previousFindings(runId, check.id, t.id);
      const prevById = new Map(previous.map((p) => [findingDisplay(p), p]));
      const current: RecordedFinding[] = [];
      const seenIds = new Set<string>();
      for (const f of byTarget.get(t.id) ?? []) {
        const id = findingDisplay(f);
        if (seenIds.has(id))
          throw new Error(
            `check '${check.id}' returned the finding ${id} twice; use a discriminator to tell them apart`,
          );
        seenIds.add(id);
        const prev = prevById.get(id);
        current.push({
          ...f,
          fixHint: f.fixHint ?? null,
          state:
            whole || findingWaiver(active, f)
              ? 'waived'
              : f.baselined || baseline.has(id)
                ? 'baselined'
                : 'open',
          supersededBy: null,
          since: prev && prev.state !== 'resolved' ? prev.since : runId,
        });
      }
      const supersededBy = new Map(
        current
          .filter((f) => f.supersedes)
          .map((f) => [f.supersedes as string, findingDisplay(f)]),
      );
      const resolved: RecordedFinding[] = previous
        .filter((p) => p.state !== 'resolved' && !seenIds.has(findingDisplay(p)))
        .map((p) => ({
          ...p,
          state: 'resolved',
          supersededBy: supersededBy.get(findingDisplay(p)) ?? null,
        }));
      recorded.push(...current, ...resolved);

      const inputs: TargetInputs = inputsByTarget.get(t.id) ?? {
        check: check.id,
        target: t.id,
        fresh: current.every((f) => f.fresh),
        missing: [],
      };
      results.push(
        whole
          ? {
              check: check.id,
              target: t.id,
              status: 'pass',
              confirmed: true,
              fresh: inputs.fresh,
              reason: 'waived',
            }
          : (check.status ?? defaultStatus)(current, inputs),
      );
    }

    for (const t of selected)
      if (!inCheck.has(t.id))
        results.push({
          check: check.id,
          target: t.id,
          status: 'n/a',
          confirmed: true,
          fresh: true,
          reason: 'not-applicable',
        });

    const mine = results.filter((r) => r.check === check.id);
    const count = (s: string) => mine.filter((r) => r.status === s).length;
    log(
      `Evaluate ${check.id}: ${targets.length} targets · ${count('fail')} fail, ${count('pass')} pass, ${count('unknown')} unknown · ${recorded.filter((f) => f.check === check.id && f.state === 'open').length} open findings`,
    );
  }

  store.writeFindings(runId, recorded);
  store.writeResults(runId, results);
  store.writeMeasurements(runId, measurements);
  store.finishRun(runId, summary.failed.length ? 'partial' : 'ok', summary.llmCostUsd);
  log(
    `Recorded run ${runId}${summary.failed.length ? ' (partial: some extractions failed)' : ''}`,
  );
  return summary;
}
