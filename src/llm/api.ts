import fs from 'node:fs';
import path from 'node:path';
import { globToRegExp, isTextFile, listFiles } from '../files.ts';
import {
  costOf,
  LIMIT_RE,
  type LlmResult,
  parseJson,
  SYSTEM_PROMPT,
  type Usage,
  type WorkerArgs,
} from './worker.ts';

/**
 * The API backends (`anthropic`, `openai`). factlock runs the agent loop itself, with three
 * read-only tools sandboxed to the project root. Because factlock executes every tool call, it
 * knows exactly which files the model saw, so evidence tracking works the same as with Claude
 * Code: every file read becomes a dependency, and citations of unread files are not trusted.
 */

const MAX_TURNS = 40;
const MAX_TOOL_OUTPUT = 60_000;
const GREP_LIMIT = 200;
const TIMEOUT_MS = 20 * 60 * 1000;

interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

const TOOLS: ToolDef[] = [
  {
    name: 'read_file',
    description:
      'Read a text file of the project, with line numbers. Paths are relative to the project root. Use start_line/end_line for large files.',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'integer' },
        end_line: { type: 'integer' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'grep',
    description:
      'Search file contents with a JavaScript regular expression. Returns matching lines as path:line:text. Optionally limit to files matching a glob such as "src/**/*.ts".',
    schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        glob: { type: 'string' },
        ignore_case: { type: 'boolean' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_files',
    description:
      'List project files (names only), optionally filtered by a glob such as "docs/**/*.md".',
    schema: {
      type: 'object',
      properties: { glob: { type: 'string' } },
      additionalProperties: false,
    },
  },
];

/** Runs one tool call inside `root`, recording the files whose contents the model saw. */
export function runTool(
  root: string,
  name: string,
  input: Record<string, unknown>,
  seen: Set<string>,
): string {
  const inRoot = (p: string): string | null => {
    const full = path.resolve(root, p);
    let real: string;
    try {
      real = fs.realpathSync(full);
    } catch {
      return null;
    }
    const rel = path.relative(fs.realpathSync(root), real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const norm = rel.split(path.sep).join('/');
    if (/(^|\/)(\.git|\.factlock)(\/|$)/i.test(norm)) return null;
    return norm;
  };
  if (name === 'read_file') {
    const rel = inRoot(String(input.path ?? ''));
    if (!rel || !fs.statSync(path.join(root, rel)).isFile())
      return `Error: no such file in the project: ${String(input.path)}`;
    if (!isTextFile(path.join(root, rel))) return `Error: ${rel} is not a text file`;
    const lines = fs.readFileSync(path.join(root, rel), 'utf8').split('\n');
    const a = Math.max(1, Number(input.start_line) || 1);
    const b = Math.min(lines.length, Number(input.end_line) || lines.length);
    seen.add(rel);
    let out = '';
    for (let i = a; i <= b; i++) {
      const line = `${String(i).padStart(5)}\t${lines[i - 1]}\n`;
      if (out.length + line.length > MAX_TOOL_OUTPUT) {
        out += `… truncated at line ${i - 1} of ${lines.length}; read on with start_line=${i}\n`;
        break;
      }
      out += line;
    }
    return out || '(empty file)';
  }
  if (name === 'grep') {
    let re: RegExp;
    try {
      re = new RegExp(String(input.pattern ?? ''), input.ignore_case ? 'i' : '');
    } catch (e) {
      return `Error: invalid regular expression: ${(e as Error).message}`;
    }
    const glob = input.glob ? globToRegExp(String(input.glob)) : null;
    const hits: string[] = [];
    for (const f of listFiles(root)) {
      if (glob && !glob.test(f)) continue;
      // A symlink out of the root (or into .git) is listed by git but must not be read.
      if (inRoot(f) === null) continue;
      const full = path.join(root, f);
      if (!isTextFile(full)) continue;
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      let any = false;
      for (const [i, l] of lines.entries())
        if (re.test(l)) {
          any = true;
          hits.push(`${f}:${i + 1}:${l.slice(0, 300)}`);
          if (hits.length >= GREP_LIMIT) break;
        }
      if (any) seen.add(f);
      if (hits.length >= GREP_LIMIT) {
        hits.push(`… stopped at ${GREP_LIMIT} matches; narrow the pattern or glob`);
        break;
      }
    }
    return hits.join('\n') || 'No matches.';
  }
  if (name === 'list_files') {
    const glob = input.glob ? globToRegExp(String(input.glob)) : null;
    const files = listFiles(root).filter((f) => !glob || glob.test(f));
    return files.slice(0, 2000).join('\n') + (files.length > 2000 ? `\n… ${files.length - 2000} more` : '');
  }
  return `Error: unknown tool ${name}`;
}

// ---------------------------------------------------------------- shared loop

interface Turn {
  /** Tool calls the model made this turn. */
  calls: { id: string; name: string; input: Record<string, unknown> }[];
  /** The final text, when the model made no tool call. */
  text: string | null;
  usage: Usage;
  error?: string;
}

interface Session {
  next(): Promise<Turn>;
  /** Appends tool results for the calls of the last turn. */
  answer(results: { id: string; content: string }[]): void;
}

async function loop<T>(
  args: WorkerArgs,
  cap: number,
  session: Session,
): Promise<LlmResult<T>> {
  fs.mkdirSync(path.dirname(args.logFile), { recursive: true });
  fs.writeFileSync(args.logFile.replace(/\.jsonl$/, '.prompt.md'), args.prompt);
  const log = fs.createWriteStream(args.logFile);
  const seen = new Set<string>();
  let cost = 0;
  const done = (r: Partial<LlmResult<T>>): LlmResult<T> => {
    log.end();
    return {
      ok: false,
      output: null,
      costUsd: cost,
      readFiles: [...seen].sort(),
      error: null,
      limited: false,
      model: args.model,
      ...r,
    };
  };
  const deadline = Date.now() + (args.timeoutMs ?? TIMEOUT_MS);
  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (Date.now() > deadline) return done({ error: 'timed out' });
      const t = await session.next();
      cost += costOf(args.model, t.usage);
      log.write(`${JSON.stringify({ turn, ...t })}\n`);
      if (t.error) return done({ error: t.error, limited: LIMIT_RE.test(t.error) });
      if (cost > cap) return done({ error: `call cap of $${cap.toFixed(2)} reached` });
      if (!t.calls.length) {
        const parsed = t.text == null ? null : parseJson(t.text);
        return parsed == null
          ? done({ error: 'the answer was not JSON' })
          : done({ ok: true, output: parsed as T });
      }
      const results = t.calls.map((c) => {
        const content = runTool(args.cwd, c.name, c.input, seen);
        log.write(`${JSON.stringify({ tool: c.name, input: c.input, bytes: content.length })}\n`);
        return { id: c.id, content };
      });
      session.answer(results);
    }
    return done({ error: `no answer after ${MAX_TURNS} turns` });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return done({ error: msg.slice(0, 300), limited: LIMIT_RE.test(msg) || /\b429\b/.test(msg) });
  }
}

