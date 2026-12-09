import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { globToRegExp, listFiles, matchesGlobs } from '../src/files.ts';
import { runTool } from '../src/llm/api.ts';
import { runWorker } from '../src/llm/ask.ts';
import { costOf } from '../src/llm/worker.ts';
import { ejectMarkdownCheck, parseFrontMatter, parseMarkdownCheck } from '../src/markdown.ts';
import { tmpDir } from './helpers.ts';
import { TEMPLATES } from '../src/templates.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'dist', 'cli.js');

function cli(cwd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_HEAD_REF: '', GITHUB_REF_NAME: '', ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function write(root: string, files: Record<string, string>) {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
}

function gitRepo(files: Record<string, string>): string {
  const root = tmpDir('md');
  write(root, files);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: root });
  return root;
}

describe('globs', () => {
  it('matches ** across directories, * within one, braces and bare names anywhere', () => {
    expect(globToRegExp('src/**/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/x/y/a.ts')).toBe(true);
    expect(globToRegExp('src/*.ts').test('src/x/a.ts')).toBe(false);
    expect(globToRegExp('*.md').test('docs/deep/a.md')).toBe(true);
    expect(globToRegExp('/README.md').test('README.md')).toBe(true);
    expect(globToRegExp('/README.md').test('docs/README.md')).toBe(false);
    expect(globToRegExp('**/*.{ts,js}').test('a/b.js')).toBe(true);
    expect(globToRegExp('**/*.{ts,js}').test('a/b.py')).toBe(false);
    expect(globToRegExp('**/{test,tests}/**').test('pkg/tests/x/y.ts')).toBe(true);
    expect(matchesGlobs('a/b.test.ts', ['**/*.ts'], ['**/*.test.*'])).toBe(false);
  });

  it('lists files git does not ignore', () => {
    const root = gitRepo({ 'a.ts': '', '.gitignore': 'out/\n', 'out/x.ts': '' });
    write(root, { 'new.ts': '' });
    expect(listFiles(root)).toEqual(['.gitignore', 'a.ts', 'new.ts']);
  });
});

