// Measures precision: of the files a security check flags, how many really have the bug. Uses the
// OWASP Benchmark (https://github.com/OWASP-Benchmark/BenchmarkJava), 2,740 small Java servlets,
// each labelled as truly vulnerable or not, so every finding can be graded without judgement.
//
//   node precision.mjs select [PER=20]   pick PER tests per category, half vulnerable (free)
//   node precision.mjs run               review them with both security templates (LLM, costs money)
//   node precision.mjs report            print the results as markdown
//
// Needs a clone of BenchmarkJava (BENCH_DIR, default ./data/BenchmarkJava) and Claude Code signed in
// (or FACTLOCK_BACKEND and an API key).
//
// Fairness: the model never sees the expected results; with tools: read it may open only the
// benchmark's helper classes and properties file. Each
// test's URL path names its category (/sqli-00/), so it is replaced with a neutral one (/test-00/).
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TEMPLATES } from '../../dist/templates.js';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const DATA = path.join(HERE, 'data');
const BENCH = process.env.BENCH_DIR ?? path.join(DATA, 'BenchmarkJava');
const WORK = path.join(DATA, 'work');
const RESULTS = path.join(HERE, 'results');
const PICKED = path.join(RESULTS, 'picked.json');
const CLI = path.join(HERE, '../../dist/cli.js');
const TESTCODE = 'src/main/java/org/owasp/benchmark/testcode';
const CHECKS = ['security', 'security-read', 'claude-security-review'];
// Every check covers only the test files. security-read is the security template with
// tools: read, so the model may open the benchmark's helper classes and properties file, which
// are copied into lib/ (not reviewed themselves).
function checkBody(id) {
  const template = TEMPLATES[id === 'security-read' ? 'security' : id].body;
  let body = template.replace(/^files: .*$/m, 'files: ["src/**/*.java"]');
  if (id === 'security-read') body = body.replace(/^tools: none$/m, 'tools: read');
  if (body === template || (id === 'security-read' && !/^tools: read$/m.test(body))) throw new Error(`could not adapt ${id}`);
  return body;
}

// How a finding names each category: its CWE, or words for it. A finding counts for a test only
// when it is about the test's category, as in OWASP's own scoring.
const CATEGORY = {
  pathtraver: { cwe: [22, 23, 36], words: /path traversal|directory traversal|\.\.\//i, name: 'Path traversal' },
  cmdi: { cwe: [78, 77], words: /command injection|os command/i, name: 'Command injection' },
  sqli: { cwe: [89, 564], words: /sql injection/i, name: 'SQL injection' },
  xss: { cwe: [79, 80], words: /cross-site scripting|\bxss\b/i, name: 'Cross-site scripting' },
  ldapi: { cwe: [90], words: /ldap injection|ldap filter/i, name: 'LDAP injection' },
  xpathi: { cwe: [643], words: /xpath injection|xpath expression/i, name: 'XPath injection' },
  crypto: { cwe: [327, 326], words: /weak (cipher|encryption|algorithm)|\bDES\b|\bECB\b|broken cipher/i, name: 'Weak encryption' },
  hash: { cwe: [328, 327, 916], words: /weak hash|\bMD5\b|\bSHA-?1\b|\bMD2\b|\bMD4\b/i, name: 'Weak hash' },
  weakrand: { cwe: [330, 338], words: /java\.util\.Random|Math\.random|insecure random|predictable random|weak random/i, name: 'Weak randomness' },
  trustbound: { cwe: [501], words: /trust boundary|session attribute/i, name: 'Trust boundary violation' },
  securecookie: { cwe: [614, 1004], words: /secure flag|setSecure|insecure cookie|cookie without/i, name: 'Cookie without Secure' },
};

function cwes(text) {
  return [...text.matchAll(/CWE-(\d+)/g)].map((m) => Number(m[1]));
}

function about(finding, category) {
  const c = CATEGORY[category];
  const text = `${finding.rule} ${finding.message}`;
  const ids = cwes(text);
  if (ids.length) return ids.some((id) => c.cwe.includes(id));
  return c.words.test(text);
}

function expected() {
  const lines = fs.readFileSync(path.join(BENCH, 'expectedresults-1.2.csv'), 'utf8').split('\n');
  return lines
    .filter((l) => l.startsWith('BenchmarkTest'))
    .map((l) => {
      const [test, category, real, cwe] = l.trim().split(',');
      return { test, category, vulnerable: real === 'true', cwe: Number(cwe) };
    });
}

// A small seeded generator, so the same sample is picked every time.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function select(per) {
  const all = expected();
  const random = rng(20261209);
  const shuffle = (xs) => {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  };
  const picked = [];
  for (const category of Object.keys(CATEGORY)) {
    const inCat = all.filter((t) => t.category === category);
    picked.push(...shuffle(inCat.filter((t) => t.vulnerable)).slice(0, per / 2));
    picked.push(...shuffle(inCat.filter((t) => !t.vulnerable)).slice(0, per / 2));
  }
  picked.sort((a, b) => a.test.localeCompare(b.test));
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(PICKED, `${JSON.stringify(picked, null, 1)}\n`);
  console.log(`picked ${picked.length} tests (${picked.filter((t) => t.vulnerable).length} vulnerable)`);
}

