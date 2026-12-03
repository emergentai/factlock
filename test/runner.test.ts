import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileDep, sliceDep } from '../src/facts.ts';
import { LlmError } from '../src/llm/claude-code.ts';
import type { Store } from '../src/store.ts';
import type { Check, Extractor, ExtractResult, FactView, Finding, Target } from '../src/types.ts';
import { harness, target } from './helpers.ts';

/**
 * A fake two-stage check. Stage 1 reads `src/<name>.txt` (cached code). Stage 2 is a fake LLM step
 * that only exists for targets whose text mentions "rule", and depends on one slice of stage 1's
 * output (`len`), so edits that keep the length don't re-run it.
 */
function fakeCheck(
  calls: { read: number; judge: number },
  opts: {
    failJudge?: boolean;
    failJudgeCostUsd?: number;
    failRead?: boolean;
    batchJudge?: boolean;
    version?: string;
  } = {},
): Check {
  const read: Extractor<{ text: string; len: number }> = {
    id: 'read',
    version: '1',
    producer: 'code',
    cached: true,
    stage: 1,
    subjects: (t) => [String(t.meta?.name)],
    async run(subject, _facts, ctx) {
      calls.read++;
      if (opts.failRead) throw new Error('read failed');
      const rel = `src/${subject}.txt`;
      const text = fs.readFileSync(path.join(ctx.root, rel), 'utf8');
      return { payload: { text, len: text.length }, deps: [fileDep(ctx.root, rel)] };
    },
  };
  const judgeOne = async (subject: string, facts: FactView) => {
    calls.judge++;
    if (opts.failJudge) throw new Error('worker failed');
    if (opts.failJudgeCostUsd !== undefined)
      throw new LlmError('worker failed', opts.failJudgeCostUsd);
    const r = facts.get<{ len: number }>('read', subject);
    return {
      payload: { gap: (r?.payload.len ?? 0) > 6 },
      deps: [sliceDep(facts, 'read', subject, 'len')],
      costUsd: 0.5,
    };
  };
  const judge: Extractor<{ gap: boolean }> = {
    id: 'judge',
    version: opts.version ?? '1',
    producer: 'llm',
    cached: true,
    stage: 2,
    subjects: (t, facts) =>
      facts.get<{ text: string }>('read', String(t.meta?.name))?.payload.text.includes('rule')
        ? [String(t.meta?.name)]
        : [],
    run: judgeOne,
    ...(opts.batchJudge && {
      async runBatch(subjects: string[], facts: FactView) {
        const out = new Map<string, ExtractResult<{ gap: boolean }>>();
        for (const s of subjects) out.set(s, await judgeOne(s, facts));
        return out;
      },
    }),
  };
  return {
    id: 'gap',
    appliesTo: (t) => t.kind === 'mutation',
    extractors: [read, judge],
    evaluate(targets, facts) {
      const findings: Finding[] = [];
      const inputs = targets.map((t) => {
        const j = facts.get<{ gap: boolean }>('judge', String(t.meta?.name));
        if (j?.payload.gap)
          findings.push({
            check: 'gap',
            target: t.id,
            locus: 'input.name',
            rule: 'length',
            discriminator: '',
            confirmed: true,
            fresh: j.fresh,
            severity: 'low',
            message: 'name length is not validated',
            evidence: [j.key],
          });
        return { check: 'gap', target: t.id, fresh: j?.fresh ?? true, missing: [] };
      });
      return { findings, inputs };
    },
  };
}

const write = (root: string, name: string, text: string) => {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', `${name}.txt`), text);
};

/** Everything a run recorded, minus the run id and history, for comparison. */
const snapshot = (store: Store, runId: string) =>
  JSON.stringify({
    findings: store.findings(runId).map(({ since: _, ...f }) => f),
    results: store.results(runId),
    measurements: store.measurements(runId),
  });

const m = (id: string, name: string) => target(id, 'mutation', { name });
const TARGETS: Target[] = [
  m('createThing@internal', 'createThing'),
  m('createThing@public', 'createThing'),
  m('deleteThing@internal', 'deleteThing'),
  target('things@internal', 'query', { name: 'things' }),
];

