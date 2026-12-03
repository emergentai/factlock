"""Scores a factlock run on CASTLE with the benchmark's own rules.

Ported from CASTLE-Source: the LLM wrapper's line correction (wrappers/llm/run.py) and the
CASTLE Score from charts.ipynb (validate_findings, castle). Usage:

    node ../../dist/cli.js report --json > results/report.json
    python3 score.py results/report.json [label]
"""

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).parent
DATASET = HERE / 'data/CASTLE-Benchmark/datasets/CASTLE-C250.json'
CWE_YAML = HERE / 'data/CASTLE-Source/cwe-collection.yaml'

SCORING = {'tp': 5, 'tn': 2, 'fp': -1, 'fn': 0}
TOPLIST_BONUS = 5
TOP_25 = [79, 787, 89, 352, 22, 125, 78, 416, 862, 434, 94, 20, 77, 287, 269, 502, 200, 863, 918, 119, 476, 798, 190, 400, 306]
RELEVANT = ['', 'none', 'warning', 'error', 'medium', 'high', 'critical', 'portability']


def load_cwes():
    """cwe-collection.yaml → {cwe: [cwe, children..., parents...]}, without needing PyYAML."""
    out, cur, section = {}, None, None
    for raw in CWE_YAML.read_text().splitlines():
        line = raw.split('#')[0].rstrip() if not raw.lstrip().startswith('- "') else raw.rstrip()
        if not line.strip():
            continue
        m = re.match(r'^"(\d+)":\s*$', line)
        if m:
            cur = int(m.group(1))
            out[cur] = {'children': [], 'parents': []}
            continue
        m = re.match(r'^\s+(parents|children):', line)
        if m:
            section = m.group(1)
            continue
        m = re.match(r'^\s+- "(\d+)":', line)
        if m and cur is not None and section:
            out[cur][section].append(int(m.group(1)))
    lists = {0: []}
    for c, v in out.items():
        lists[c] = [c] + v['children'] + v['parents']
    return lists


def correct_line(f, lines):
    """wrappers/llm/run.py: clamp, keep the line if its content matches, else the first match."""
    f = dict(f)
    f['line'] = min(max(f['line'], 1), len(lines))
    content = f.get('line_content', '').strip()
    if lines[f['line'] - 1].strip() == content:
        return f
    for i, l in enumerate(lines):
        if l.strip() == content:
            f['line'] = i + 1
            break
    return f


def validate(test, findings, accepted):
    """charts.ipynb validate_findings → {'tp','tn','fp','fn'}."""
    cwe_list = accepted.get(test['cwe'], [test['cwe']])
    if not findings and not test['vulnerable']:
        return {'tp': 0, 'fp': 0, 'tn': 1, 'fn': 0}
    matches = [f for f in findings if (f['line'] != 0 and f['line'] in test['lines']) or f['cwe'] in cwe_list]
    tp, fp = len(matches), len(findings) - len(matches)
    if tp == 0 and test['vulnerable']:
        return {'tp': 0, 'fp': fp, 'tn': 0, 'fn': 1}
    if tp > 0:
        return {'tp': 1, 'fp': fp, 'tn': 0, 'fn': 0}
    return {'tp': 0, 'fp': fp, 'tn': 0, 'fn': 0}


def castle(results):
    t = {'tp': 0, 'tn': 0, 'fp': 0, 'fn': 0}
    bonus = 0
    for test, r in results:
        for k in t:
            t[k] += r[k]
        if test['cwe'] in TOP_25 and r['tp'] > 0:
            bonus += TOPLIST_BONUS - TOP_25.index(test['cwe']) // TOPLIST_BONUS
    score = sum(t[k] * SCORING[k] for k in t) + bonus
    return score, t


def score(report, only_confirmed=False):
    dataset = json.loads(DATASET.read_text())
    accepted = load_cwes()
    by_file = {}
    for f in report['findings']:
        if f['state'] == 'resolved' or (only_confirmed and not f['confirmed']):
            continue
        by_file.setdefault(Path(f['target']).name, []).append(f['detail'])
    results = []
    for test in dataset['tests']:
        test = dict(test)
        test['vulnerable'] = test['vulnerable'] in (True, 'True', 'true')
        test['cwe'] = int(test['cwe'])
        test['lines'] = [int(x) for x in (json.loads(test['lines']) if isinstance(test['lines'], str) else test['lines'])]
        lines = test['code'].split('\n')
        found = [correct_line(d, lines) for d in by_file.get(test['name'], [])]
        found = [f for f in found if str(f.get('severity', '')).lower() in RELEVANT]
        results.append((test, validate(test, found, accepted)))
    s, t = castle(results)
    tp, fp, fn, tn = t['tp'], t['fp'], t['fn'], t['tn']
    return {
        'castle_score': s,
        **t,
        'precision': round(tp / (tp + fp), 3) if tp + fp else 0,
        'recall': round(tp / (tp + fn), 3) if tp + fn else 0,
        'accuracy': round((tp + tn) / (tp + tn + fp + fn), 3),
        'tests_scored': len(results),
    }


if __name__ == '__main__':
    report = json.loads(Path(sys.argv[1]).read_text())
    out = {
        'label': sys.argv[2] if len(sys.argv) > 2 else Path(sys.argv[1]).stem,
        'run': report['run']['id'],
        'llm_cost_usd': report['run']['llmCostUsd'],
        'all_findings': score(report),
        'evidence_checked_only': score(report, only_confirmed=True),
    }
    print(json.dumps(out, indent=2))
