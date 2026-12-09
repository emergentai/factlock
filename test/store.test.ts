import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Store } from '../src/store.ts';
import type { Dep } from '../src/types.ts';
import { tmpDir } from './helpers.ts';

const fact = (deps: Dep[], payload: unknown = { a: 1 }, version = '1') => ({
  extractor: 'x',
  version,
  subject: 's',
  producer: 'code' as const,
  status: 'ok' as const,
  payload,
  deps,
});

describe('Store', () => {
  let store: Store | undefined;
  afterEach(() => store?.close());

  it('stores a Fact with its deps and dedupes an identical one', async () => {
    store = await Store.open(tmpDir('store'));
    const a = store.putFact(fact([{ type: 'file', ref: 'a.rb', hash: 'h1' }]));
    const b = store.putFact(fact([{ type: 'file', ref: 'a.rb', hash: 'h1' }]));
    expect(b.id).toBe(a.id);
    expect(store.facts('x', '1', 's')[0]?.deps).toEqual([{ type: 'file', ref: 'a.rb', hash: 'h1' }]);
  });

  it('leaves no facts row when a dep insert fails', async () => {
    store = await Store.open(tmpDir('store'));
    const bad = { type: 'file', ref: 'a.rb', hash: null } as unknown as Dep;
    expect(() => store?.putFact(fact([bad]))).toThrow();
    expect(store.facts('x', '1', 's')).toEqual([]);
  });

  it('refuses a store written by a newer schema', async () => {
    const dir = tmpDir('store');
    store = await Store.open(dir);
    store.db.exec('PRAGMA user_version = 99');
    store.close();
    store = undefined;
    await expect(Store.open(dir)).rejects.toThrow(/newer factlock/);
  });

  it('gc drops dead versions and old rows, and their unreferenced blobs', async () => {
    const dir = tmpDir('store');
    store = await Store.open(dir);
    store.putFact(fact([], { v: 'old' }, '0'));
    for (let i = 0; i < 5; i++) store.putFact(fact([], { i }));
    const r = store.gc(new Map([['x', '1']]), 2);
    expect(r).toEqual({ facts: 4, blobs: 4 });
    expect(store.facts('x', '1', 's').map((f) => store!.readBlob(f.blob))).toEqual([{ i: 4 }, { i: 3 }]);
    expect(fs.readdirSync(`${dir}/facts`)).toHaveLength(2);
  });

  it('imports another store\'s Facts once, with their deps and blobs', async () => {
    const other = await Store.open(tmpDir('other'));
    other.putFact(fact([{ type: 'file', ref: 'a.rb', hash: 'h1' }], { from: 'pr' }));
    other.putFact({ ...fact([], { llm: true }), extractor: 'y', producer: 'llm', costUsd: 0.25 });
    other.close();
    store = await Store.open(tmpDir('store'));
    store.putFact(fact([{ type: 'file', ref: 'a.rb', hash: 'h0' }], { from: 'main' }));
    expect(store.importFacts(other.dir)).toEqual({ facts: 2, skipped: 0 });
    const x = store.facts('x', '1', 's');
    expect(x.map((f) => store!.readBlob(f.blob))).toEqual([{ from: 'pr' }, { from: 'main' }]);
    expect(x[0]?.deps).toEqual([{ type: 'file', ref: 'a.rb', hash: 'h1' }]);
    expect(store.facts('y', '1', 's')[0]?.costUsd).toBe(0.25);
    // A second import adds nothing.
    expect(store.importFacts(other.dir)).toEqual({ facts: 0, skipped: 2 });
  });

  it('imports nothing from a directory that is not a store', async () => {
    store = await Store.open(tmpDir('store'));
    expect(() => store!.importFacts(tmpDir('empty'))).toThrow(/no factlock store/);
  });
});
