import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Listing a project's files and matching them against globs. Markdown checks select their
 * targets with globs, and the API backends' read-only tools search the same file list.
 */

const SKIP_DIRS = new Set(['.git', '.factlock', 'node_modules']);

/**
 * Project-relative, `/`-separated paths of every file under `root`: tracked and untracked files
 * that git does not ignore when `root` is in a git work tree, otherwise a walk that skips
 * `.git`, `.factlock` and `node_modules`. Sorted.
 */
export function listFiles(root: string): string[] {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 },
    );
    return [...new Set(out.split('\0').filter(Boolean))]
      .filter((f) => !f.split('/').some((seg) => SKIP_DIRS.has(seg)))
      .filter((f) => {
        try {
          return fs.statSync(path.join(root, f)).isFile();
        } catch {
          return false; // deleted but still in the index
        }
      })
      .sort();
  } catch {
    const out: string[] = [];
    const walk = (dir: string, rel: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (e.isFile()) out.push(r);
      }
    };
    walk(root, '');
    return out.sort();
  }
}

const cache = new Map<string, RegExp>();

/**
 * A glob as a RegExp over a project-relative path. `**` matches any number of directories,
 * `*` anything but `/`, `?` one character, `{a,b}` alternatives, `[abc]` a character class.
 * A pattern without `/` matches a file name in any directory (`*.md` is `** /*.md`); a leading
 * `/` anchors it at the root (`/README.md` is only the top-level README).
 */
export function globToRegExp(glob: string): RegExp {
  const hit = cache.get(glob);
  if (hit) return hit;
  let g = glob.trim().replace(/^\.\//, '');
  if (g.startsWith('/')) g = g.slice(1);
  else if (!g.includes('/')) g = `**/${g}`;
  const out = new RegExp(`^${convert(g)}$`);
  cache.set(glob, out);
  return out;
}

function convert(g: string): string {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') {
      if (g[i + 1] === '*') {
        // `**/` matches zero or more directories; any other `**` matches everything.
        if (g[i + 2] === '/') {
          re += '(?:[^/]+/)*';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) re += '\\{';
      else {
        re += `(?:${g.slice(i + 1, end).split(',').map(convert).join('|')})`;
        i = end;
      }
    } else if (c === '[') {
      const end = g.indexOf(']', i);
      if (end < 0) re += '\\[';
      else {
        re += `[${g.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return re;
}

/** Whether `file` matches any of `include` and none of `exclude`. */
export function matchesGlobs(file: string, include: string[], exclude: string[] = []): boolean {
  return (
    include.some((g) => globToRegExp(g).test(file)) &&
    !exclude.some((g) => globToRegExp(g).test(file))
  );
}

/** Whether a file looks like text: no NUL byte in its first 8 KB. */
export function isTextFile(file: string): boolean {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return !buf.subarray(0, n).includes(0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}
