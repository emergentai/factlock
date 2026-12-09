// Runs factlock's claude-security-review check and a triaged Semgrep check against real CVEs from
// the OpenSSF CVE Benchmark (https://github.com/ossf-cve-benchmark/ossf-cve-benchmark): the code
// just before each fix, then the fix, the way CI with a cached store would see them.
//
//   node cve.mjs select [N=15]   pick N CVEs small enough to review whole (no LLM, free)
//   node cve.mjs run [CVE...]    review each picked CVE before and after its fix (LLM, costs money)
//   node cve.mjs report          print the results as markdown
//
// Needs: a clone of the benchmark (BENCH_DIR, default ./data/ossf-cve-benchmark), semgrep on the
// PATH, and Claude Code signed in (or FACTLOCK_BACKEND and an API key).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, matchesGlobs, parseFrontMatter, Store } from '../../dist/index.js';
import { TEMPLATES } from '../../dist/templates.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(HERE, 'data');
const BENCH = process.env.BENCH_DIR ?? path.join(DATA, 'ossf-cve-benchmark');
const REPOS = path.join(DATA, 'repos');
const RESULTS = path.join(HERE, 'results');
const PICKED = path.join(RESULTS, 'picked.json');
const CLI = path.join(HERE, '../../dist/cli.js');
const MAX_FILES = Number(process.env.MAX_FILES ?? 25);
const NEAR = 10; // a finding "hits" the CVE when it cites a line this close to the weakness

const review = parseFrontMatter(TEMPLATES['claude-security-review'].body).data;
const SEMGREP = `---
description: Semgrep alerts, triaged
run: semgrep scan --config p/javascript --config p/nodejs --sarif --quiet --metrics=off --timeout 60
files: ${JSON.stringify(review.files)}
exclude: ${JSON.stringify(review.exclude)}
tools: read
max-usd: 0.4
---
`;

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const covered = (dir) => listFiles(dir).filter((f) => matchesGlobs(f, review.files, review.exclude));

function clone(cve) {
  const dir = path.join(REPOS, cve.CVE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(REPOS, { recursive: true });
    execFileSync('git', ['clone', '-q', '--filter=blob:none', '--no-checkout', cve.repository, dir], {
      stdio: 'ignore',
      timeout: 120_000,
    });
  }
  return dir;
}

function select(n) {
  if (!fs.existsSync(BENCH))
    execFileSync('git', ['clone', '-q', '--depth', '1', 'https://github.com/ossf-cve-benchmark/ossf-cve-benchmark', BENCH]);
  const picked = [];
  for (const f of fs.readdirSync(path.join(BENCH, 'CVEs')).sort()) {
    if (picked.length >= n) break;
    const cve = JSON.parse(fs.readFileSync(path.join(BENCH, 'CVEs', f), 'utf8'));
    const weak = cve.prePatch?.weaknesses?.[0]?.location;
    if (cve.state !== 'PUBLISHED' || !weak?.file || !cve.postPatch?.commit) continue;
    let dir;
    try {
      dir = clone(cve);
      git(dir, 'checkout', '-q', '--force', cve.prePatch.commit);
      git(dir, 'cat-file', '-e', cve.postPatch.commit);
    } catch {
      console.log(`${cve.CVE}: cannot check out, skipped`);
      continue;
    }
    const files = covered(dir);
    if (!files.length || files.length > MAX_FILES || !files.includes(weak.file)) {
      console.log(`${cve.CVE}: ${files.length} files${files.includes(weak.file) ? '' : ', weakness not covered'}, skipped`);
      continue;
    }
    // How long the vulnerable line had been in the code when it was fixed: a reviewer that only
    // reads diffs, adopted any time after the line was written, never looks at it.
    let ageDays = null;
    try {
      const blame = git(dir, 'blame', '--porcelain', '-L', `${weak.line},${weak.line}`, cve.prePatch.commit, '--', weak.file);
      const written = Number(/^author-time (\d+)/m.exec(blame)?.[1]);
      const fixed = Number(git(dir, 'log', '-1', '--format=%at', cve.postPatch.commit));
      ageDays = Math.round((fixed - written) / 86400);
    } catch {}
    picked.push({ cve: cve.CVE, repository: cve.repository, pre: cve.prePatch.commit, post: cve.postPatch.commit, weakness: weak, explanation: cve.prePatch.weaknesses[0].explanation, cwes: cve.CWEs, files: files.length, ageDays });
    console.log(`${cve.CVE}: ${files.length} files, line ${ageDays ?? '?'} days old at the fix: picked`);
  }
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(PICKED, `${JSON.stringify(picked, null, 2)}\n`);
  console.log(`Picked ${picked.length} CVEs → ${path.relative(process.cwd(), PICKED)}`);
}

