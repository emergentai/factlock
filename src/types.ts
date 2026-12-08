/**
 * The vocabulary of factlock. Everything a check returns, everything the runner records, and
 * everything a plugin author implements is declared here.
 */

/**
 * The unit every result is reported on: a file, an API endpoint, a package, a database table.
 * Your config decides what a target is. Its `id` must be stable across runs, because finding
 * history (new, still open, resolved) is tracked per target id.
 */
export interface Target {
  /** Stable, unique id, e.g. `src/server.ts`, `POST /users`, `Mutation.createUser`. */
  id: string;
  /** Free-form category, used for grouping in reports (`endpoint`, `file`, ...). */
  kind?: string;
  /** Anything extractors may need. Stored as the target's Fact, so extractors can depend on it. */
  meta?: Record<string, unknown>;
}

/**
 * An input a Fact consumed. When every input still hashes the same, the Fact is reused.
 *
 * - `file`: a file under the project root, with the sha256 of its content.
 * - `slice`: part of another extractor's output, `<extractor>/<subject>#<dot.path>`. Depending on
 *   a slice instead of a whole Fact means unrelated changes upstream do not invalidate you.
 * - `pinned`: an immutable external reference (a time window, a commit, a dataset version).
 *   It is always considered valid: the same ref always means the same data.
 */
export interface Dep {
  type: 'file' | 'slice' | 'pinned';
  ref: string;
  hash: string;
}

/** A Fact as the run sees it. */
export interface FactRef<P = unknown> {
  /** sha256 of the payload; also the blob's file name. */
  key: string;
  extractor: string;
  subject: string;
  payload: P;
  /** `suspect` when the producer could not back its answer, e.g. an LLM cited a file it never read. */
  status: 'ok' | 'suspect';
  /** false when the Fact's inputs changed and refreshing it failed: the result is stale. */
  fresh: boolean;
}

/** The Facts available to this run, filled stage by stage. */
export interface FactView {
  get<P = unknown>(extractor: string, subject: string): FactRef<P> | undefined;
  all<P = unknown>(extractor: string): FactRef<P>[];
}

/** The run's LLM spend. Shared by every worker so parallel workers cannot overshoot it together. */
export interface Budget {
  limitUsd: number;
  spentUsd: number;
  /** What running workers may still spend. */
  reservedUsd?: number;
  /** Set when a provider limit stops all LLM work for the rest of the run. */
  stopped: string | null;
}

/** What extractors and checks receive. */
export interface Ctx {
  /** Absolute project root. File deps are relative to it. */
  root: string;
  /** Free-form options from the config or the CLI (`--option key=value`). */
  options: Record<string, string | undefined>;
  /** Directory for logs and scratch files of this run. */
  scratchDir: string;
  /** The run's LLM budget. */
  budget: Budget;
  /** One-line progress messages. */
  log: (msg: string) => void;
  /**
   * The newest stored payload of `extractor` for `subject`, of any version and whether or not
   * its inputs still match. Useful as a hint to an LLM worker ("here is what you said last
   * time"); it is not recorded as an input of the new Fact.
   */
  previousPayload<P = unknown>(extractor: string, subject: string): P | undefined;
  /** Model for LLM workers (config `model`, `FACTLOCK_MODEL`, or the default). */
  model: string;
  /** LLM backend: `claude-code` (default), `anthropic` or `openai`. */
  backend: string;
}

export interface ExtractResult<P = unknown> {
  payload: P;
  /** Every input the payload was derived from. Missing a dep means a stale cache. */
  deps: Dep[];
  /** `suspect` when the payload cannot be fully trusted (see `FactRef.status`). */
  status?: 'ok' | 'suspect';
  costUsd?: number;
  /** Set by batch extractors that already charged their cost to `ctx.budget`. */
  costCounted?: boolean;
  model?: string;
}

/**
 * One step that turns inputs into a Fact for one subject. Slow work (parsing, network, LLM calls)
 * belongs here, never in `Check.evaluate`.
 */
export interface Extractor<P = unknown> {
  /** Unique across all checks of a config. Must not contain `/`. */
  id: string;
  /** Part of the cache key: bump it to invalidate every Fact this extractor produced. */
  version: string;
  /** `llm` extractors run in a worker pool and count against the budget. */
  producer: 'code' | 'llm';
  /** false for cheap code steps: they re-run every run (their output is still stored and deduplicated). */
  cached: boolean;
  /** Stages run in ascending order; a later stage may read earlier stages' Facts. */
  stage: number;
  /**
   * Subjects to extract for one target. Two targets that return the same subject share one Fact,
   * which is how work is shared, e.g. one resolver file behind several endpoints.
   */
  subjects(target: Target, facts: FactView, ctx: Ctx): string[];
  run(subject: string, facts: FactView, ctx: Ctx): Promise<ExtractResult<P>>;
  /** Optional: all of a stage's subjects at once. Return a result or an Error per subject. */
  runBatch?(
    subjects: string[],
    facts: FactView,
    ctx: Ctx,
  ): Promise<Map<string, ExtractResult<P> | Error>>;
}

