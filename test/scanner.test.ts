import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseMarkdownCheck } from '../src/markdown.ts';
import { parseSarif } from '../src/scanner.ts';
import { tmpDir } from './helpers.ts';

const REPO = path.resolve(import.meta.dirname, '..');
const CLI = path.join(REPO, 'dist', 'cli.js');

const SHELL_RULE = 'python.lang.security.audit.subprocess-shell-true.subprocess-shell-true';
const MD5_RULE = 'python.lang.security.insecure-hash-algorithms.insecure-hash-algorithm-md5';

/** What `semgrep --sarif` prints: rules on the driver, matchBasedId fingerprints, a snippet. */
function semgrepSarif(alerts: { rule: string; file: string; line: number; code: string; id: string }[]) {
  return {
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Semgrep OSS',
            rules: [
              {
                id: SHELL_RULE,
                name: SHELL_RULE,
                shortDescription: { text: "Semgrep Finding: subprocess called with shell=True" },
                fullDescription: { text: "Found 'subprocess' function with 'shell=True'. This is dangerous." },
                defaultConfiguration: { level: 'error' },
              },
              {
                id: MD5_RULE,
                name: MD5_RULE,
                shortDescription: { text: 'Semgrep Finding: insecure hash algorithm md5' },
                defaultConfiguration: { level: 'warning' },
              },
            ],
          },
        },
        results: alerts.map((a) => ({
          ruleId: a.rule,
          message: { text: `matched ${a.rule}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: a.file, uriBaseId: '%SRCROOT%' },
                region: { startLine: a.line, snippet: { text: a.code } },
              },
            },
          ],
          fingerprints: { 'matchBasedId/v1': a.id },
        })),
      },
    ],
  };
}

/** What CodeQL writes: rules on an extension, security-severity, partialFingerprints. */
const codeqlSarif = (root: string) => ({
  version: '2.1.0',
  runs: [
    {
      tool: {
        driver: { name: 'CodeQL', rules: [] },
        extensions: [
          {
            name: 'codeql/javascript-queries',
            rules: [
              {
                id: 'js/command-line-injection',
                shortDescription: { text: 'Uncontrolled command line' },
                defaultConfiguration: { level: 'error' },
                properties: { 'security-severity': '9.8' },
              },
              {
                id: 'js/log-injection',
                shortDescription: { text: 'Log injection' },
                defaultConfiguration: { level: 'error' },
                properties: { 'security-severity': '6.1' },
              },
            ],
          },
        ],
      },
      results: [
        {
          ruleId: 'js/command-line-injection',
          rule: { id: 'js/command-line-injection', index: 0, toolComponent: { index: 0 } },
          message: { text: 'This command line depends on a [user-provided value](1).' },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: `file://${root}/src/server.js` },
                region: { startLine: 10 },
              },
            },
          ],
          partialFingerprints: { primaryLocationLineHash: '39fa2ee980eb94b0:1' },
        },
        {
          rule: { id: 'js/log-injection', index: 1, toolComponent: { index: 0 } },
          message: { text: 'Log entry depends on a user-provided value.' },
          locations: [
            { physicalLocation: { artifactLocation: { uri: 'src/server.js' }, region: { startLine: 4 } } },
          ],
          partialFingerprints: { primaryLocationLineHash: 'aa11:1' },
        },
        {
          ruleId: 'js/command-line-injection',
          message: { text: 'outside the project' },
          locations: [{ physicalLocation: { artifactLocation: { uri: 'file:///elsewhere/x.js' }, region: { startLine: 1 } } }],
        },
      ],
    },
  ],
});