function factlock(dir, extra = []) {
  const r = spawnSync(process.execPath, [CLI, 'run', '--fail-on', 'none', '--json', '--budget-usd', process.env.BUDGET ?? '6', ...extra], {
    cwd: dir,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  });
  if (r.status !== 0) throw new Error(`factlock failed in ${dir}:\n${r.stderr}`);
  const failed = /· (\d+) failed/.exec(r.stderr);
  return { data: JSON.parse(r.stdout), failed: failed ? Number(failed[1]) : 0, log: r.stderr };
}

/** Findings of one check near the weakness. */
const hits = (findings, check, weak) =>
  findings.filter(
    (f) => f.check === check && f.target === weak.file && Math.abs((f.detail?.line ?? -1e9) - weak.line) <= NEAR,
  );

/** Every Semgrep alert near the weakness, with the triage verdict it got (from the store). */
async function semgrepAtWeakness(dir, weak) {
  const store = await Store.open(path.join(dir, '.factlock'));
  try {
    const blob = store.latestBlob('scan-semgrep', 'semgrep');
    if (!blob) return [];
    const scan = store.readBlob(blob);
    return Object.entries(scan.alerts)
      .filter(([, a]) => a.file === weak.file && Math.abs(a.line - weak.line) <= NEAR)
      .map(([id, a]) => {
        const t = store.latestBlob('triage-semgrep', `${a.file}#${id}`);
        return { rule: a.rule, line: a.line, verdict: t ? store.readBlob(t).verdict : 'not triaged' };
      });
  } finally {
    store.close();
  }
}

async function runOne(p) {
  const dir = clone({ CVE: p.cve, repository: p.repository });
  git(dir, 'checkout', '-q', '--force', p.pre);
  fs.rmSync(path.join(dir, '.factlock'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'factlock'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'factlock', 'claude-security-review.md'), TEMPLATES['claude-security-review'].body);
  fs.writeFileSync(path.join(dir, 'factlock', 'semgrep.md'), SEMGREP);
  const step = async (label) => {
    const t0 = Date.now();
    const r = factlock(dir);
    const d = r.data;
    const stats = d.run.params.stats ?? {};
    const sum = (k) => d.measurements.filter((m) => m.metric === `scanner.${k}`).reduce((a, m) => a + m.value, 0);
    const open = d.findings.filter((f) => f.state === 'open');
    return {
      label,
      seconds: Math.round((Date.now() - t0) / 1000),
      costUsd: d.run.llmCostUsd,
      llmCalls: stats.llmCalls ?? 0,
      reused: stats.llmReused ?? 0,
      failed: r.failed,
      review: {
        open: open.filter((f) => f.check === 'claude-security-review').length,
        hits: hits(open, 'claude-security-review', p.weakness).map((f) => ({ id: f.id, line: f.detail.line, message: f.message })),
        resolvedHits: hits(d.findings.filter((f) => f.state === 'resolved'), 'claude-security-review', p.weakness).length,
      },
      semgrep: {
        alerts: sum('alerts'),
        real: sum('real'),
        uncertain: sum('uncertain'),
        dismissed: sum('dismissed'),
        untriaged: sum('untriaged'),
        // Every alert at the weakness, whatever triage said: a dismissed one is a missed CVE.
        hits: await semgrepAtWeakness(dir, p.weakness),
      },
    };
  };
  const before = await step('before the fix');
  git(dir, 'checkout', '-q', '--force', p.post);
  const after = await step('after the fix');
  const out = { ...p, before, after };
  fs.writeFileSync(path.join(RESULTS, `${p.cve}.json`), `${JSON.stringify(out, null, 2)}\n`);
  return out;
}

async function run(only) {
  const picked = JSON.parse(fs.readFileSync(PICKED, 'utf8')).filter((p) => !only.length || only.includes(p.cve));
  for (const p of picked) {
    if (fs.existsSync(path.join(RESULTS, `${p.cve}.json`)) && !only.length) {
      console.log(`${p.cve}: done before, skipped`);
      continue;
    }
    try {
      const r = await runOne(p);
      console.log(
        `${p.cve}: review ${r.before.review.hits.length ? 'HIT' : 'miss'} (${r.before.review.open} open) · semgrep ${r.before.semgrep.alerts} alerts → ${r.before.semgrep.real} real, ${r.before.semgrep.dismissed} dismissed${r.before.semgrep.hits.length ? ', HIT' : ''} · $${r.before.costUsd.toFixed(2)} then $${r.after.costUsd.toFixed(2)} after the fix`,
      );
    } catch (e) {
      console.log(`${p.cve}: ${e.message.split('\n').slice(0, 3).join(' ')}`);
    }
  }
}

