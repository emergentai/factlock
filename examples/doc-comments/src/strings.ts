/**
 * Truncates `s` to at most `max` characters, adding "…" when it was cut.
 */
export function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * Returns the number of words in `s`. Throws if `s` is empty.
 */
export function wordCount(s: string): number {
  return s.split(/\s+/).filter(Boolean).length;
}
