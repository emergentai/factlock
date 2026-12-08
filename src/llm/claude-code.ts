import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { collectSeenFiles, newSeenFiles } from './evidence.ts';
import {
  LIMIT_RE,
  type LlmResult,
  parseJson,
  SYSTEM_PROMPT,
  type WorkerArgs,
} from './worker.ts';

/**
 * The `claude-code` backend: each worker is a headless, read-only Claude Code agent
 * (`claude -p`) that can explore the project with Read, Grep and Glob, and must answer with JSON
 * matching a schema. Every file it reads is captured from its event stream, so the answer can be
 * cached against exactly those files.
 *
 * Authentication is whatever `claude` uses on this machine: a Claude login, `ANTHROPIC_API_KEY`,
 * `CLAUDE_CODE_OAUTH_TOKEN`, or a gateway through `ANTHROPIC_BASE_URL`. `FACTLOCK_CLAUDE_BIN`
 * overrides the binary.
 */

const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const TIMEOUT_MS = 20 * 60 * 1000;
/** How long a worker gets to exit after SIGTERM before it is killed. */
const KILL_GRACE_MS = 10_000;
/** How long to wait for output pipes to close after exit; a grandchild can hold them open. */
const CLOSE_GRACE_MS = 5_000;

/** One headless `claude -p` worker with spend cap `cap`. Never throws; check `ok`. */
export function runClaudeCode<T>(args: WorkerArgs, cap: number): Promise<LlmResult<T>> {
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
