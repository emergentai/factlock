import fs from 'node:fs';
import path from 'node:path';

/**
 * Tracking what an LLM worker actually looked at, and refusing to trust citations it could not
 * have checked. This is what lets factlock (a) record every file a worker read as a dependency of
 * its answer, so the answer is re-asked only when one of those files changes, and (b) mark an
 * answer `suspect` when it cites a file or line the worker never saw.
 */

export interface SeenFiles {
  /** Project-relative paths whose contents the worker saw. */
  files: Set<string>;
  /** Grep tool_use id → its search path, for results that omit the file name (single-file search). */
  greps: Map<string, string | undefined>;
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

export const newSeenFiles = (): SeenFiles => ({
  files: new Set(),
  greps: new Map(),
});

const LINE_NO = /[:-]\d+[:-]/g;

/** The file prefix of a `path:12:text` / `path-12-text` Grep line: the first split that names a file. */
function grepLineFile(line: string, cwd: string): string | null {
  for (const m of line.matchAll(LINE_NO)) {
    const file = line.slice(0, m.index);
    if (file && fs.existsSync(path.resolve(cwd, file))) return file;
  }
  return null;
}

/**
 * Records the files whose contents a worker saw, from one Claude Code `stream-json` event: every
 * Read, and every file with a line in a content-mode Grep result. Files-only Grep and Glob results
 * list names, not contents, so they don't count.
 */
export function collectSeenFiles(
  ev: Record<string, unknown>,
  cwd: string,
  seen: SeenFiles,
): void {
  const add = (file: string | undefined) => {
    if (!file) return;
    // Compare real paths, so a symlinked root (e.g. /tmp on macOS) still matches.
    const rel = path.relative(real(cwd), real(path.resolve(cwd, file)));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel))
      seen.files.add(rel.split(path.sep).join('/'));
  };
  const content = (ev.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return;
  if (ev.type === 'assistant')
    for (const c of content as Record<string, unknown>[]) {
      if (c.type !== 'tool_use') continue;
      const input = (c.input ?? {}) as Record<string, unknown>;
      if (c.name === 'Read') add(input.file_path as string | undefined);
      if (c.name === 'Grep' && input.output_mode === 'content')
        seen.greps.set(String(c.id), input.path as string | undefined);
    }
  if (ev.type === 'user')
    for (const c of content as Record<string, unknown>[]) {
      if (c.type !== 'tool_result' || !seen.greps.has(String(c.tool_use_id)))
        continue;
      const searchPath = seen.greps.get(String(c.tool_use_id));
      const text =
        typeof c.content === 'string'
          ? c.content
          : Array.isArray(c.content)
            ? (c.content as { text?: string }[]).map((x) => x.text ?? '').join('\n')
            : '';
      let prefixed = false;
      for (const line of text.split('\n')) {
        const file = grepLineFile(line, cwd);
        if (file) {
          add(file);
          prefixed = true;
        }
      }
      // A Grep over one file prints matching lines without the file name.
      if (!prefixed && text.trim() && searchPath) {
        const full = path.resolve(cwd, searchPath);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) add(searchPath);
      }
    }
}

/** The file of a `path:line`, `path:a-b` or `path (note)` citation. */
export const citedFile = (citation: string): string =>
  String(citation)
    .replace(/\s*\(.*\)\s*$/, '')
    .split(':')[0]!
    .trim();

/**
 * Citations a worker can't have checked. A cited file must be one it opened (`read`) or one its
 * prompt gave it (`provided`). With `root`, a cited line or range must also exist in the file.
 */
export function untrustedCitations(
  citations: string[],
  read: Set<string>,
  provided: Set<string>,
  root?: string,
): string[] {
  return citations.filter((c) => {
    const file = citedFile(c);
    if (!read.has(file) && !provided.has(file)) return true;
    const lines = String(c)
      .replace(/\s*\(.*\)\s*$/, '')
      .split(':')[1]
      ?.trim();
    if (!root || !lines) return false;
    const full = path.join(root, file);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return true;
    const count = fs.readFileSync(full, 'utf8').split('\n').length;
    return lines
      .split('-')
      .map((n) => Number.parseInt(n, 10))
      .some((n) => Number.isNaN(n) || n < 1 || n > count);
  });
}
