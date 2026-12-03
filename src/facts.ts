import path from 'node:path';
import type { Store, StoredFact } from './store.ts';
import type { Dep, FactRef, FactView } from './types.ts';
import { hashFile, hashValue, sha256, slicePath } from './util.ts';

const viewKey = (extractor: string, subject: string): string =>
  `${extractor}\u0000${subject}`;

/** The Facts available to one run, filled stage by stage. */
export class RunFacts implements FactView {
  private readonly map = new Map<string, FactRef>();

  set(ref: FactRef): void {
    this.map.set(viewKey(ref.extractor, ref.subject), ref);
  }

  get<P = unknown>(extractor: string, subject: string): FactRef<P> | undefined {
    return this.map.get(viewKey(extractor, subject)) as FactRef<P> | undefined;
  }

  all<P = unknown>(extractor: string): FactRef<P>[] {
    return [...this.map.values()]
      .filter((f) => f.extractor === extractor)
      .sort((a, b) => (a.subject < b.subject ? -1 : 1)) as FactRef<P>[];
  }
}

/** `<extractor>/<subject>#<path>`: extractor ids never contain `/`; paths never contain `#`. */
export function parseSliceRef(ref: string): {
  extractor: string;
  subject: string;
  path: string;
} {
  const slash = ref.indexOf('/');
  const hash = ref.lastIndexOf('#');
  return {
    extractor: ref.slice(0, slash),
    subject: ref.slice(slash + 1, hash),
    path: ref.slice(hash + 1),
  };
}

export const sliceRef = (
  extractor: string,
  subject: string,
  path: string,
): string => `${extractor}/${subject}#${path}`;

/**
 * A dependency on part of another extractor's output in this run. Pass `''` as the path to
 * depend on the whole payload.
 */
export function sliceDep(
  facts: FactView,
  extractor: string,
  subject: string,
  path = '',
): Dep {
  const ref = facts.get(extractor, subject);
  return {
    type: 'slice',
    ref: sliceRef(extractor, subject, path),
    hash: ref ? hashValue(slicePath(ref.payload, path)) : 'missing',
  };
}

/** A dependency on a file under the project root (`rel` is relative to `root`). */
export function fileDep(root: string, rel: string): Dep {
  return { type: 'file', ref: rel, hash: hashFile(path.join(root, rel)) };
}

/** A dependency on an immutable external reference. Always valid; the ref is the identity. */
export function pinnedDep(ref: string): Dep {
  return { type: 'pinned', ref, hash: sha256(ref) };
}

/** Checks recorded inputs against the working tree and this run's Facts. */
export class DepChecker {
  private readonly files = new Map<string, string>();
  private readonly root: string;
  private readonly facts: FactView;

  constructor(root: string, facts: FactView) {
    this.root = root;
    this.facts = facts;
  }

  current(dep: Dep): string {
    if (dep.type === 'file') {
      let h = this.files.get(dep.ref);
      if (h === undefined) {
        h = hashFile(path.join(this.root, dep.ref));
        this.files.set(dep.ref, h);
      }
      return h;
    }
    if (dep.type === 'slice') {
      const s = parseSliceRef(dep.ref);
      const ref = this.facts.get(s.extractor, s.subject);
      return ref ? hashValue(slicePath(ref.payload, s.path)) : 'missing';
    }
    return dep.hash;
  }

  valid(fact: StoredFact): boolean {
    return fact.deps.every((d) => this.current(d) === d.hash);
  }
}

/**
 * Whether every upstream Fact that `deps` reads a slice of is fresh in this run. A Fact built on
 * a stale upstream (one whose refresh failed) is stale too, even when its own inputs match.
 */
export function slicesFresh(deps: Dep[], facts: FactView): boolean {
  return deps.every((d) => {
    if (d.type !== 'slice') return true;
    const s = parseSliceRef(d.ref);
    return facts.get(s.extractor, s.subject)?.fresh !== false;
  });
}

/** The newest stored Fact whose inputs all still match, or undefined. */
export function newestValid(
  store: Store,
  checker: DepChecker,
  extractor: string,
  version: string,
  subject: string,
): StoredFact | undefined {
  return store.facts(extractor, version, subject).find((f) => checker.valid(f));
}