const userPrompt = (args: WorkerArgs) =>
  args.tools === 'read'
    ? `${args.prompt}\n\nYou can read the project with the read_file, grep and list_files tools. When you are done, reply with only the JSON answer.`
    : `${args.prompt}\n\nReply with only the JSON answer.`;

// ---------------------------------------------------------------- anthropic

/**
 * The Claude API through `@anthropic-ai/sdk` (an optional peer dependency). Credentials are the
 * SDK's: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile;
 * `ANTHROPIC_BASE_URL` for a gateway. The answer is constrained with structured outputs.
 */
export async function runAnthropic<T>(args: WorkerArgs, cap: number): Promise<LlmResult<T>> {
  type Sdk = typeof import('@anthropic-ai/sdk');
  let mod: Sdk;
  try {
    mod = await import('@anthropic-ai/sdk');
  } catch {
    return {
      ok: false,
      output: null,
      costUsd: 0,
      readFiles: [],
      error: "the anthropic backend needs @anthropic-ai/sdk: npm install @anthropic-ai/sdk",
      limited: true,
      model: args.model,
    };
  }
  const Anthropic = mod.default;
  const client = new Anthropic({ maxRetries: 4, timeout: args.timeoutMs ?? TIMEOUT_MS });
  type Param = import('@anthropic-ai/sdk').default.MessageParam;
  type Block = import('@anthropic-ai/sdk').default.ContentBlock;
  const messages: Param[] = [{ role: 'user', content: userPrompt(args) }];
  const effort = process.env.FACTLOCK_EFFORT as 'low' | 'medium' | 'high' | undefined;
  const session: Session = {
    async next() {
      const res = await client.messages.create({
        model: args.model,
        max_tokens: 16000,
        system: SYSTEM_PROMPT,
        messages,
        ...(args.tools === 'read'
          ? {
              tools: TOOLS.map((t) => ({
                name: t.name,
                description: t.description,
                input_schema: t.schema as { type: 'object' },
              })),
            }
          : {}),
        output_config: {
          format: { type: 'json_schema', schema: args.schema as Record<string, unknown> },
          ...(effort ? { effort } : {}),
        },
      });
      messages.push({ role: 'assistant', content: res.content });
      const usage: Usage = {
        input: res.usage.input_tokens,
        output: res.usage.output_tokens,
        cacheRead: res.usage.cache_read_input_tokens ?? 0,
        cacheWrite: res.usage.cache_creation_input_tokens ?? 0,
      };
      if (res.stop_reason === 'refusal')
        return { calls: [], text: null, usage, error: 'the model declined the request' };
      if (res.stop_reason === 'max_tokens')
        return { calls: [], text: null, usage, error: 'the answer hit max_tokens' };
      const calls = (res.content as Block[])
        .filter((b) => b.type === 'tool_use')
        .map((b) => {
          const u = b as Extract<Block, { type: 'tool_use' }>;
          return { id: u.id, name: u.name, input: (u.input ?? {}) as Record<string, unknown> };
        });
      const text = (res.content as Block[])
        .filter((b) => b.type === 'text')
        .map((b) => (b as Extract<Block, { type: 'text' }>).text)
        .join('');
      return { calls, text, usage };
    },
    answer(results) {
      messages.push({
        role: 'user',
        content: results.map((r) => ({
          type: 'tool_result' as const,
          tool_use_id: r.id,
          content: r.content,
        })),
      });
    },
  };
  return loop<T>(args, cap, session);
}

