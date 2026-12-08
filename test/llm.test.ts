import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { askClaude, runClaude } from '../src/llm/ask.ts';
import { LlmError } from '../src/llm/worker.ts';
import { collectSeenFiles, newSeenFiles, untrustedCitations } from '../src/llm/evidence.ts';
import type { Budget, Ctx } from '../src/types.ts';
import { tmpDir } from './helpers.ts';

describe('collectSeenFiles', () => {
  const root = tmpDir('llm');
  for (const f of ['src/a-b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), 'x\n');
  }
  const use = (id: string, name: string, input: Record<string, unknown>) => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name, input }] },
  });
  const result = (id: string, content: string) => ({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
  });

  it('counts Read files and content-mode Grep hits, not file-list results or files outside the root', () => {
    const seen = newSeenFiles();
    for (const ev of [
      use('1', 'Read', { file_path: path.join(root, 'src/c.ts') }),
      use('1b', 'Read', { file_path: '/etc/hosts' }),
      use('2', 'Grep', { pattern: 'x', output_mode: 'content' }),
      result('2', 'src/a-b.ts:12:const x = 1;\nsrc/a-b.ts-13-  more'),
      use('3', 'Grep', { pattern: 'x', output_mode: 'files_with_matches' }),
      result('3', 'src/d.ts'),
      use('4', 'Grep', { pattern: 'x', output_mode: 'content', path: 'src/e.ts' }),
      result('4', '3:const x = 1;'),
    ])
      collectSeenFiles(ev, root, seen);
    expect([...seen.files].sort()).toEqual(['src/a-b.ts', 'src/c.ts', 'src/e.ts']);
  });
});

describe('untrustedCitations', () => {
  const root = tmpDir('cite');
  fs.mkdirSync(path.join(root, 'app'));
  fs.writeFileSync(path.join(root, 'app/a.rb'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(root, 'app/b.rb'), 'one\n');
  const read = new Set(['app/a.rb']);

  it('trusts a file the worker read, with or without lines', () => {
    expect(untrustedCitations(['app/a.rb', 'app/a.rb:2', 'app/a.rb:1-3'], read, new Set(), root)).toEqual([]);
  });
  it('distrusts a file the worker neither read nor was given', () => {
    expect(untrustedCitations(['app/b.rb:1'], read, new Set(), root)).toEqual(['app/b.rb:1']);
  });
  it('trusts a file the prompt gave the worker', () => {
    expect(untrustedCitations(['app/b.rb:1'], read, new Set(['app/b.rb']), root)).toEqual([]);
  });
  it('distrusts lines past the end, non-numbers, and missing files', () => {
    expect(
      untrustedCitations(['app/a.rb:9', 'app/a.rb:2-9', 'app/a.rb:0', 'app/a.rb:x'], read, new Set(), root),
    ).toHaveLength(4);
    expect(untrustedCitations(['app/gone.rb:1'], new Set(['app/gone.rb']), new Set(), root)).toHaveLength(1);
  });
  it('does not check lines without a root', () => {
    expect(untrustedCitations(['app/a.rb:99'], read, new Set())).toEqual([]);
  });
});

/** A fake `claude` binary: a shell script that answers with the given stream lines. */
function fakeClaude(dir: string, script: string): void {
  const bin = path.join(dir, 'fake-claude');
  fs.writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(bin, 0o755);
  process.env.FACTLOCK_CLAUDE_BIN = bin;
}

describe('runClaude', () => {
  afterEach(() => {
    delete process.env.FACTLOCK_CLAUDE_BIN;
  });
  const args = (dir: string, extra: Partial<Parameters<typeof runClaude>[0]> = {}) => ({
    prompt: 'p',
    schema: {},
    cwd: dir,
    maxUsd: 1,
    tools: 'none' as const,
    model: 'm',
    logFile: path.join(dir, `log-${Math.random()}.jsonl`),
    ...extra,
  });

  it('fails the worker, not the caller, when the binary cannot start', async () => {
    const dir = tmpDir('llm');
    process.env.FACTLOCK_CLAUDE_BIN = path.join(dir, 'nope');
    const r = await runClaude(args(dir));
    expect(r).toMatchObject({ ok: false, output: null, costUsd: 0 });
    expect(r.error).toContain('ENOENT');
  });

  it('kills a worker that ignores SIGTERM after the timeout', async () => {
    const dir = tmpDir('llm');
    fakeClaude(dir, "trap '' TERM\nexec sleep 30");
    const r = await runClaude(args(dir, { timeoutMs: 100, killAfterMs: 100 }));
    expect(r.ok).toBe(false);
  });

  it('caps a worker at what is left of the budget and frees the cap when it ends', async () => {
    const dir = tmpDir('llm');
    fakeClaude(dir, `echo "$@" > ${dir}/args`);
    const budget: Budget = { limitUsd: 1, spentUsd: 0.75, stopped: null };
    await runClaude(args(dir, { budget }));
    expect(fs.readFileSync(path.join(dir, 'args'), 'utf8')).toContain('--max-budget-usd 0.25');
    expect(budget.reservedUsd).toBe(0);
  });

  it('waits for a running worker instead of failing when it holds the rest of the budget', async () => {
    const dir = tmpDir('llm');
    fakeClaude(
      dir,
      `cat >/dev/null\necho x >> ${dir}/calls\nsleep 0.2\necho '{"type":"result","structured_output":{},"total_cost_usd":0.1}'`,
    );
    const budget: Budget = { limitUsd: 1, spentUsd: 0, stopped: null };
    const results = await Promise.all([runClaude(args(dir, { budget })), runClaude(args(dir, { budget }))]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(budget.reservedUsd).toBe(0);
  });

  it('does not start a waiting worker after a provider limit stops LLM work', async () => {
    const dir = tmpDir('llm');
    fakeClaude(
      dir,
      `cat >/dev/null\necho x >> ${dir}/calls\nsleep 0.2\necho '{"type":"result","structured_output":{},"total_cost_usd":0.1}'`,
    );
    const budget: Budget = { limitUsd: 1, spentUsd: 0, stopped: null };
    const first = runClaude(args(dir, { budget }));
    const second = runClaude(args(dir, { budget }));
    setTimeout(() => {
      budget.stopped = 'account limit';
    }, 50);
    const [a, b] = await Promise.all([first, second]);
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: false, error: 'account limit' });
  });

  it('does not start a worker when nothing is left and none is running', async () => {
    const dir = tmpDir('llm');
    const r = await runClaude(args(dir, { budget: { limitUsd: 1, spentUsd: 1, stopped: null } }));
    expect(r).toMatchObject({ ok: false, costUsd: 0, error: 'run budget exhausted' });
  });

  it('recognises a usage-limit result as a provider limit', async () => {
    const dir = tmpDir('llm');
    const line = JSON.stringify({ type: 'result', is_error: true, api_error: 'usage_limit_reached', result: "You've hit your 5-hour limit · resets 1am", total_cost_usd: 0 });
    fs.writeFileSync(path.join(dir, 'out.jsonl'), `${line}\n`);
    fakeClaude(dir, `cat >/dev/null\ncat ${dir}/out.jsonl`);
    const r = await runClaude(args(dir));
    expect(r).toMatchObject({ ok: false, limited: true });
  });

  it('accepts JSON in the plain result text', async () => {
    const dir = tmpDir('llm');
    const line = JSON.stringify({ type: 'result', result: '```json\n{"a":1}\n```', total_cost_usd: 0.01 });
    fs.writeFileSync(path.join(dir, 'out.jsonl'), `${line}\n`);
    fakeClaude(dir, `cat >/dev/null\ncat ${dir}/out.jsonl`);
    const r = await runClaude<{ a: number }>(args(dir));
    expect(r.output).toEqual({ a: 1 });
  });
});