describe('markdown checks', () => {
  it('reads front matter: scalars, inline and block lists, comments, quoted #', () => {
    const { data, body } = parseFrontMatter(
      '---\nid: x\nfiles: ["a/**", \'b\']\nexclude:\n  - c # why\n  - d\nmax-usd: 0.25\nredact: true\npattern: "TODO(?!\\\\(#\\\\d+\\\\))"\n---\nThe rule.\n',
    );
    expect(data).toEqual({ id: 'x', files: ['a/**', 'b'], exclude: ['c', 'd'], 'max-usd': 0.25, redact: true, pattern: 'TODO(?!\\(#\\d+\\))' });
    expect(body).toBe('The rule.');
  });

  it('rejects a check without files or a rule', () => {
    const root = tmpDir('md');
    write(root, { 'factlock/a.md': '---\ndescription: x\n---\nrule', 'factlock/b.md': '---\nfiles: [x]\n---\n' });
    expect(() => parseMarkdownCheck(root, 'factlock/a.md')).toThrow(/needs "files"/);
    expect(() => parseMarkdownCheck(root, 'factlock/b.md')).toThrow(/write the rule/);
  });

  it('runs a pattern check with no config file, redacts it, and reports SARIF, a summary and annotations', () => {
    const root = gitRepo({
      'factlock/no-secrets.md':
        '---\ndescription: No secrets\nfiles: ["**/*.ts"]\nseverity: high\npattern: "sk-ant-[a-z0-9]{8,}"\nmessage: Possible secret\nredact: true\n---\nRotate it.\n',
      'src/a.ts': 'const key = "sk-ant-abcdefgh123";\n',
      'src/b.ts': 'export const ok = 1;\n',
    });
    // --fail-on new on the store's first run: nothing to compare with, so nothing is new.
    const first = cli(root, ['run', '--ref', 'main', '--fail-on', 'new']);
    expect(first.code).toBe(0);
    expect(first.err).toContain('First run in this store: 1 open finding(s)');
    expect(first.out).toContain('Possible secret: const key = "****";');
    expect(first.out).not.toContain('abcdefgh');

    const sarif = JSON.parse(cli(root, ['report', '--format', 'sarif']).out);
    const [res] = sarif.runs[0].results;
    expect(res).toMatchObject({
      ruleId: 'no-secrets/match',
      level: 'error',
      baselineState: 'new',
      locations: [{ physicalLocation: { artifactLocation: { uri: 'src/a.ts' }, region: { startLine: 1 } } }],
    });
    expect(res.partialFingerprints['factlockFinding/v1']).toMatch(/^[0-9a-f]{64}$/);

    // On a branch: one new secret, and the old one is not new relative to main.
    fs.appendFileSync(path.join(root, 'src/b.ts'), 'const t = "sk-ant-zzzzzzzz999";\n');
    const pr = cli(root, ['run', '--quiet', '--ref', 'feature', '--base-ref', 'main', '--fail-on', 'new', '--format', 'summary']);
    expect(pr.code).toBe(1);
    expect(pr.out).toContain('### factlock: 1 new · 0 fixed · 1 still open');
    expect(pr.out).toContain('`src/b.ts:2`');
    const ann = cli(root, ['report', '--format', 'annotations', '--base-ref', 'main']).out;
    expect(ann.trim().split('\n')).toHaveLength(1);
    expect(ann).toMatch(/^::error file=src\/b\.ts,line=2,title=factlock no-secrets::Possible secret/);

    // Fixing the old one shows as fixed against main.
    fs.writeFileSync(path.join(root, 'src/a.ts'), 'const key = process.env.KEY;\n');
    const fixed = cli(root, ['run', '--quiet', '--ref', 'feature', '--base-ref', 'main', '--fail-on', 'none', '--format', 'summary']);
    expect(fixed.out).toContain('1 new · 1 fixed');
  });

  it('runs an LLM check per file, reuses answers, and marks citations of unread files unconfirmed', () => {
    const root = gitRepo({
      'factlock/doc-drift.md': '---\ndescription: Docs match code\nfiles: ["docs/*.md"]\ntools: read\n---\nCheck every claim.\n',
      'docs/a.md': '# A\nRun `tool --fast`.\n',
      'docs/b.md': '# B\nNothing here.\n',
      'src/tool.ts': 'export const flags = ["--slow"];\n',
    });
    // A fake claude: reads src/tool.ts for a.md and cites it; for b.md cites a file it never read.
    const bin = path.join(root, '..', `fake-${path.basename(root)}`);
    fs.writeFileSync(
      bin,
      `#!/bin/sh
p=$(cat)
case "$p" in
  *'docs/a.md'*)
    echo '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"1","name":"Read","input":{"file_path":"src/tool.ts"}},{"type":"tool_use","id":"2","name":"Read","input":{"file_path":".factlock/scratch/logs/md-doc-drift_docs_a.md.prompt.md"}}]}}'
    echo '{"type":"result","total_cost_usd":0.02,"structured_output":{"findings":[{"key":"missing-flag","severity":"medium","line":2,"symbol":"A","message":"--fast does not exist","evidence":["src/tool.ts:1"],"fix":"Use --slow"}]}}' ;;
  *)
    echo '{"type":"result","total_cost_usd":0.01,"structured_output":{"findings":[{"key":"ghost","severity":"low","line":1,"symbol":"","message":"made up","evidence":["src/other.ts:9"],"fix":""}]}}' ;;
esac
`,
    );
    fs.chmodSync(bin, 0o755);
    const env = { FACTLOCK_CLAUDE_BIN: bin };
    const first = cli(root, ['run', '--json', '--fail-on', 'none'], env);
    expect(first.code).toBe(0);
    const data = JSON.parse(first.out);
    const byTarget = Object.fromEntries(data.findings.map((f: { target: string }) => [f.target, f]));
    expect(byTarget['docs/a.md']).toMatchObject({ id: 'doc-drift|docs/a.md|A|missing-flag', confirmed: true, severity: 'medium' });
    expect(byTarget['docs/b.md']).toMatchObject({ confirmed: false });

    // Rerun: nothing asked, spend avoided.
    const warm = cli(root, ['run', '--fail-on', 'none'], env);
    expect(warm.err).toContain('$0.03 avoided by reuse');
    // The store keeps itself out of git and searches, and reading it never keys an answer.
    expect(fs.readFileSync(path.join(root, '.factlock/.gitignore'), 'utf8')).toBe('*\n');
    expect(cli(root, ['run', '--dry-run'], env).out.trim()).toBe('');
    // Changing the code a doc was checked against re-asks only that doc.
    fs.writeFileSync(path.join(root, 'src/tool.ts'), 'export const flags = ["--slow", "--fast"];\n');
    const dry = cli(root, ['run', '--dry-run'], env);
    expect(dry.out.trim()).toBe('would ask LLM: md-doc-drift docs/a.md');
    // Editing the rule re-asks everything.
    fs.appendFileSync(path.join(root, 'factlock/doc-drift.md'), 'Also check links.\n');
    expect(cli(root, ['run', '--dry-run'], env).out.trim().split('\n')).toHaveLength(2);
  });

  it('ejects a markdown check into TypeScript that runs the same check', () => {
    const root = tmpDir('eject');
    write(root, {
      'factlock/t.md': '---\nfiles: ["*.ts"]\npattern: "TODO"\n---\nFix it.\n',
      'factlock/d.md': '---\nfiles: ["*.md"]\n---\nRule.\n',
    });
    const pattern = ejectMarkdownCheck(parseMarkdownCheck(root, 'factlock/t.md'));
    expect(pattern).toContain("new RegExp(\"TODO\", \"g\")");
    const llm = ejectMarkdownCheck(parseMarkdownCheck(root, 'factlock/d.md'));
    expect(llm).toContain('markdownPrompt(RULE, file');
    // Both type-check against the package.
    const dir = path.join(REPO, 'test', `.eject-${process.pid}`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, 'p.ts'), pattern);
      fs.writeFileSync(path.join(dir, 'l.ts'), llm);
      const r = spawnSync(
        process.execPath,
        [path.join(REPO, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2023', '--skipLibCheck', '--allowImportingTsExtensions', '--types', 'node', path.join(dir, 'p.ts'), path.join(dir, 'l.ts')],
        { cwd: REPO, encoding: 'utf8' },
      );
      expect(r.stdout + r.stderr).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('init writes starter checks and a workflow', () => {
    const root = gitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const r = cli(root, ['init', '--template', 'security,secrets', '--github']);
    expect(r.code).toBe(0);
    expect(fs.readdirSync(path.join(root, 'factlock')).sort()).toEqual(['README.md', 'no-secrets.md', 'security.md']);
    expect(fs.readFileSync(path.join(root, '.github/workflows/factlock.yml'), 'utf8')).toContain('emergentai/factlock@v0');
    const checks = cli(root, ['checks']).out;
    expect(checks).toMatch(/no-secrets\s+\d+ targets\s+code/);
    expect(checks).toMatch(/security\s+1 targets\s+LLM/);
  });

  it('every template is a valid check, and the security review covers source files only', () => {
    const root = gitRepo({ 'src/a.py': 'x = 1\n', 'tests/test_a.py': 'x = 1\n', 'README.md': '# a\n' });
    const r = cli(root, ['init', '--template', Object.keys(TEMPLATES).join(',')]);
    expect(r.code).toBe(0);
    const checks = cli(root, ['checks']);
    expect(checks.code).toBe(0);
    expect(checks.out).toMatch(/claude-security-review\s+1 targets\s+LLM/);
    const body = fs.readFileSync(path.join(root, 'factlock/claude-security-review.md'), 'utf8');
    expect(body).toContain('tools: read');
    expect(body).toContain('anthropics/claude-code-security-review');
  });
});

describe('API backends', () => {
  const servers: http.Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_API_KEY;
  });

  /** A server that replies to the n-th request with replies[n] and records the bodies. */
  async function mock(replies: unknown[]): Promise<{ url: string; bodies: Record<string, unknown>[] }> {
    const bodies: Record<string, unknown>[] = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => {
        b += d;
      });
      req.on('end', () => {
        bodies.push(JSON.parse(b));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(replies[bodies.length - 1]));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    return { url: `http://127.0.0.1:${port}`, bodies };
  }

  it('runs read-only tools inside the root and records what was read', () => {
    const root = tmpDir('tools');
    write(root, { 'a/x.ts': 'one\nfoo two\n', 'b.ts': 'foo\n' });
    const seen = new Set<string>();
    expect(runTool(root, 'read_file', { path: 'a/x.ts', start_line: 2 }, seen)).toContain('    2\tfoo two');
    expect(runTool(root, 'read_file', { path: '../etc/passwd' }, seen)).toMatch(/^Error/);
    expect(runTool(root, 'grep', { pattern: 'foo', glob: 'b.ts' }, seen)).toBe('b.ts:1:foo');
    expect(runTool(root, 'list_files', {}, seen)).toBe('a/x.ts\nb.ts');
    expect([...seen].sort()).toEqual(['a/x.ts', 'b.ts']);
  });

  it('never follows a symlink out of the root, in read_file or grep', () => {
    const outside = tmpDir('outside');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'foo secret\n');
    const root = gitRepo({ 'a.ts': 'foo\n' });
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));
    const seen = new Set<string>();
    expect(runTool(root, 'read_file', { path: 'link.txt' }, seen)).toMatch(/^Error/);
    expect(runTool(root, 'grep', { pattern: 'foo' }, seen)).toBe('a.ts:1:foo');
    expect([...seen]).toEqual(['a.ts']);
  });

  it('anthropic: loops over tool calls, answers with JSON, and prices the usage', async () => {
    const root = tmpDir('anthropic');
    write(root, { 'src/a.ts': 'const a = 1;\n' });
    const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const m = await mock([
      { id: 'm1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'src/a.ts' } }] },
      { id: 'm2', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', usage, content: [{ type: 'text', text: '{"ok":true}' }] },
    ]);
    process.env.ANTHROPIC_BASE_URL = m.url;
    process.env.ANTHROPIC_API_KEY = 'test';
    const r = await runWorker<{ ok: boolean }>({
      prompt: 'p', schema: { type: 'object' }, cwd: root, maxUsd: 1, tools: 'read',
      logFile: path.join(root, '.factlock', 'log.jsonl'), model: 'claude-sonnet-5-5', backend: 'anthropic',
    });
    expect(r).toMatchObject({ ok: true, output: { ok: true }, readFiles: ['src/a.ts'] });
    expect(r.costUsd).toBeCloseTo(2 * costOf('claude-sonnet-5-5', { input: 1000, output: 100 }));
    expect(m.bodies[0]).toMatchObject({ model: 'claude-sonnet-5-5', output_config: { format: { type: 'json_schema' } } });
    expect((m.bodies[1]!.messages as unknown[]).at(-1)).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1' }] });
  });

  it('openai-compatible: same loop over function calls; stops at the call cap', async () => {
    const root = tmpDir('openai');
    write(root, { 'a.md': 'hi\n' });
    const m = await mock([
      { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'grep', arguments: '{"pattern":"hi"}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
      { choices: [{ message: { role: 'assistant', content: '{"n":1}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ]);
    process.env.OPENAI_BASE_URL = m.url;
    const args = { prompt: 'p', schema: {}, cwd: root, tools: 'read' as const, logFile: path.join(root, '.factlock', 'l.jsonl'), model: 'gpt-x', backend: 'openai' as const };
    const r = await runWorker<{ n: number }>({ ...args, maxUsd: 1 });
    expect(r).toMatchObject({ ok: true, output: { n: 1 }, readFiles: ['a.md'] });
    expect(m.bodies[1]!.messages).toContainEqual({ role: 'tool', tool_call_id: 'c1', content: 'a.md:1:hi' });

    const m2 = await mock([{ choices: [{ message: { role: 'assistant', content: '{}' } }], usage: { prompt_tokens: 10_000_000, completion_tokens: 0 } }]);
    process.env.OPENAI_BASE_URL = m2.url;
    const capped = await runWorker({ ...args, maxUsd: 1 });
    expect(capped.ok).toBe(false);
    expect(capped.error).toContain('call cap');
  });
});
