import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * What can answer the LLM checks on this machine. Looks, never calls a model: the only process
 * it starts is `claude --version` (and `claude auth status`) with a short timeout.
 */

export type Backend = 'claude-code' | 'anthropic' | 'openai';

export interface EngineStatus {
  backend: Backend;
  /** ready: found and credentials seen. unverified: found, sign-in could not be confirmed. missing: not usable. */
  state: 'ready' | 'unverified' | 'missing';
  /** One plain sentence on what was found. */
  detail: string;
  /** What to do when it is not ready; empty when ready. */
  fix: string[];
}

type Env = Record<string, string | undefined>;

/** The first executable called `name` on PATH, or null. */
export function onPath(name: string, env: Env = process.env): string | null {
  if (name.includes('/') || name.includes(path.sep))
    return fs.existsSync(name) ? name : null;
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD').split(';') : [''];
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean))
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try {
        fs.accessSync(f, fs.constants.X_OK);
        if (fs.statSync(f).isFile()) return f;
      } catch {
        /* keep looking */
      }
    }
  return null;
}

function run(bin: string, args: string[], env: Env): { ok: boolean; out: string } {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 5000, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
}

const CLAUDE_ENV = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'];

export function detectClaudeCode(env: Env = process.env, home = os.homedir()): EngineStatus {
  const bin = env.FACTLOCK_CLAUDE_BIN || 'claude';
  const found = onPath(bin, env);
  if (!found)
    return {
      backend: 'claude-code',
      state: 'missing',
      detail: 'Claude Code is not installed (no `claude` on your PATH)',
      fix: [
        'npm install -g @anthropic-ai/claude-code   then run `claude` once to sign in',
        env.ANTHROPIC_API_KEY
          ? 'or use the API key you already have: npx factlock run --backend anthropic'
          : 'or set ANTHROPIC_API_KEY and run: npx factlock run --backend anthropic',
      ],
    };
  const v = run(found, ['--version'], env);
  const version = v.ok ? /\d+\.\d+\.\d+\S*/.exec(v.out)?.[0] : undefined;
  const label = `Claude Code${version ? ` ${version}` : ''}`;
  const viaEnv = CLAUDE_ENV.find((k) => env[k]) ?? (env.ANTHROPIC_BASE_URL ? 'ANTHROPIC_BASE_URL' : undefined);
  if (viaEnv) return { backend: 'claude-code', state: 'ready', detail: `${label}, using ${viaEnv}`, fix: [] };
  // `claude auth status` prints JSON with loggedIn on current versions.
  const a = run(found, ['auth', 'status'], env);
  const json = (() => {
    try {
      return JSON.parse(a.out) as { loggedIn?: boolean; email?: string };
    } catch {
      return null;
    }
  })();
  if (json?.loggedIn === true)
    return { backend: 'claude-code', state: 'ready', detail: `${label}, signed in${json.email ? ` as ${json.email}` : ''}`, fix: [] };
  if (json?.loggedIn === false)
    return { backend: 'claude-code', state: 'missing', detail: `${label} is installed but not signed in`, fix: ['claude   (opens the sign-in), or set ANTHROPIC_API_KEY'] };
  // Older versions: look for the files a login leaves behind.
  const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const creds =
    fs.existsSync(path.join(dir, '.credentials.json')) ||
    (() => {
      try {
        return !!(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as { oauthAccount?: unknown }).oauthAccount;
      } catch {
        return false;
      }
    })();
  if (creds) return { backend: 'claude-code', state: 'ready', detail: `${label}, signed in`, fix: [] };
  return {
    backend: 'claude-code',
    state: 'unverified',
    detail: `${label} found; could not confirm you are signed in`,
    fix: ['if the first LLM call fails, run `claude` once to sign in, or set ANTHROPIC_API_KEY'],
  };
}

export function detectApi(backend: 'anthropic' | 'openai', env: Env = process.env, cwd = process.cwd()): EngineStatus {
  if (backend === 'openai') {
    const ok = !!env.OPENAI_API_KEY;
    return { backend, state: ok ? 'ready' : 'missing', detail: ok ? 'OPENAI_API_KEY is set' : 'OPENAI_API_KEY is not set', fix: ok ? [] : ['export OPENAI_API_KEY=…'] };
  }
  const key = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN;
  let sdk = false;
  try {
    createRequire(path.join(cwd, 'x.js')).resolve('@anthropic-ai/sdk');
    sdk = true;
  } catch {
    /* not installed */
  }
  const fix = [...(key ? [] : ['export ANTHROPIC_API_KEY=…']), ...(sdk ? [] : ['npm install --save-dev @anthropic-ai/sdk'])];
  return {
    backend,
    state: key && sdk ? 'ready' : 'missing',
    detail: key ? (sdk ? 'ANTHROPIC_API_KEY is set' : 'ANTHROPIC_API_KEY is set, but @anthropic-ai/sdk is not installed') : 'ANTHROPIC_API_KEY is not set',
    fix,
  };
}

export function detect(backend: string | undefined, env: Env = process.env, cwd = process.cwd()): EngineStatus {
  if (backend === 'anthropic' || backend === 'openai') return detectApi(backend, env, cwd);
  return detectClaudeCode(env);
}
