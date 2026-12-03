import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileDep } from '../facts.ts';
import type { Budget, Ctx, Dep, ExtractResult } from '../types.ts';
import {
  collectSeenFiles,
  newSeenFiles,
  untrustedCitations,
} from './evidence.ts';

/**
 * LLM workers on the Claude Code CLI (`claude -p`). Each worker is a headless, read-only agent
 * that can explore the project with Read, Grep and Glob, and must answer with JSON matching a
 * schema. Every file it reads is captured from its event stream, so the answer can be cached
 * against exactly those files.
 *
 * Authentication is whatever `claude` uses on this machine: a Claude login, `ANTHROPIC_API_KEY`,
 * or a gateway through `ANTHROPIC_BASE_URL`. `FACTLOCK_CLAUDE_BIN` overrides the binary.
 */

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const LIMIT_RE =
  /hit your [\w -]*limit|usage limit reached|usage_limit_reached|rate[ _]limit/i;
const TIMEOUT_MS = 20 * 60 * 1000;
/** How long a worker gets to exit after SIGTERM before it is killed. */
const KILL_GRACE_MS = 10_000;
/** How long to wait for output pipes to close after exit; a grandchild can hold them open. */
const CLOSE_GRACE_MS = 5_000;
const SYSTEM_PROMPT =
  'You are a careful code auditor. Follow the user instructions exactly and answer only with the requested JSON. Cite evidence as path:line using paths relative to the working directory.';

