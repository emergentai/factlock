// Example: every TODO comment must reference an issue, like `TODO(#123)`.
// A code-only check: free, offline, and a good template for your own.
//
//   cd examples/todo-issues && npx factlock run
import fs from 'node:fs';
import path from 'node:path';
import { type Check, defineConfig, type Extractor, fileDep, hashValue } from 'factlock';

interface Todos {
  todos: { line: number; text: string }[];
}

/** Stage 1: the TODO lines of one file. Cached against the file's content hash. */
const scanTodos: Extractor<Todos> = {
  id: 'todos',
  version: '1', // bump when you change what run() computes
  producer: 'code',
  cached: true,
  stage: 1,
  subjects: (target) => [target.id],
  async run(file, _facts, ctx) {
    const text = fs.readFileSync(path.join(ctx.root, file), 'utf8');
    const todos = text
      .split('\n')
      .map((t, i) => ({ line: i + 1, text: t.trim() }))
      .filter((l) => /\bTODO\b/.test(l.text));
    return { payload: { todos }, deps: [fileDep(ctx.root, file)] };
  },
};

const todoNeedsIssue: Check = {
  id: 'todo-issue',
  description: 'TODO comments reference an issue',
  extractors: [scanTodos],
  // Pure: no I/O. Everything it needs is in the Facts.
  evaluate(targets, facts) {
    const findings = targets.flatMap((t) => {
      const fact = facts.get<Todos>('todos', t.id);
      return (fact?.payload.todos ?? [])
        .filter((todo) => !/TODO\(#\d+\)/.test(todo.text))
        .map((todo) => ({
          check: 'todo-issue',
          target: t.id,
          locus: '',
          rule: 'todo-without-issue',
          // Identities never contain line numbers, so they survive edits above them.
          discriminator: hashValue(todo.text).slice(0, 8),
          confirmed: true,
          fresh: fact?.fresh ?? true,
          severity: 'low' as const,
          message: `TODO without an issue reference: ${todo.text.slice(0, 80)}`,
          evidence: [`${t.id}:${todo.line}`],
          fixHint: 'Write it as TODO(#<issue>) or remove it.',
        }));
    });
    return { findings };
  },
};

export default defineConfig({
  targets: ({ root }) =>
    fs
      .readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.(ts|js)$/.test(f))
      .sort()
      .map((f) => ({ id: `src/${f.split(path.sep).join('/')}`, kind: 'file' })),
  checks: [todoNeedsIssue],
});