// Denial-of-service weaknesses (ReDoS, resource exhaustion, crashes): Anthropic's rules tell the
// review not to report these, so a miss on them is the rules working as written.
const DOS = new Set(['CWE-400', 'CWE-730', 'CWE-770', 'CWE-1333']);
const outOfScope = (r) => r.cwes.every((c) => DOS.has(c)) || /crash/i.test(r.explanation);

function report() {
  const rows = fs
    .readdirSync(RESULTS)
    .filter((f) => /^CVE-.*\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RESULTS, f), 'utf8')));
  const L = [];
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '–');
  const n = rows.length;
  const reviewHit = rows.filter((r) => r.before.review.hits.length).length;
  const inScope = rows.filter((r) => !outOfScope(r));
  const inScopeHit = inScope.filter((r) => r.before.review.hits.length).length;
  const reviewFixed = rows.filter((r) => r.before.review.hits.length && r.after.review.resolvedHits >= r.before.review.hits.length).length;
  const semAlerts = rows.reduce((a, r) => a + r.before.semgrep.alerts, 0);
  const semReal = rows.reduce((a, r) => a + r.before.semgrep.real, 0);
  const semDismissed = rows.reduce((a, r) => a + r.before.semgrep.dismissed, 0);
  const semUncertain = rows.reduce((a, r) => a + r.before.semgrep.uncertain, 0);
  const semHit = rows.filter((r) => r.before.semgrep.hits.length).length;
  const semKept = rows.filter((r) => r.before.semgrep.hits.some((h) => h.verdict !== 'false-positive')).length;
  const cost = (k) => rows.reduce((a, r) => a + r[k].costUsd, 0);
  const calls = (k) => rows.reduce((a, r) => a + r[k].llmCalls, 0);
  const old = rows.filter((r) => r.ageDays != null && r.ageDays > 365).length;
  L.push(`# CVE benchmark: ${n} CVEs from the OpenSSF CVE Benchmark`, '');
  L.push(`- Security review (claude-security-review) reported the CVE (a finding within ${NEAR} lines of it) before the fix: **${inScopeHit} of the ${inScope.length}** CVEs its rules cover (${pct(inScopeHit, inScope.length)}), and ${reviewHit} of all ${n}. The other ${n - inScope.length} are denial of service (ReDoS, resource exhaustion, crashes), which Anthropic's rules exclude. The finding resolved after the fix in ${reviewFixed} of the ${reviewHit} hits.`);
  L.push(`- Semgrep: ${semAlerts} alerts before the fix. Triage: ${semReal} real, ${semUncertain} uncertain, ${semDismissed} dismissed (${pct(semDismissed, semAlerts)}). Semgrep flagged the CVE in ${semHit} of ${n}; triage kept it (real or uncertain) in ${semKept} of those ${semHit}.`);
  L.push(`- Cost: first full review $${cost('before').toFixed(2)} (${calls('before')} LLM calls); after the fix commit, with the cache, $${cost('after').toFixed(2)} (${calls('after')} calls).`);
  L.push(`- ${old} of ${rows.filter((r) => r.ageDays != null).length} vulnerable lines were more than a year old when fixed: a reviewer of diffs adopted in that year never reads them.`, '');
  L.push('| CVE | Kind | Files | Line age (days) | Review hit | Fixed → resolved | Semgrep alerts | Real / uncertain / dismissed | Semgrep hit (verdict) | $ before | $ after |', '|---|---|---:|---:|---|---|---:|---|---|---:|---:|');
  for (const r of rows.sort((a, b) => (a.cve < b.cve ? -1 : 1))) {
    const s = r.before.semgrep;
    L.push(
      `| ${r.cve} | ${r.explanation}${outOfScope(r) ? ' (DoS: excluded by the rules)' : ''} | ${r.files} | ${r.ageDays ?? '?'} | ${r.before.review.hits.length ? 'yes' : 'no'} | ${r.before.review.hits.length ? (r.after.review.resolvedHits ? 'yes' : 'no') : '–'} | ${s.alerts} | ${s.real} / ${s.uncertain} / ${s.dismissed} | ${s.hits.length ? s.hits.map((h) => h.verdict).join(', ') : 'no'} | ${r.before.costUsd.toFixed(2)} | ${r.after.costUsd.toFixed(2)} |`,
    );
  }
  console.log(L.join('\n'));
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'select') select(Number(args[0] ?? 15));
else if (cmd === 'run') await run(args);
else if (cmd === 'report') report();
else console.log('usage: node cve.mjs select [N] | run [CVE...] | report');
