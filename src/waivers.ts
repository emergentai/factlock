import fs from 'node:fs';
import type { Finding, Waiver } from './types.ts';
import { findingDisplay, globMatch } from './util.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads and validates a waivers file. A missing file means no waivers. */
export function loadWaivers(file: string): Waiver[] {
  if (!fs.existsSync(file)) return [];
  const list = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  if (!Array.isArray(list)) throw new Error(`${file}: expected a JSON array`);
  list.forEach((w: Partial<Waiver>, i) => {
    const where = `${file}[${i}]`;
    if (!w || typeof w !== 'object') throw new Error(`${where}: not an object`);
    if (typeof w.check !== 'string' || !w.check)
      throw new Error(`${where}: needs "check"`);
    if (!Array.isArray(w.targets) || w.targets.length === 0)
      throw new Error(`${where}: needs a non-empty "targets" list`);
    for (const k of ['owner', 'reason'] as const)
      if (typeof w[k] !== 'string' || !w[k])
        throw new Error(`${where}: needs "${k}"`);
    if (typeof w.expires !== 'string' || !DATE.test(w.expires))
      throw new Error(`${where}: "expires" must be YYYY-MM-DD`);
  });
  return list as Waiver[];
}

/** Splits waivers into those in force on `day` (YYYY-MM-DD) and the expired ones. */
export function partitionWaivers(
  list: Waiver[],
  day: string,
): { active: Waiver[]; expired: Waiver[] } {
  const active: Waiver[] = [];
  const expired: Waiver[] = [];
  for (const w of list) (w.expires < day ? expired : active).push(w);
  return { active, expired };
}

const covers = (w: Waiver, check: string, target: string): boolean =>
  w.check === check && w.targets.some((p) => globMatch(p, target));

const isWhole = (w: Waiver): boolean =>
  w.locus === undefined && w.rule === undefined;

/** A waiver with neither `locus` nor `rule` waives the whole target for that check. */
export function wholeTargetWaiver(
  active: Waiver[],
  check: string,
  target: string,
): Waiver | undefined {
  return active.find((w) => covers(w, check, target) && isWhole(w));
}

/** The first active waiver that covers this finding. Unset fields match anything. */
export function findingWaiver(
  active: Waiver[],
  f: Finding,
): Waiver | undefined {
  return active.find(
    (w) =>
      covers(w, f.check, f.target) &&
      (w.locus === undefined || w.locus === f.locus) &&
      (w.rule === undefined || w.rule === f.rule) &&
      (w.discriminator === undefined || w.discriminator === f.discriminator),
  );
}

// ---------------------------------------------------------------- baseline

/**
 * A baseline is a list of finding identities accepted as existing debt. Findings in it are
 * recorded as `baselined` instead of `open`, so you can adopt a check on a large codebase and
 * still fail CI on anything new.
 */
export function loadBaseline(file: string): Set<string> {
  if (!fs.existsSync(file)) return new Set();
  const data = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    findings?: unknown;
  };
  if (!Array.isArray(data.findings))
    throw new Error(`${file}: expected { "findings": [ ... ] }`);
  return new Set(data.findings.map(String));
}

export function writeBaseline(file: string, findings: Finding[]): number {
  const ids = [...new Set(findings.map(findingDisplay))].sort();
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        $comment:
          'Accepted existing findings. Written by `factlock baseline`; shrink it, never grow it by hand.',
        findings: ids,
      },
      null,
      2,
    )}\n`,
  );
  return ids.length;
}
