import crypto from 'node:crypto';
import fs from 'node:fs';
import type { FindingId } from './types.ts';

/** JSON with object keys sorted, so equal values always hash and print the same. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort())
      out[k] = sortKeys((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

export const sha256 = (text: string | Buffer): string =>
  crypto.createHash('sha256').update(text).digest('hex');

/** Hash of any JSON value, independent of key order. */
export const hashValue = (value: unknown): string =>
  sha256(stableStringify(value ?? null));

/** sha256 of a file's bytes, or `missing`. A dependency on a missing file is valid until it appears. */
export function hashFile(file: string): string {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return 'missing';
  }
}

/** Dot path into a JSON value: `args.input.name`, `callsites.0`. An empty path is the value itself. */
export function slicePath(value: unknown, path: string): unknown {
  if (!path) return value;
  let cur: unknown = value;
  for (const seg of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** `check|target|locus|rule|discriminator`, without empty trailing parts. */
export function findingDisplay(f: FindingId): string {
  const parts = [f.check, f.target, f.locus, f.rule, f.discriminator];
  while (parts.length > 2 && !parts[parts.length - 1]) parts.pop();
  return parts.join('|');
}

/** Runs `fn` over `items` with at most `concurrency` in flight. */
export async function pool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (next < items.length) await fn(items[next++] as T);
    },
  );
  await Promise.all(workers);
}

export const byKey =
  <T>(key: (t: T) => string) =>
  (a: T, b: T): number =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

export function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

/** `*` matches any run of characters (including none); everything else is literal. */
export function globMatch(pattern: string, value: string): boolean {
  if (!pattern.includes('*')) return pattern === value;
  const re = new RegExp(
    `^${pattern
      .split('*')
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );
  return re.test(value);
}

/** Today as YYYY-MM-DD in UTC. */
export const today = (): string => new Date().toISOString().slice(0, 10);