describe('parseSarif', () => {
  it('reads Semgrep output: rules, severity from the level, ids without line numbers', () => {
    const a = parseSarif(
      JSON.stringify(semgrepSarif([{ rule: SHELL_RULE, file: 'app.py', line: 5, code: 'run(c, shell=True)', id: 'f1' }])),
      '/repo',
    );
    expect(a.tool).toBe('Semgrep OSS');
    const [alert] = Object.values(a.alerts);
    expect(alert).toMatchObject({
      file: 'app.py',
      line: 5,
      rule: SHELL_RULE,
      severity: 'high',
      snippet: 'run(c, shell=True)',
    });
    expect(alert?.ruleText).toContain("Found 'subprocess'");
    // The same alert on another line keeps its id.
    const moved = parseSarif(
      JSON.stringify(semgrepSarif([{ rule: SHELL_RULE, file: 'app.py', line: 9, code: 'run(c, shell=True)', id: 'f1' }])),
      '/repo',
    );
    expect(Object.keys(moved.alerts)).toEqual(Object.keys(a.alerts));
  });

  it('reads CodeQL output: extension rules, security-severity, file:// URIs; drops files outside the root', () => {
    const a = parseSarif(JSON.stringify(codeqlSarif('/repo')), '/repo');
    expect(a.tool).toBe('CodeQL');
    expect(
      Object.values(a.alerts)
        .map((x) => `${x.file}:${x.line} ${x.rule} ${x.severity} ${x.ruleText}`)
        .sort(),
    ).toEqual([
      'src/server.js:10 js/command-line-injection high Uncontrolled command line',
      'src/server.js:4 js/log-injection medium Log injection',
    ]);
    expect(a.outside).toBe(1);
  });

  it('identifies Semgrep alerts by their code when the fingerprint is "requires login"', () => {
    const a = { rule: MD5_RULE, file: 'a.py', line: 1, code: 'md5(x)', id: 'requires login' };
    const b = { rule: MD5_RULE, file: 'a.py', line: 7, code: 'md5(y)', id: 'requires login' };
    const ids = (alerts: (typeof a)[]) =>
      Object.entries(parseSarif(JSON.stringify(semgrepSarif(alerts)), '/r').alerts)
        .map(([id, x]) => `${x.snippet}=${id}`)
        .sort();
    expect(ids([a, b])).toEqual(ids([b, a]));
    expect(new Set(ids([a, b]).map((x) => x.split('=')[1])).size).toBe(2);
  });

  it('tells identical alerts apart, and rejects output that is not SARIF', () => {
    const twice = semgrepSarif([
      { rule: MD5_RULE, file: 'a.py', line: 1, code: 'md5(x)', id: 'same' },
      { rule: MD5_RULE, file: 'a.py', line: 2, code: 'md5(x)', id: 'same' },
    ]);
    expect(Object.keys(parseSarif(JSON.stringify(twice), '/r').alerts)).toHaveLength(2);
    expect(() => parseSarif('Error: no config', '/r')).toThrow(/not SARIF/);
  });
});

describe('scanner checks', () => {
  it('needs run or sarif, and does not combine with pattern', () => {
    const root = tmpDir('scan-parse');
    fs.mkdirSync(path.join(root, 'factlock'));
    fs.writeFileSync(path.join(root, 'factlock/semgrep.md'), '---\nrun: semgrep scan --sarif\n---\n');
    const def = parseMarkdownCheck(root, 'factlock/semgrep.md');
    expect(def.run).toBe('semgrep scan --sarif');
    expect(def.files).toEqual(['**/*']);
    fs.writeFileSync(path.join(root, 'factlock/bad.md'), '---\nrun: x\npattern: y\nfiles: ["*"]\n---\n');
    expect(() => parseMarkdownCheck(root, 'factlock/bad.md')).toThrow(/either/);
  });
});

function repo(files: Record<string, string>): string {
  const root = tmpDir('scan');
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), c);
  }
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: root });
  return root;
}