// ---------------------------------------------------------------- openai-compatible

/**
 * Any OpenAI-compatible chat completions API. `OPENAI_BASE_URL` (default
 * https://api.openai.com/v1) and `OPENAI_API_KEY`. Works with Gemini's OpenAI endpoint,
 * OpenRouter, Ollama, LiteLLM, vLLM and Azure OpenAI. Set FACTLOCK_PRICE so the budget is right.
 */
export async function runOpenAi<T>(args: WorkerArgs, cap: number): Promise<LlmResult<T>> {
  const base = (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  const key = process.env.OPENAI_API_KEY ?? '';
  type Msg = Record<string, unknown>;
  const messages: Msg[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: userPrompt(args) },
  ];
  const session: Session = {
    async next() {
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key ? { authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          model: args.model,
          messages,
          ...(args.tools === 'read'
            ? {
                tools: TOOLS.map((t) => ({
                  type: 'function',
                  function: { name: t.name, description: t.description, parameters: t.schema },
                })),
              }
            : {}),
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'answer', schema: args.schema },
          },
        }),
        signal: AbortSignal.timeout(args.timeoutMs ?? TIMEOUT_MS),
      });
      const body = (await res.json().catch(() => null)) as {
        choices?: { message?: Msg; finish_reason?: string }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
        error?: { message?: string; code?: string };
      } | null;
      const usage: Usage = {
        input: body?.usage?.prompt_tokens ?? 0,
        output: body?.usage?.completion_tokens ?? 0,
      };
      if (!res.ok || !body?.choices?.[0]?.message)
        return {
          calls: [],
          text: null,
          usage,
          // 429 and quota errors are provider limits whatever their message says.
          error: `HTTP ${res.status}${res.status === 429 ? ' rate limit' : ''}: ${[body?.error?.code, body?.error?.message ?? res.statusText].filter(Boolean).join(' ')}`,
        };
      const msg = body.choices[0].message;
      messages.push(msg);
      const calls = ((msg.tool_calls as { id: string; function: { name: string; arguments: string } }[] | undefined) ?? []).map(
        (c) => ({
          id: c.id,
          name: c.function.name,
          input: (parseJson(c.function.arguments) ?? {}) as Record<string, unknown>,
        }),
      );
      return { calls, text: typeof msg.content === 'string' ? msg.content : null, usage };
    },
    answer(results) {
      for (const r of results) messages.push({ role: 'tool', tool_call_id: r.id, content: r.content });
    },
  };
  return loop<T>(args, cap, session);
}