export type Severity = 'high' | 'medium' | 'low';

/**
 * The identity of a finding. It never contains line numbers or paths that move when code is
 * edited, so a finding keeps its identity (and history) across runs.
 */
export interface FindingId {
  check: string;
  target: string;
  /** Where in the target, e.g. an argument name, a function name, a config key. May be ''. */
  locus: string;
  /** The rule that failed. */
  rule: string;
  /** Disambiguates several failures of one rule at one locus. Usually ''. */
  discriminator: string;
}

/**
 * - `open`: needs fixing.
 * - `resolved`: produced by the previous run, not by this one.
 * - `waived`: an active waiver covers it.
 * - `baselined`: an existing violation you accepted (baseline file, or set by the check). Debt,
 *   not a failure.
 */
export type FindingState = 'open' | 'resolved' | 'waived' | 'baselined';

export interface Finding extends FindingId {
  /** false when the check could not prove it (e.g. the LLM's evidence did not hold up). */
  confirmed: boolean;
  /** false when it was built on a stale Fact. */
  fresh: boolean;
  severity: Severity | null;
  /** One-line human summary. */
  message: string;
  /** Check-specific JSON, shown by `explain`. */
  detail?: unknown;
  /** Fact keys and `path:line` citations behind the finding. */
  evidence: string[];
  fixHint?: string | null;
  /** Display identity of an earlier finding this one replaces (e.g. after reclassification). */
  supersedes?: string;
  /** Set by a check to accept this finding as existing debt; the value says why (e.g. a list name). */
  baselined?: string;
}

export interface RecordedFinding extends Finding {
  state: FindingState;
  supersededBy: string | null;
  /** Id of the first run that reported this finding. */
  since: string;
}

/** What a check knew when it judged one target. */
export interface TargetInputs {
  check: string;
  target: string;
  /** false when any Fact behind the result was stale. */
  fresh: boolean;
  /** Inputs that had no usable Fact. A target with missing inputs and no findings is `unknown`. */
  missing: string[];
  /** Check-specific flags its `status` may read. */
  flags?: Record<string, boolean>;
  counts?: Record<string, number>;
}

export type ResultStatus = 'pass' | 'fail' | 'n/a' | 'unknown';

export interface TargetResult {
  check: string;
  target: string;
  status: ResultStatus;
  /** false when the status rests on findings or Facts that are not confirmed. */
  confirmed: boolean;
  fresh: boolean;
  reason: string;
}

/** A number a check records about a target (e.g. traffic, complexity, coverage). */
export interface Measurement {
  check: string;
  target: string;
  metric: string;
  value: number;
  /** What the number covers, e.g. `2026-11-01/2026-11-30`. */
  window: string;
  source: string;
}

export interface EvaluateOutput {
  findings?: Finding[];
  measurements?: Measurement[];
  /** Per-target inputs. A target without an entry is treated as fresh with nothing missing. */
  inputs?: TargetInputs[];
}

/** A check: a set of extractors, plus pure functions that turn Facts into results. */
export interface Check {
  /** Unique id, used in finding identities and `--checks`. Must not contain `|`. */
  id: string;
  /** Short human description, shown in reports. */
  description?: string;
  /** false: the runner records `n/a` for this target. Defaults to every target. */
  appliesTo?(target: Target): boolean;
  extractors: Extractor[];
  /** Pure: no I/O, no LLM. Gets every applicable target in scope at once. */
  evaluate(targets: Target[], facts: FactView, ctx: Ctx): EvaluateOutput;
  /**
   * Pure: the status of one target from its non-resolved findings, after waivers and baseline.
   * Defaults to `defaultStatus`.
   */
  status?(findings: RecordedFinding[], inputs: TargetInputs): TargetResult;
}

/**
 * A reviewed decision not to fix something. Without `locus` and `rule` it waives the whole
 * target for that check. Expired waivers stop applying and are reported.
 */
export interface Waiver {
  check: string;
  /** Target ids; `*` matches any run of characters. */
  targets: string[];
  locus?: string;
  rule?: string;
  discriminator?: string;
  owner: string;
  reason: string;
  /** YYYY-MM-DD. The waiver applies through this day. */
  expires: string;
}