describe('runner', () => {
  let h: Awaited<ReturnType<typeof harness>>;
  let calls: { read: number; judge: number };

  beforeEach(async () => {
    h = await harness();
    calls = { read: 0, judge: 0 };
    write(h.root, 'createThing', 'has a rule');
    write(h.root, 'deleteThing', 'plain');
  });
  afterEach(() => h.store.close());

  it('reports progress per subject and stage, and nothing for a dry run or a warm rerun', async () => {
    const events: { stage: number; done: number; total: number }[] = [];
    const progress = (e: { stageIndex: number; done: number; total: number }) =>
      events.push({ stage: e.stageIndex, done: e.done, total: e.total });
    await h.run([fakeCheck(calls)], TARGETS, { dryRun: true, progress });
    expect(events).toEqual([]);
    await h.run([fakeCheck(calls)], TARGETS, { progress });
    expect(events.filter((e) => e.stage === 1).map((e) => e.done)).toEqual([0, 1, 2]);
    expect(events.filter((e) => e.stage === 2).map((e) => e.done)).toEqual([0, 1]);
    events.length = 0;
    await h.run([fakeCheck(calls)], TARGETS, { progress });
    expect(events).toEqual([]);
  });

  it('shares Facts between targets with the same subject and writes n/a where a check does not apply', async () => {
    const s = await h.run([fakeCheck(calls)], TARGETS);
    expect(calls).toEqual({ read: 2, judge: 1 });
    expect(h.store.results(s.runId!).map((r) => `${r.target} ${r.status} ${r.reason}`)).toEqual([
      'createThing@internal fail ',
      'createThing@public fail ',
      'deleteThing@internal pass ',
      'things@internal n/a not-applicable',
    ]);
  });

  it('a warm rerun is identical and makes no extractor calls', async () => {
    const a = await h.run([fakeCheck(calls)], TARGETS);
    calls = { read: 0, judge: 0 };
    const b = await h.run([fakeCheck(calls)], TARGETS);
    expect(calls).toEqual({ read: 0, judge: 0 });
    expect(b.llmCostUsd).toBe(0);
    expect(snapshot(h.store, b.runId!)).toBe(snapshot(h.store, a.runId!));
  });

  it('keeps finding history: since stays the first run while the finding stays open', async () => {
    const a = await h.run([fakeCheck(calls)], TARGETS);
    const b = await h.run([fakeCheck(calls)], TARGETS);
    expect(h.store.findings(b.runId!).map((f) => f.since)).toEqual([a.runId, a.runId]);
  });

  it('keeps a Fact valid when only an unused part of its upstream changes', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    write(h.root, 'createThing', 'had a rule');
    calls = { read: 0, judge: 0 };
    await h.run([fakeCheck(calls)], TARGETS);
    expect(calls).toEqual({ read: 1, judge: 0 });
  });

  it('re-extracts when the used slice changes, resolves the finding, and reuses the old Fact after a revert', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    write(h.root, 'createThing', 'rule');
    calls = { read: 0, judge: 0 };
    const changed = await h.run([fakeCheck(calls)], TARGETS);
    expect(calls).toEqual({ read: 1, judge: 1 });
    expect(h.store.findings(changed.runId!).map((f) => f.state)).toEqual(['resolved', 'resolved']);
    write(h.root, 'createThing', 'has a rule');
    calls = { read: 0, judge: 0 };
    const reverted = await h.run([fakeCheck(calls)], TARGETS);
    expect(calls).toEqual({ read: 0, judge: 0 });
    // A finding that comes back after being resolved starts a new history.
    expect(h.store.findings(reverted.runId!).map((f) => f.since)).toEqual([
      reverted.runId,
      reverted.runId,
    ]);
  });

  it('re-asks LLM extractors when the model changes, but keeps code Facts', async () => {
    await h.run([fakeCheck(calls)], TARGETS, { model: 'a' });
    calls = { read: 0, judge: 0 };
    await h.run([fakeCheck(calls)], TARGETS, { model: 'b' });
    expect(calls).toEqual({ read: 0, judge: 1 });
    calls = { read: 0, judge: 0 };
    await h.run([fakeCheck(calls)], TARGETS, { model: 'a' });
    expect(calls).toEqual({ read: 0, judge: 0 });
  });

  it('invalidates every Fact of an extractor whose version is bumped', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    calls = { read: 0, judge: 0 };
    await h.run([fakeCheck(calls, { version: '2' })], TARGETS);
    expect(calls).toEqual({ read: 0, judge: 1 });
  });

  it('keeps the old Fact as stale when a refresh fails, and finishes the run as partial', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    write(h.root, 'createThing', 'rule!');
    const s = await h.run([fakeCheck(calls, { failJudge: true })], TARGETS);
    expect(s.failed).toHaveLength(1);
    expect(h.store.run(s.runId!)?.status).toBe('partial');
    expect(h.store.results(s.runId!).find((r) => r.target === 'createThing@internal')).toMatchObject({
      status: 'fail',
      fresh: false,
    });
  });

  it('marks a cached Fact stale when the upstream Fact it reads is stale', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    write(h.root, 'createThing', 'has a rulE');
    calls = { read: 0, judge: 0 };
    const s = await h.run([fakeCheck(calls, { failRead: true })], TARGETS);
    expect(calls.judge).toBe(0);
    expect(h.store.results(s.runId!).find((r) => r.target === 'createThing@internal')).toMatchObject({
      status: 'fail',
      fresh: false,
    });
  });

  it('stops LLM work at the run budget and falls back', async () => {
    const s = await h.run([fakeCheck(calls)], TARGETS, { budgetUsd: 0 });
    expect(calls.judge).toBe(0);
    expect(s.budgetStopped).toBe(true);
  });

  it('charges failed worker calls to the run budget', async () => {
    write(h.root, 'deleteThing', 'another rule');
    const s = await h.run([fakeCheck(calls, { failJudgeCostUsd: 0.6 })], TARGETS, {
      budgetUsd: 0.5,
      concurrency: 1,
    });
    expect(calls.judge).toBe(1);
    expect(s.llmCostUsd).toBe(0.6);
    expect(s.failed.map((f) => f.error)).toEqual(['worker failed', 'run budget exhausted']);
  });

  it('charges a failed batch call once, not once per subject', async () => {
    write(h.root, 'deleteThing', 'another rule');
    const s = await h.run([fakeCheck(calls, { batchJudge: true, failJudgeCostUsd: 0.6 })], TARGETS);
    expect(s.failed).toHaveLength(2);
    expect(s.llmCostUsd).toBe(0.6);
  });

  it('a scoped run only records the targets in scope', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    write(h.root, 'createThing', 'rule');
    const scoped = await h.run([fakeCheck(calls)], TARGETS, { scope: ['createThing@int*'] });
    expect(h.store.results(scoped.runId!).map((r) => r.target)).toEqual(['createThing@internal']);
    // The public target still has run 1 as its latest result, with its finding open.
    expect(h.store.previousFindings('none', 'gap', 'createThing@public').map((f) => f.state)).toEqual([
      'open',
    ]);
  });

  it('applies finding and whole-target waivers, and reports expired ones', async () => {
    const s = await h.run([fakeCheck(calls)], TARGETS, {
      waivers: [
        { check: 'gap', targets: ['createThing@internal'], locus: 'input.name', rule: 'length', owner: '@a', reason: 'UX only', expires: '2027-01-01' },
        { check: 'gap', targets: ['*@public'], owner: '@a', reason: 'whole', expires: '2027-01-01' },
        { check: 'gap', targets: ['deleteThing@internal'], owner: '@a', reason: 'old', expires: '2026-01-01' },
      ],
    });
    expect(
      h.store.results(s.runId!).filter((r) => r.target.startsWith('createThing')).map((r) => `${r.status} ${r.reason}`),
    ).toEqual(['pass ', 'pass waived']);
    expect(h.store.findings(s.runId!).map((f) => f.state)).toEqual(['waived', 'waived']);
    expect(s.expiredWaivers).toHaveLength(1);
  });

  it('records baselined findings as debt, not failures', async () => {
    const s = await h.run([fakeCheck(calls)], TARGETS, {
      baseline: new Set(['gap|createThing@public|input.name|length']),
    });
    expect(h.store.findings(s.runId!).map((f) => `${f.target} ${f.state}`)).toEqual([
      'createThing@internal open',
      'createThing@public baselined',
    ]);
    expect(h.store.results(s.runId!).find((r) => r.target === 'createThing@public')?.status).toBe('pass');
  });

  it('rejects results for targets the check was not given', async () => {
    const bad: Check = {
      ...fakeCheck(calls),
      evaluate: () => ({ inputs: [{ check: 'gap', target: 'nope', fresh: true, missing: [] }] }),
    };
    await expect(h.run([bad], TARGETS)).rejects.toThrow(/not one of its targets/);
  });

  it('rejects duplicate findings, duplicate targets and clashing extractor ids', async () => {
    const dup: Check = {
      ...fakeCheck(calls),
      evaluate: (ts) => {
        const f = { check: 'gap', target: ts[0]!.id, locus: '', rule: 'r', discriminator: '', confirmed: true, fresh: true, severity: null, message: 'x', evidence: [] };
        return { findings: [f, { ...f }] };
      },
    };
    await expect(h.run([dup], TARGETS)).rejects.toThrow(/twice/);
    await expect(h.run([fakeCheck(calls)], [TARGETS[0]!, TARGETS[0]!])).rejects.toThrow(/duplicate target/);
    const other = { ...fakeCheck(calls), id: 'other' };
    await expect(h.run([fakeCheck(calls), other], TARGETS)).rejects.toThrow(/share the id/);
  });

  it('a dry run records nothing and runs no LLM step', async () => {
    const s = await h.run([fakeCheck(calls)], TARGETS, { dryRun: true });
    expect(s.runId).toBeNull();
    expect(calls.judge).toBe(0);
    expect(s.extracted.filter((w) => w.producer === 'llm')).toHaveLength(1);
    expect(h.store.latestRunId()).toBeUndefined();
  });

  it('records Facts once when nothing changed', async () => {
    await h.run([fakeCheck(calls)], TARGETS);
    await h.run([fakeCheck(calls)], TARGETS);
    const n = h.store.db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number };
    // 4 targets + 2 read + 1 judge
    expect(n.n).toBe(7);
  });

  it('uses defaultStatus when a check has none: unknown when inputs are missing', async () => {
    const check: Check = {
      id: 'c',
      extractors: [],
      evaluate: (ts) => ({ inputs: ts.map((t) => ({ check: 'c', target: t.id, fresh: true, missing: ['x'] })) }),
    };
    const s = await h.run([check], [target('a')]);
    expect(h.store.results(s.runId!)[0]).toMatchObject({ status: 'unknown', reason: 'missing: x' });
  });
});
