import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectApi, detectClaudeCode } from '../src/engine.ts';
import { isFancy, stripAnsi, Ui, width } from '../src/ui.ts';
import { tmpDir } from './helpers.ts';

const tty = { write: () => true, isTTY: true, columns: 80 };
const pipe = { write: () => true, isTTY: false };

describe('isFancy', () => {
  it('is on for a plain terminal and off for pipes, CI, NO_COLOR and dumb terminals', () => {
    expect(isFancy(tty, {})).toBe(true);
    expect(isFancy(pipe, {})).toBe(false);
    expect(isFancy(tty, { CI: 'true' })).toBe(false);
    expect(isFancy(tty, { NO_COLOR: '1' })).toBe(false);
    expect(isFancy(tty, { TERM: 'dumb' })).toBe(false);
  });
  it('FORCE_COLOR turns it on for a pipe, but NO_COLOR wins', () => {
    expect(isFancy(pipe, { FORCE_COLOR: '1' })).toBe(true);
    expect(isFancy(pipe, { FORCE_COLOR: '1', NO_COLOR: '1' })).toBe(false);
    expect(isFancy(tty, { FORCE_COLOR: '0' })).toBe(false);
  });
});

describe('Ui', () => {
  it('plain output has no escape codes and ASCII glyphs', () => {
    const ui = new Ui(pipe, false);
    const text = [ui.ok('done'), ui.bad('broke'), ui.todo('later'), ui.box('Run', ['a line']), ui.header('1.0.0', 'x')].join('\n');
    expect(text).not.toContain('\x1b');
    expect(text).toMatch(/^[\x20-\x7e\n◆]*$/);
  });
  it('boxes have rows of equal width', () => {
    const ui = new Ui(tty, true);
    const rows = ui.box('Run 1', [ui.s('bold line', 'bold'), 'short', 'a somewhat longer line here']).split('\n');
    expect(new Set(rows.map(width)).size).toBe(1);
    expect(stripAnsi(rows[0]!)).toContain('Run 1');
  });
  it('clip keeps one line within the width', () => {
    const ui = new Ui(tty, true);
    expect(ui.clip('a\n  b   c '.repeat(30), 20)).toHaveLength(20);
  });
});

describe('engine detection', () => {
  const fake = (body: string) => {
    const dir = tmpDir('engine');
    const bin = path.join(dir, 'claude');
    fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(bin, 0o755);
    return { dir, bin };
  };
  it('says Claude Code is missing and what to do', () => {
    const e = detectClaudeCode({ PATH: '/nonexistent' }, tmpDir('home'));
    expect(e.state).toBe('missing');
    expect(e.detail).toMatch(/not installed/);
    expect(e.fix.join(' ')).toMatch(/npm install -g @anthropic-ai\/claude-code/);
  });
  it('is ready when signed in, not ready when not', () => {
    const ok = fake('case "$1" in --version) echo "2.3.4 (Claude Code)";; auth) echo \'{"loggedIn":true,"email":"a@b.c"}\';; esac');
    const e = detectClaudeCode({ FACTLOCK_CLAUDE_BIN: ok.bin, PATH: '' }, tmpDir('home'));
    expect(e).toMatchObject({ state: 'ready' });
    expect(e.detail).toContain('2.3.4');
    expect(e.detail).toContain('a@b.c');
    const out = fake('case "$1" in --version) echo 2.3.4;; auth) echo \'{"loggedIn":false}\';; esac');
    const n = detectClaudeCode({ FACTLOCK_CLAUDE_BIN: out.bin, PATH: '' }, tmpDir('home'));
    expect(n.state).toBe('missing');
    expect(n.detail).toMatch(/not signed in/);
  });
  it('an API key counts as signed in', () => {
    const f = fake('echo 2.0.0');
    expect(detectClaudeCode({ FACTLOCK_CLAUDE_BIN: f.bin, ANTHROPIC_API_KEY: 'k' }, tmpDir('home')).state).toBe('ready');
  });
  it('API backend needs a key', () => {
    expect(detectApi('anthropic', {}).state).toBe('missing');
    expect(detectApi('openai', { OPENAI_API_KEY: 'k' }).state).toBe('ready');
  });
});

describe('cli output', () => {
  const REPO = path.resolve(import.meta.dirname, '..');
  const cli = (cwd: string, args: string[], env: Record<string, string>) => {
    const r = spawnSync(process.execPath, [path.join(REPO, 'dist', 'cli.js'), ...args], {
      cwd,
      encoding: 'utf8',
      env: { PATH: '/nonexistent', HOME: cwd, ...env },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  it('init in a pipe is plain and names the missing engine', () => {
    const dir = tmpDir('init-ui');
    const r = cli(dir, ['init'], {});
    expect(r.err).not.toContain('\x1b');
    expect(r.err).toContain('Engine: Claude Code is not installed');
    expect(r.err).toContain('Next: `npx factlock run --dry-run`');
  });
  it('init with FORCE_COLOR draws the branded version and keeps NO_COLOR plain', () => {
    const fancy = cli(tmpDir('init-ui2'), ['init'], { FORCE_COLOR: '1' });
    expect(stripAnsi(fancy.err)).toContain('✗ Engine: Claude Code is not installed');
    expect(stripAnsi(fancy.err)).toContain('What next');
    const plain = cli(tmpDir('init-ui3'), ['init'], { FORCE_COLOR: '1', NO_COLOR: '1' });
    expect(plain.err).not.toContain('\x1b');
  });
  it('run draws a terminal report only when asked by FORCE_COLOR; --json and pipes are unchanged', () => {
    const dir = tmpDir('run-ui');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/a.ts'), 'export const a = 1;\n');
    cli(dir, ['init', '--template', 'secrets'], {});
    const piped = cli(dir, ['run', '--checks', 'no-secrets'], {});
    expect(piped.out).toContain('# factlock report');
    const fancy = cli(dir, ['run', '--checks', 'no-secrets'], { FORCE_COLOR: '1' });
    expect(stripAnsi(fancy.out)).toContain('What next');
    expect(stripAnsi(fancy.out)).not.toContain('# factlock report');
    const json = cli(dir, ['run', '--checks', 'no-secrets', '--json'], { FORCE_COLOR: '1' });
    expect(JSON.parse(json.out).run.id).toBeTruthy();
  });
});