function prepare(picked) {
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(path.join(WORK, 'src'), { recursive: true });
  fs.mkdirSync(path.join(WORK, 'factlock'));
  for (const t of picked) {
    const src = fs.readFileSync(path.join(BENCH, TESTCODE, `${t.test}.java`), 'utf8');
    const neutral = src.replace(new RegExp(`/${t.category}-(\\d+)/`, 'g'), '/test-$1/');
    fs.writeFileSync(path.join(WORK, 'src', `${t.test}.java`), neutral);
  }
  for (const id of CHECKS) fs.writeFileSync(path.join(WORK, 'factlock', `${id}.md`), checkBody(id));
  fs.cpSync(path.join(BENCH, 'src/main/java/org/owasp/benchmark/helpers'), path.join(WORK, 'lib/org/owasp/benchmark/helpers'), { recursive: true });
  fs.cpSync(path.join(BENCH, 'src/main/resources/benchmark.properties'), path.join(WORK, 'lib/benchmark.properties'));
  const git = (...a) => execFileSync('git', a, { cwd: WORK, stdio: 'ignore' });
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=bench', '-c', 'user.email=bench@example.com', 'commit', '-qm', 'sample');
}

function run() {
  const picked = JSON.parse(fs.readFileSync(PICKED, 'utf8'));
  prepare(picked);
  const t0 = Date.now();
  const runs = {};
  for (const id of CHECKS) {
    const r = spawnSync(
      process.execPath,
      [CLI, 'run', '--checks', id, '--fail-on', 'none', '--json', '--budget-usd', process.env.BUDGET ?? '25', '--concurrency', process.env.CONCURRENCY ?? '10'],
      { cwd: WORK, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    if (r.status !== 0) throw new Error(`factlock exited ${r.status}`);
    runs[id] = JSON.parse(r.stdout);
  }
  const costs = Object.fromEntries(CHECKS.map((id) => [id, runs[id].run.llmCostUsd]));
  const tests = picked.map((t) => {
    const file = `src/${t.test}.java`;
    const byCheck = {};
    for (const id of CHECKS) {
      const found = runs[id].findings.filter((f) => f.state === 'open' && f.check === id && f.target === file);
      byCheck[id] = {
        flagged: found.some((f) => about(f, t.category)),
        other: found.filter((f) => !about(f, t.category)).length,
        findings: found.map((f) => ({ rule: f.rule, line: f.detail?.line, confirmed: f.confirmed, message: f.message })),
      };
    }
    return { ...t, ...byCheck };
  });
  const out = {
    benchmark: 'OWASP Benchmark v1.2 (BenchmarkJava)',
    benchmarkCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: BENCH, encoding: 'utf8' }).trim(),
    model: runs[CHECKS[0]].run.params?.model ?? null,
    seconds: Math.round((Date.now() - t0) / 1000),
    costUsd: Object.values(costs).reduce((a, c) => a + c, 0),
    costByCheck: costs,
    llmCalls: CHECKS.reduce((a, id) => a + (runs[id].run.params?.stats?.llmCalls ?? 0), 0),
    failed: CHECKS.reduce((a, id) => a + (runs[id].run.params?.stats?.failed ?? 0), 0),
    tests,
  };
  fs.writeFileSync(path.join(RESULTS, 'results.json'), `${JSON.stringify(out, null, 1)}\n`);
  report();
}

