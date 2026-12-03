import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Finding } from '../src/types.ts';
import { findingDisplay, globMatch, hashValue, stableStringify } from '../src/util.ts';
import { findingWaiver, loadBaseline, loadWaivers, writeBaseline } from '../src/waivers.ts';
import { tmpDir } from './helpers.ts';

const f: Finding = {
  check: 'c', target: 'src/a.ts', locus: 'fn', rule: 'r', discriminator: '',
  confirmed: true, fresh: true, severity: null, message: '', evidence: [],
};
const w = { check: 'c', targets: ['src/*'], owner: '@me', reason: 'x', expires: '2030-01-01' };

describe('waivers', () => {
  it('matches unset fields as wildcards and target globs', () => {
    expect(findingWaiver([w], f)).toBe(w);
    expect(findingWaiver([{ ...w, rule: 'other' }], f)).toBeUndefined();
    expect(findingWaiver([{ ...w, targets: ['lib/*'] }], f)).toBeUndefined();
  });

  it('validates the file', () => {
    const dir = tmpDir('w');
    const file = path.join(dir, 'w.json');
    fs.writeFileSync(file, JSON.stringify([{ ...w, expires: 'soon' }]));
    expect(() => loadWaivers(file)).toThrow(/YYYY-MM-DD/);
    fs.writeFileSync(file, JSON.stringify([{ ...w, targets: [] }]));
    expect(() => loadWaivers(file)).toThrow(/targets/);
    expect(loadWaivers(path.join(dir, 'missing.json'))).toEqual([]);
  });

  it('round-trips a baseline', () => {
    const file = path.join(tmpDir('b'), 'b.json');
    expect(writeBaseline(file, [f, f])).toBe(1);
    expect([...loadBaseline(file)]).toEqual(['c|src/a.ts|fn|r']);
  });
});

describe('util', () => {
  it('keeps interior empty identity parts so identities stay unambiguous', () => {
    expect(findingDisplay({ ...f, locus: '' })).toBe('c|src/a.ts||r');
    expect(findingDisplay({ ...f, locus: '', rule: '' })).toBe('c|src/a.ts');
  });
  it('hashes independent of key order', () => {
    expect(stableStringify({ b: 1, a: [{ d: 1, c: 2 }] })).toBe('{"a":[{"c":2,"d":1}],"b":1}');
    expect(hashValue({ a: 1, b: 2 })).toBe(hashValue({ b: 2, a: 1 }));
  });
  it('globs with * only', () => {
    expect(globMatch('a*c', 'abbc')).toBe(true);
    expect(globMatch('a.c', 'abc')).toBe(false);
    expect(globMatch('x', 'x')).toBe(true);
  });
});