describe('askClaude', () => {
  afterEach(() => {
    delete process.env.FACTLOCK_CLAUDE_BIN;
  });
  const ctxFor = (root: string): Ctx => ({
    root,
    options: {},
    scratchDir: path.join(root, '.scratch'),
    budget: { limitUsd: 5, spentUsd: 0, stopped: null },
    log: () => {},
    previousPayload: () => undefined,
    backend: 'claude-code',
    model: 'm',
  });

  it('turns the files a worker read into deps and marks unbacked citations suspect', async () => {
    const root = tmpDir('ask');
    fs.writeFileSync(path.join(root, 'a.ts'), 'one\ntwo\n');
    fs.writeFileSync(path.join(root, 'b.ts'), 'one\n');
    const read = JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: '1', name: 'Read', input: { file_path: path.join(root, 'a.ts') } }] },
    });
    const res = JSON.stringify({
      type: 'result',
      structured_output: { ok: false, evidence: ['a.ts:2', 'b.ts:1'] },
      total_cost_usd: 0.02,
    });
    fakeClaude(root, `cat >/dev/null\necho '${read}'\necho '${res}'`);
    const r = await askClaude(ctxFor(root), { name: 'x/y', prompt: 'p', schema: {} });
    expect(r.deps.map((d) => d.ref)).toEqual(['a.ts']);
    expect(r.untrusted).toEqual(['b.ts:1']);
    expect(r.status).toBe('suspect');
    expect(r.costUsd).toBe(0.02);
  });

  it('throws an LlmError carrying the cost of a failed call', async () => {
    const root = tmpDir('ask');
    fakeClaude(root, `cat >/dev/null\necho '{"type":"result","is_error":true,"result":"boom","total_cost_usd":0.3}'`);
    const e = await askClaude(ctxFor(root), { name: 'x', prompt: 'p', schema: {} }).catch((x) => x);
    expect(e).toBeInstanceOf(LlmError);
    expect(e.costUsd).toBe(0.3);
  });
});
