import path from 'node:path';
import { fileDep } from '../facts.ts';
import type { Ctx, Dep, ExtractResult } from '../types.ts';
import { runAnthropic, runOpenAi } from './api.ts';
import { runClaudeCode } from './claude-code.ts';
import { untrustedCitations } from './evidence.ts';
import {
  type BackendId,
  BUDGET_EXHAUSTED,
  DEFAULT_BACKEND,
  LlmError,
  type LlmResult,
  release,
  reserve,
  type WorkerArgs,
} from './worker.ts';

/** One worker call on `args.backend`, within the run budget. Never throws; check `ok`. */
export async function runWorker<T>(args: WorkerArgs): Promise<LlmResult<T>> {
  const budget = args.budget;
  const cap = budget ? await reserve(budget, args.maxUsd) : args.maxUsd;
  if (cap <= 0)
    return {
      ok: false,
      output: null,
      costUsd: 0,
      readFiles: [],
      error: budget?.stopped || BUDGET_EXHAUSTED,
      limited: false,
      model: args.model,
    };
  try {
    const backend: BackendId = args.backend ?? DEFAULT_BACKEND;
    if (backend === 'anthropic') return await runAnthropic<T>(args, cap);
    if (backend === 'openai') return await runOpenAi<T>(args, cap);
    return await runClaudeCode<T>(args, cap);
  } finally {
    if (budget) release(budget, cap);
  }
}

/** A Claude Code worker (the `claude-code` backend). Kept for 0.1 callers. */
export const runClaude = <T>(args: WorkerArgs): Promise<LlmResult<T>> =>
  runWorker<T>({ ...args, backend: 'claude-code' });

export const safeName = (s: string): string =>
  s.replace(/[^A-Za-z0-9._@-]+/g, '_').slice(0, 180);

export interface AskOptions<T> {
  /** Names the log files, e.g. `${extractor.id}/${subject}`. */
  name: string;
  prompt: string;
  /** JSON Schema for the answer. */
  schema: unknown;
  /** Default `read`. */
  tools?: 'read' | 'none';
  /** Per-call cap in USD. Default 1. */
  maxUsd?: number;
  /**
   * Project-relative files whose content you put in the prompt. They become dependencies, and
   * citations of them are trusted even if the worker never opened them.
   */
  provided?: string[];
  /** Extra dependencies, typically slices of earlier Facts the prompt was built from. */
  deps?: Dep[];
  /** The `path:line` citations in an answer. Default: `answer.evidence` if it is a string array. */
  citations?: (answer: T) => string[];
  timeoutMs?: number;
}

export interface AskResult<T> extends ExtractResult<T> {
  /** Every citation in the answer. */
  citations: string[];
  /** The citations the worker cannot have checked. Non-empty means `status: 'suspect'`. */
  untrusted: string[];
  readFiles: string[];
}

const defaultCitations = (answer: unknown): string[] => {
  const e = (answer as { evidence?: unknown } | null)?.evidence;
  return Array.isArray(e) ? e.filter((x): x is string => typeof x === 'string') : [];
};

/**
 * Asks an LLM worker on the run's backend (`ctx.backend`), within the run's budget, and returns
 * a ready-to-store extractor result: the answer as payload, every file the worker read (plus
 * `provided` and `deps`) as dependencies, and `status: 'suspect'` when a citation does not hold
 * up. Throws `LlmError` when the worker fails, which the runner turns into a stale fallback.
 *
 * ```ts
 * async run(subject, facts, ctx) {
 *   return askLLM(ctx, { name: `judge/${subject}`, prompt, schema });
 * }
 * ```
 */
export async function askLLM<T>(ctx: Ctx, o: AskOptions<T>): Promise<AskResult<T>> {
  const r = await runWorker<T>({
    prompt: o.prompt,
    schema: o.schema,
    cwd: ctx.root,
    maxUsd: o.maxUsd ?? 1,
    tools: o.tools ?? 'read',
    logFile: path.join(ctx.scratchDir, 'logs', `${safeName(o.name)}.jsonl`),
    model: ctx.model,
    backend: (ctx.backend as BackendId | undefined) ?? DEFAULT_BACKEND,
    timeoutMs: o.timeoutMs,
    budget: ctx.budget,
  });
  if (!r.ok || r.output == null) {
    if (r.limited) ctx.budget.stopped = r.error ?? 'provider limit';
    throw new LlmError(r.error ?? 'worker failed', r.costUsd, r.limited);
  }
  const provided = new Set(o.provided ?? []);
  // factlock's own store and git internals change every run: never let them key an answer.
  const files = [...new Set([...provided, ...r.readFiles])]
    .filter((f) => !/^(\.git|\.factlock)(\/|$)/.test(f))
    .sort();
  const citations = (o.citations ?? defaultCitations)(r.output);
  const untrusted = untrustedCitations(citations, new Set(r.readFiles), provided, ctx.root);
  return {
    payload: r.output,
    deps: [...files.map((f) => fileDep(ctx.root, f)), ...(o.deps ?? [])],
    status: untrusted.length ? 'suspect' : 'ok',
    costUsd: r.costUsd,
    model: r.model,
    citations,
    untrusted,
    readFiles: r.readFiles,
  };
}

/** `askLLM` under its 0.1 name. It uses the run's backend, which is Claude Code by default. */
export const askClaude = askLLM;