/** Why a worker did not start: the run budget has no money left for it. */
export const BUDGET_EXHAUSTED = 'run budget exhausted';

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
async function reserve(budget: Budget, capUsd: number): Promise<number> {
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

function release(budget: Budget, cap: number): void {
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

// ---------------------------------------------------------------- one worker

export interface RunClaudeArgs {
  prompt: string;
  /** JSON Schema the answer must match. */
  schema: unknown;
  cwd: string;
  /** This worker's spend cap in USD. */
  maxUsd: number;
  /** `read`: may explore `cwd` read-only. `none`: a pure classification call. */
  tools: 'read' | 'none';
  /** The worker's full event stream is written here (and the prompt next to it). */
  logFile: string;
  model: string;
  /** Default 20 minutes. */
  timeoutMs?: number;
  /** How long after SIGTERM to send SIGKILL. Default 10 seconds. */
  killAfterMs?: number;
  /** The run budget: the cap is lowered to what is left of it. */
  budget?: Budget;
}

/** One headless `claude -p` worker. Never throws for a worker failure; check `ok`. */
export async function runClaude<T>(args: RunClaudeArgs): Promise<LlmResult<T>> {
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
    return await startWorker<T>(args, cap);
  } finally {
    if (budget) release(budget, cap);
  }
}

function startWorker<T>(args: RunClaudeArgs, cap: number): Promise<LlmResult<T>> {
  fs.mkdirSync(path.dirname(args.logFile), { recursive: true });
  fs.writeFileSync(args.logFile.replace(/\.jsonl$/, '.prompt.md'), args.prompt);
  // A bare `claude -p` loads project settings, skills and every tool definition: tens of
  // thousands of tokens of fixed cost per call. Workers get only what they need.
  const cli = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--json-schema',
    JSON.stringify(args.schema),
    '--model',
    args.model,
    '--no-session-persistence',
    '--max-budget-usd',
    String(cap),
    '--strict-mcp-config',
    '--tools',
    args.tools === 'read' ? READ_TOOLS.join(',') : '',
    '--disable-slash-commands',
    '--system-prompt',
    SYSTEM_PROMPT,
    '--setting-sources',
    '',
  ];
  return new Promise((resolve) => {
    const child = spawn(process.env.FACTLOCK_CLAUDE_BIN || 'claude', cli, {
      cwd: args.cwd,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = fs.createWriteStream(args.logFile);
    let buf = '';
    let err = '';
    const seen = newSeenFiles();
    let result: Record<string, unknown> | null = null;
    const timers: NodeJS.Timeout[] = [];
    let settled = false;
    // A worker that fails to start, hangs or ignores SIGTERM must still settle.
    const settle = (value: LlmResult<T>) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      out.end();
      resolve(value);
    };
    const failed = (error: string): LlmResult<T> => ({
      ok: false,
      output: null,
      costUsd: (result as { total_cost_usd?: number } | null)?.total_cost_usd ?? 0,
      readFiles: [...seen.files].sort(),
      error,
      limited: false,
      model: args.model,
    });
    timers.push(
      setTimeout(() => {
        child.kill('SIGTERM');
        timers.push(
          setTimeout(() => child.kill('SIGKILL'), args.killAfterMs ?? KILL_GRACE_MS),
        );
      }, args.timeoutMs ?? TIMEOUT_MS),
    );
    child.on('error', (e) => settle(failed(e.message)));
    child.on('exit', (code, signal) => {
      timers.push(
        setTimeout(
          () => settle(failed(`exit ${signal ?? code}; output did not close`)),
          CLOSE_GRACE_MS,
        ),
      );
    });
    const handle = (line: string) => {
      if (!line.trim()) return;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      collectSeenFiles(ev, args.cwd, seen);
      if (ev.type === 'result') result = ev;
    };
    child.stdout.on('data', (d: Buffer) => {
      if (settled) return;
      out.write(d);
      buf += d.toString();
      let i = buf.indexOf('\n');
      while (i >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
        i = buf.indexOf('\n');
      }
    });
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString();
    });
    child.on('close', (code) => {
      handle(buf);
      const r = result as {
        is_error?: boolean;
        result?: unknown;
        subtype?: string;
        structured_output?: unknown;
        total_cost_usd?: number;
      } | null;
      // Some models put the JSON in the plain result text instead of the structured channel.
      const parsed =
        r?.structured_output ??
        (typeof r?.result === 'string' ? parseJson(r.result) : null);
      const ok = code === 0 && !!r && !r.is_error && parsed != null;
      const message = r?.is_error && typeof r.result === 'string' ? r.result.trim() : null;
      settle({
        ok,
        output: ok ? (parsed as T) : null,
        costUsd: r?.total_cost_usd ?? 0,
        readFiles: [...seen.files].sort(),
        error: ok
          ? null
          : message?.slice(0, 200) ||
            [r?.subtype, err.trim().split('\n').at(-1)].filter(Boolean).join(': ') ||
            `exit ${code}`,
        limited: LIMIT_RE.test(
          `${message ?? ''} ${(r as { api_error?: string } | null)?.api_error ?? ''} ${err}`,
        ),
        model: args.model,
      });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(args.prompt);
  });
}

function parseJson(text: string): unknown {
  const body = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export const safeName = (s: string): string =>
  s.replace(/[^A-Za-z0-9._@-]+/g, '_').slice(0, 180);

// ---------------------------------------------------------------- the extractor helper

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
 * Asks a Claude Code worker, within the run's budget, and returns a ready-to-store extractor
 * result: the answer as payload, every file the worker read (plus `provided` and `deps`) as
 * dependencies, and `status: 'suspect'` when a citation does not hold up. Throws `LlmError` when
 * the worker fails, which the runner turns into a stale fallback.
 *
 * ```ts
 * async run(subject, facts, ctx) {
 *   return askClaude(ctx, { name: `judge/${subject}`, prompt, schema });
 * }
 * ```
 */
export async function askClaude<T>(ctx: Ctx, o: AskOptions<T>): Promise<AskResult<T>> {
  const r = await runClaude<T>({
    prompt: o.prompt,
    schema: o.schema,
    cwd: ctx.root,
    maxUsd: o.maxUsd ?? 1,
    tools: o.tools ?? 'read',
    logFile: path.join(ctx.scratchDir, 'logs', `${safeName(o.name)}.jsonl`),
    model: ctx.model,
    timeoutMs: o.timeoutMs,
    budget: ctx.budget,
  });
  if (!r.ok || r.output == null) {
    if (r.limited) ctx.budget.stopped = r.error ?? 'provider limit';
    throw new LlmError(r.error ?? 'worker failed', r.costUsd, r.limited);
  }
  const provided = new Set(o.provided ?? []);
  const files = [...new Set([...provided, ...r.readFiles])].sort();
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
