import type { Budget } from '../types.ts';

/**
 * One LLM worker call, on any backend. A worker answers one prompt with JSON matching a schema,
 * optionally after exploring the project read-only, and reports every file whose contents it
 * saw. The backends differ only in how they run the call:
 *
 * - `claude-code` (default): the Claude Code CLI, headless (`claude -p`). Uses whatever login
 *   `claude` has on the machine.
 * - `anthropic`: the Claude API through `@anthropic-ai/sdk`, with factlock's own read-only tools.
 * - `openai`: any OpenAI-compatible chat completions endpoint (OpenAI, Gemini, OpenRouter, Ollama,
 *   LiteLLM, vLLM, Azure), with the same read-only tools.
 *
 * Every backend runs inside the run's shared budget: a call reserves its cap before it starts.
 */

export type BackendId = 'claude-code' | 'anthropic' | 'openai';
export const BACKENDS: BackendId[] = ['claude-code', 'anthropic', 'openai'];
export const DEFAULT_BACKEND: BackendId = 'claude-code';

export function parseBackend(value: string | undefined): BackendId {
  const v = (value ?? DEFAULT_BACKEND) as BackendId;
  if (!BACKENDS.includes(v))
    throw new Error(`unknown LLM backend '${value}' (known: ${BACKENDS.join(', ')})`);
  return v;
}

/** Why a worker did not start: the run budget has no money left for it. */
export const BUDGET_EXHAUSTED = 'run budget exhausted';

export const SYSTEM_PROMPT =
  'You are a careful code auditor. Follow the user instructions exactly and answer only with the requested JSON. Cite evidence as path:line using paths relative to the working directory.';

/** Provider messages that mean "stop sending work", not "this call failed". */
export const LIMIT_RE =
  /hit your [\w -]*limit|usage limit reached|usage_limit_reached|rate[ _]limit|insufficient_quota|credit balance is too low/i;

export interface LlmResult<T> {
  ok: boolean;
  output: T | null;
  costUsd: number;
  /** Project-relative paths of every file whose contents the worker saw. */
  readFiles: string[];
  error: string | null;
  /** A provider limit: no further worker should start. */
  limited: boolean;
  model: string;
}

export interface WorkerArgs {
  prompt: string;
  /** JSON Schema the answer must match. */
  schema: unknown;
  cwd: string;
  /** This worker's spend cap in USD. */
  maxUsd: number;
  /** `read`: may explore `cwd` read-only. `none`: a pure classification call. */
  tools: 'read' | 'none';
  /** The worker's event log is written here (and the prompt next to it). */
  logFile: string;
  model: string;
  /** Default `claude-code`. */
  backend?: BackendId;
  /** Default 20 minutes. */
  timeoutMs?: number;
  /** How long after SIGTERM to send SIGKILL (CLI backends). Default 10 seconds. */
  killAfterMs?: number;
  /** The run budget: the cap is lowered to what is left of it. */
  budget?: Budget;
}

/** A worker call that failed. It carries what the call cost, so the budget is still charged. */
export class LlmError extends Error {
  readonly costUsd: number;
  readonly limited: boolean;
  constructor(message: string, costUsd: number, limited = false) {
    super(message);
    this.name = 'LlmError';
    this.costUsd = costUsd;
    this.limited = limited;
  }
}

// ---------------------------------------------------------------- budget reservation

/** Workers running against each budget, and calls waiting for one of them to end. */
const holds = new WeakMap<Budget, { running: number; waiters: (() => void)[] }>();
const holdsOf = (budget: Budget) => {
  let h = holds.get(budget);
  if (!h) {
    h = { running: 0, waiters: [] };
    holds.set(budget, h);
  }
  return h;
};

/**
 * Reserves this worker's cap: the smaller of its own cap and what is left of the budget after
 * what running workers may still spend. While running workers hold everything left, it waits for
 * one to end (a worker rarely spends its whole cap). Returns 0 when nothing is left and no worker
 * is running, or when a provider limit has stopped LLM work.
 */
export async function reserve(budget: Budget, capUsd: number): Promise<number> {
  const h = holdsOf(budget);
  for (;;) {
    if (budget.stopped) return 0;
    const left = budget.limitUsd - budget.spentUsd - (budget.reservedUsd ?? 0);
    const cap = Math.min(capUsd, left);
    if (cap > 0) {
      budget.reservedUsd = (budget.reservedUsd ?? 0) + cap;
      h.running++;
      return cap;
    }
    if (h.running === 0) return 0;
    await new Promise<void>((resolve) => h.waiters.push(resolve));
  }
}

export function release(budget: Budget, cap: number): void {
  const h = holdsOf(budget);
  h.running--;
  // Reset at zero so float drift can't leave a phantom reservation.
  budget.reservedUsd = h.running ? (budget.reservedUsd ?? 0) - cap : 0;
  // Wake waiters on the next turn, after the caller has charged what the worker spent.
  const waiters = h.waiters.splice(0);
  setImmediate(() => {
    for (const w of waiters) w();
  });
}

/** Parses a JSON answer, tolerating a ```json fence around it. */
export function parseJson(text: string): unknown {
  const body = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- prices

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Cache reads; default a tenth of input. */
  cacheRead?: number;
  /** Cache writes; default 1.25 × input. */
  cacheWrite?: number;
}

/** Claude API list prices. Other models need FACTLOCK_PRICE (see `priceOf`). */
const PRICES: Record<string, Price> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-fable-5-1': { input: 10, output: 50 },
  'claude-fable-5': { input: 10, output: 50 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25 },
  'claude-opus-4-8': { input: 5, output: 25 },
  'claude-opus-4-7': { input: 5, output: 25 },
  'claude-opus-4-6': { input: 5, output: 25 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10 },
  'claude-sonnet-4-6': { input: 3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
  'claude-haiku-4-5': { input: 1, output: 5 },
};

/**
 * A conservative price for a model factlock has no price for, so the budget still bounds the
 * run. Set FACTLOCK_PRICE=<input>,<output> (USD per million tokens) for the real one.
 */
const UNKNOWN_PRICE: Price = { input: 5, output: 25 };

export function priceOf(model: string): Price {
  const env = process.env.FACTLOCK_PRICE;
  if (env) {
    const [i, o] = env.split(',').map(Number);
    if (Number.isFinite(i) && Number.isFinite(o)) return { input: i!, output: o! };
  }
  return PRICES[model] ?? UNKNOWN_PRICE;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export function costOf(model: string, u: Usage): number {
  const p = priceOf(model);
  return (
    (u.input * p.input +
      u.output * p.output +
      (u.cacheRead ?? 0) * (p.cacheRead ?? p.input / 10) +
      (u.cacheWrite ?? 0) * (p.cacheWrite ?? p.input * 1.25)) /
    1e6
  );
}