const cli = (cwd: string, args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

const answer = (verdict: object) =>
  `${JSON.stringify({ type: 'result', total_cost_usd: 0.02, structured_output: verdict })}\n`;

describe('cli: a scanner check with a fake Claude', () => {
  it('triages each alert once, keeps verdicts until the code changes, and resolves fixed alerts', () => {
    const root = repo({
      'app.py': 'import subprocess\n\ndef run(cmd):\n    subprocess.run(cmd, shell=True)\n',
      'util.py': 'import hashlib\n\ndef etag(b):\n    return hashlib.md5(b).hexdigest()\n',
      'factlock/semgrep.md': '---\ndescription: Semgrep alerts\nrun: cat scan.sarif\nfiles: ["*.py"]\n---\nAn md5 used for cache keys is fine.\n',
    });
    const writeScan = (alerts: Parameters<typeof semgrepSarif>[0]) =>
      fs.writeFileSync(path.join(root, 'scan.sarif'), JSON.stringify(semgrepSarif(alerts)));
    const shell = { rule: SHELL_RULE, file: 'app.py', line: 4, code: 'subprocess.run(cmd, shell=True)', id: 's1' };
    const md5 = { rule: MD5_RULE, file: 'util.py', line: 4, code: 'hashlib.md5(b)', id: 'm1' };
    writeScan([shell, md5]);

    const calls = path.join(root, 'calls');
    fs.writeFileSync(
      path.join(root, 'real.jsonl'),
      answer({
        verdict: 'real',
        severity: 'high',
        reason: '`cmd` comes from the request and reaches a shell (CWE-78).',
        evidence: ['app.py:4'],
        fix: 'Pass a list and drop shell=True.',
      }),
    );
    fs.writeFileSync(
      path.join(root, 'fp.jsonl'),
      answer({ verdict: 'false-positive', severity: 'low', reason: 'md5 is only an etag here.', evidence: ['util.py:4'], fix: '' }),
    );
    const bin = path.join(root, 'fake-claude');
    fs.writeFileSync(
      bin,
      `#!/bin/sh\np=$(cat)\necho x >> ${calls}\ncase "$p" in *shell-true*) cat ${root}/real.jsonl ;; *) cat ${root}/fp.jsonl ;; esac\n`,
    );
    fs.chmodSync(bin, 0o755);
    const env = { FACTLOCK_CLAUDE_BIN: bin, ANTHROPIC_API_KEY: 'secret-key' };
    const callCount = () => fs.readFileSync(calls, 'utf8').trim().split('\n').length;

    const first = cli(root, ['run', '--quiet', '--json'], env);
    expect(first.err).toBe('');
    const data = JSON.parse(first.out);
    expect(data.findings.map((f: { id: string; confirmed: boolean; severity: string }) => `${f.id} ${f.confirmed} ${f.severity}`)).toEqual([
      expect.stringMatching(/^semgrep\|app\.py\|\|python-lang-security-audit-subprocess-shell-true-subprocess-\|[0-9a-f]{10} true high$/),
    ]);
    expect(data.findings[0].message).toContain('reaches a shell');
    expect(callCount()).toBe(2);
    const report = cli(root, ['report']).out;
    expect(report).toContain('Semgrep OSS: 2 alerts, 1 dismissed as false positives, 1 real.');

    // Nothing changed: no call.
    cli(root, ['run', '--quiet'], env);
    expect(callCount()).toBe(2);

    // The md5 line moves: only util.py's alert is asked again; the finding keeps its id.
    fs.writeFileSync(path.join(root, 'util.py'), `# etags\n${fs.readFileSync(path.join(root, 'util.py'), 'utf8')}`);
    writeScan([shell, { ...md5, line: 5 }]);
    cli(root, ['run', '--quiet'], env);
    expect(callCount()).toBe(3);

    // The shell=True call is fixed: the scanner stops reporting it and the finding resolves.
    writeScan([{ ...md5, line: 5 }]);
    const fixed = JSON.parse(cli(root, ['run', '--quiet', '--json'], env).out);
    expect(fixed.findings.map((f: { state: string }) => f.state)).toEqual(['resolved']);
    expect(callCount()).toBe(3);
  });

  it('without an LLM, reports alerts as unconfirmed instead of hiding them', () => {
    const root = repo({
      'app.py': 'import subprocess\nsubprocess.run(c, shell=True)\n',
      'factlock/semgrep.md': '---\nrun: cat scan.sarif\n---\n',
    });
    fs.writeFileSync(
      path.join(root, 'scan.sarif'),
      JSON.stringify(semgrepSarif([{ rule: SHELL_RULE, file: 'app.py', line: 2, code: 'x', id: 'a' }])),
    );
    const r = cli(root, ['run', '--quiet', '--json', '--budget-usd', '0']);
    const data = JSON.parse(r.out);
    expect(r.code).toBe(0); // unconfirmed findings don't fail under --fail-on confirmed
    expect(data.findings.map((f: { confirmed: boolean; message: string }) => `${f.confirmed} ${f.message}`)).toEqual([
      `false not triaged: matched ${SHELL_RULE}`,
    ]);
  });

  it('does not pass LLM credentials to the scanner command', () => {
    const root = repo({ 'a.py': 'x = 1\n', 'factlock/env.md': '---\nrun: env > seen-env; echo \'{"runs":[]}\'\n---\n' });
    cli(root, ['run', '--quiet'], { ANTHROPIC_API_KEY: 'sk-secret', CLAUDE_CODE_OAUTH_TOKEN: 'tok', OPENAI_API_KEY: 'o' });
    const seen = fs.readFileSync(path.join(root, 'seen-env'), 'utf8');
    expect(seen).not.toContain('sk-secret');
    expect(seen).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(seen).not.toContain('OPENAI_API_KEY');
  });

  it('a scanner that fails without output fails the extraction, not the run', () => {
    const root = repo({ 'a.py': 'x = 1\n', 'factlock/broken.md': "---\nrun: echo 'semgrep: no such config' >&2; exit 2\n---\n" });
    const r = cli(root, ['run']);
    expect(r.code).toBe(0);
    expect(r.err).toContain('no such config');
    expect(r.err).toContain('partial');
  });
});