function score(tests, id) {
  const tp = tests.filter((t) => t.vulnerable && t[id].flagged).length;
  const fn = tests.filter((t) => t.vulnerable && !t[id].flagged).length;
  const fp = tests.filter((t) => !t.vulnerable && t[id].flagged).length;
  const tn = tests.filter((t) => !t.vulnerable && !t[id].flagged).length;
  return { tp, fp, fn, tn, precision: tp / (tp + fp || 1), recall: tp / (tp + fn || 1), fpr: fp / (fp + tn || 1) };
}

const pct = (x) => `${Math.round(x * 100)}%`;

function report() {
  const r = JSON.parse(fs.readFileSync(path.join(RESULTS, 'results.json'), 'utf8'));
  const lines = [];
  const n = r.tests.length;
  const vuln = r.tests.filter((t) => t.vulnerable).length;
  lines.push(`# Precision on the OWASP Benchmark`, '');
  lines.push(
    `${n} tests from ${r.benchmark}, ${vuln} truly vulnerable and ${n - vuln} not, up to 40 per category (XPath injection has only 15 vulnerable tests). ` +
      `Each file reviewed once by each check. The checks are the templates as shipped, limited to the test files: \`security\` has \`tools: none\` (the model sees only the file), \`claude-security-review\` has \`tools: read\`, and \`security-read\` is \`security\` with \`tools: read\`. With \`tools: read\` the model may open the benchmark's helper classes, which some tests depend on. Total cost $${r.costUsd.toFixed(2)}, ${r.llmCalls} LLM calls, ${Math.round(r.seconds / 60)} minutes.`,
    '',
  );
  lines.push('| Check | Flagged | Really vulnerable (precision) | Vulnerable tests caught (recall) | Safe tests flagged (false positive rate) | Cost | Cost per real finding |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const id of CHECKS) {
    const s = score(r.tests, id);
    const cost = r.costByCheck[id];
    lines.push(
      `| \`${id}\` | ${s.tp + s.fp} | ${s.tp} (**${pct(s.precision)}**) | ${s.tp} of ${s.tp + s.fn} (${pct(s.recall)}) | ${s.fp} of ${s.fp + s.tn} (${pct(s.fpr)}) | $${cost.toFixed(2)} | $${(cost / (s.tp || 1)).toFixed(2)} |`,
    );
  }
  lines.push('', '## By category', '');
  lines.push(`| Category | ${CHECKS.map((id) => `\`${id}\` precision · recall · FPR`).join(' | ')} |`);
  lines.push(`|---|${CHECKS.map(() => '---:').join('|')}|`);
  for (const [category, c] of Object.entries(CATEGORY)) {
    const ts = r.tests.filter((t) => t.category === category);
    const cells = CHECKS.map((id) => {
      const s = score(ts, id);
      const p = s.tp + s.fp ? pct(s.precision) : '–';
      return `${p} · ${s.tp}/${s.tp + s.fn} · ${s.fp}/${s.fp + s.tn}`;
    });
    lines.push(`| ${c.name} | ${cells.join(' | ')} |`);
  }
  const other = Object.fromEntries(CHECKS.map((id) => [id, r.tests.reduce((a, t) => a + t[id].other, 0)]));
  lines.push(
    '',
    `Findings about something other than the test's own category (not scored; OWASP's scoring ignores them too): ${CHECKS.map((id) => `\`${id}\` ${other[id]}`).join(', ')}.`,
    '',
    'Every test, its label and every finding are in [`results.json`](results.json).',
  );
  if (r.notes) lines.push('', '## Notes', '', r.notes);
  const md = `${lines.join('\n')}\n`;
  fs.writeFileSync(path.join(RESULTS, 'README.md'), md);
  console.log(md);
}

const [cmd = 'report', arg] = process.argv.slice(2);
if (cmd === 'select') select(Number(arg ?? 20));
else if (cmd === 'run') run();
else if (cmd === 'report') report();
else throw new Error(`unknown command ${cmd}`);
