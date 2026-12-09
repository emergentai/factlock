import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tmpDir } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'dist', 'cli.js');

/** Copies an example into a fresh directory that can `import 'factlock'`. */
function example(name: string): string {
  const dir = tmpDir(`e2e-${name}`);
  fs.cpSync(path.join(REPO, 'examples', name), dir, {
    recursive: true,
    filter: (src) => !src.includes('.factlock'),
  });
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.symlinkSync(REPO, path.join(dir, 'node_modules', 'factlock'), 'dir');
  return dir;
}

function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('cli: todo-issues example', () => {
  it('runs, fails on a confirmed finding, explains it, and baselines it', () => {
    const dir = example('todo-issues');
    const first = cli(dir, ['run', '--quiet']);
    expect(first.code).toBe(1);
    expect(first.out).toContain('TODO without an issue reference: // TODO: handle SIGTERM gracefully');

    const report = JSON.parse(cli(dir, ['report', '--json']).out);
    const [finding] = report.findings;
    expect(finding.id).toMatch(/^todo-issue\|src\/server\.ts\|\|todo-without-issue\|[0-9a-f]{8}$/);

    const explain = cli(dir, ['explain', finding.id]);
    expect(explain.code).toBe(0);
    expect(explain.out).toContain('// TODO: handle SIGTERM gracefully');

    // A warm rerun reuses every Fact.
    const warm = cli(dir, ['run']);
    expect(warm.err).toContain('2 Facts reused');
    expect(warm.out).toContain('open since');

    expect(cli(dir, ['baseline']).code).toBe(0);
    expect(cli(dir, ['run', '--quiet']).code).toBe(0);

    // A new TODO is a new failure; the baselined one stays debt.
    fs.appendFileSync(path.join(dir, 'src/lib/math.ts'), '// TODO: overflow\n');
    const fresh = cli(dir, ['run']);
    expect(fresh.code).toBe(1);
    expect(fresh.err).toContain('1 Facts reused');
    const data = JSON.parse(cli(dir, ['report', '--json']).out);
    expect(data.findings.map((f: { target: string; state: string }) => `${f.target} ${f.state}`)).toEqual([
      'src/lib/math.ts open',
      'src/server.ts baselined',
    ]);
  });

  it('import brings in another store\'s answers, so the next run reuses them', () => {
    const pr = example('todo-issues');
    expect(cli(pr, ['run', '--quiet']).code).toBe(1);
    const main = example('todo-issues');
    const imported = cli(main, ['import', path.join(pr, '.factlock')]);
    expect(imported.code).toBe(0);
    expect(imported.err).toMatch(/Imported [1-9]\d* cached answers/);
    expect(cli(main, ['run']).err).toContain('2 Facts reused');
    expect(cli(main, ['import', path.join(pr, '.factlock')]).err).toContain('Imported 0 cached answers');
  });

  it('report --format html is one self-contained page with every open issue, escaped', () => {
    const dir = example('todo-issues');
    fs.appendFileSync(path.join(dir, 'src/lib/math.ts'), '// TODO: <script>alert(1)</script>\n');
    cli(dir, ['run', '--quiet']);
    const r = cli(dir, ['report', '--format', 'html', '-o', 'report.html'], { GITHUB_REPOSITORY: 'acme/app', GITHUB_SERVER_URL: 'https://github.com', FACTLOCK_LINK_SHA: 'abc123' });
    expect(r.code).toBe(0);
    const html = fs.readFileSync(path.join(dir, 'report.html'), 'utf8');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('<title>acme/app: 2 open issues · factlock</title>');
    expect(html).toContain('TODO: handle SIGTERM gracefully');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toMatch(/<script|<link|src=/i);
    expect(html).toContain('href="https://github.com/acme/app/blob/abc123/src/server.ts#L');
    expect(html).toContain('How to fix:');
  });

  it('exits 2 with one line on a usage error', () => {
    const dir = example('todo-issues');
    const r = cli(dir, ['run', '--checks', 'nope']);
    expect(r.code).toBe(2);
    expect(r.err.trim()).toBe('factlock: unknown check: nope (known: todo-issue)');
  });

  it('init writes a config that runs', () => {
    const dir = tmpDir('init');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/a.ts'), '// TODO(#1): ok\n');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.symlinkSync(REPO, path.join(dir, 'node_modules', 'factlock'), 'dir');
    expect(cli(dir, ['init']).code).toBe(0);
    expect(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8')).toBe('.factlock/\n');
    const r = cli(dir, ['run', '--quiet']);
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
  });
});

describe('cli: doc-comments example with a fake Claude', () => {
  it('caches the LLM verdict against the files the worker read', () => {
    const dir = example('doc-comments');
    const calls = path.join(dir, 'calls');
    const read = {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', id: '1', name: 'Read', input: { file_path: path.join(dir, 'src/strings.ts') } }],
      },
    };
    const result = {
      type: 'result',
      total_cost_usd: 0.04,
      structured_output: {
        verdicts: [
          { function: 'truncate', accurate: true, problem: '', evidence: ['src/strings.ts:4'] },
          {
            function: 'wordCount',
            accurate: false,
            problem: 'Says it throws on an empty string, but returns 0.',
            evidence: ['src/strings.ts:11'],
          },
        ],
      },
    };
    fs.writeFileSync(path.join(dir, 'out.jsonl'), `${JSON.stringify(read)}\n${JSON.stringify(result)}\n`);
    const bin = path.join(dir, 'fake-claude');
    fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\necho x >> ${calls}\ncat ${dir}/out.jsonl\n`);
    fs.chmodSync(bin, 0o755);
    const env = { FACTLOCK_CLAUDE_BIN: bin };

    const first = cli(dir, ['run', '--quiet', '--json'], env);
    expect(first.code).toBe(1);
    const data = JSON.parse(first.out);
    expect(data.run.llmCostUsd).toBe(0.04);
    expect(data.findings.map((f: { id: string; confirmed: boolean }) => `${f.id} ${f.confirmed}`)).toEqual([
      'doc-comments|src/strings.ts|wordCount|doc-mismatch true',
    ]);
    // plain.ts has no doc comments, so it never reaches the LLM.
    expect(fs.readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);

    cli(dir, ['run', '--quiet'], env);
    expect(fs.readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);

    fs.appendFileSync(path.join(dir, 'src/strings.ts'), '\n');
    cli(dir, ['run', '--quiet'], env);
    expect(fs.readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(2);
  });
});
