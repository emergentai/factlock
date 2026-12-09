/**
 * Starter checks for `factlock init`. Each is one markdown file in `factlock/`; edit the rule and
 * the globs to fit the project.
 */

const CODE = '**/*.{ts,tsx,js,jsx,mjs,cjs,py,go,rb,java,kt,rs,c,h,cc,cpp,cs,php,swift,scala}';
const NOT_CODE = [
  '**/{test,tests,__tests__,spec,fixtures,vendor,third_party,dist,build}/**',
  '**/*.{test,spec}.*',
  '**/*.min.js',
  '**/*.d.ts',
];

const list = (xs: string[]) => `[${xs.map((x) => JSON.stringify(x)).join(', ')}]`;

export const TEMPLATES: Record<string, { file: string; about: string; body: string }> = {
  security: {
    file: 'security.md',
    about: 'whole-repo security sweep, one cached review per source file',
    body: `---
description: Security vulnerabilities an attacker could exploit
files: ${list([CODE])}
exclude: ${list(NOT_CODE)}
severity: high
# none: the model sees only the file (cheapest, most predictable). read: it may open callers too.
tools: none
max-usd: 0.5
---
Review this file for security vulnerabilities that an attacker could actually exploit:
injection (SQL, command, template, path traversal), missing authentication or authorization on
an entry point, unsafe deserialization, server-side request forgery, cross-site scripting,
memory-safety bugs (overflows, use after free, out-of-bounds reads), secrets in code, weak or
misused cryptography, and race conditions with security impact.

Report only real, reachable problems with a concrete attack. Name the input that triggers it.
Give the CWE in the message when you know it. Do not report missing hardening, style, or
problems that need an attacker who already controls the machine.
`,
  },
  docs: {
    file: 'doc-drift.md',
    about: 'documentation drift: docs that no longer match the code',
    body: `---
description: Docs match the code they describe
files: ${list(['**/*.md'])}
exclude: ${list(['CHANGELOG.md', '**/node_modules/**', 'factlock/**', '.github/**'])}
severity: medium
# read: the model opens the code each page describes. Those files become dependencies of the
# answer, so a page is re-checked when it changes or when the code it describes changes.
tools: read
max-usd: 0.5
---
This page documents the project. Check that every concrete claim it makes about the code is
still true: commands and their flags, file and directory paths, function, class and type names,
configuration keys and their defaults, environment variables, API endpoints, and code examples.

Open the files you need to verify each claim. Report a claim only when the code contradicts it
or the thing it names no longer exists, and cite both the line in this page and the code that
contradicts it. Do not report vague prose, typos, or things the page simply does not mention.
`,
  },
  api: {
    file: 'api-audit.md',
    about: 'API surface audit: auth, validation, rate limits, pagination on every endpoint',
    body: `---
description: Every API endpoint enforces auth, validation and limits
files: ${list([
      '**/{routes,controllers,handlers,resolvers,api,endpoints}/**/*.{ts,js,mjs,py,go,rb,java,kt,php}',
      '**/*.{routes,controller,resolver,handler}.{ts,js}',
    ])}
exclude: ${list(NOT_CODE)}
severity: high
tools: read
max-usd: 0.75
---
For every API operation defined in this file (HTTP route, GraphQL resolver, RPC method), check:

1. Authentication: it requires a signed-in caller, unless it is deliberately public (login,
   health checks, public reads), and the code makes that explicit.
2. Authorization: it checks the caller may act on the specific resource (ownership, tenant,
   role), not only that they are signed in.
3. Input validation: request bodies, params and query strings are validated before use.
4. Limits: list operations are paginated with a maximum page size; expensive or abusable
   operations (login, sign-up, sending email, uploads) are rate limited.

Open middleware, guards and helpers to see what they enforce before reporting. Use the
operation (e.g. "POST /users") as the symbol of each finding.
`,
  },
  secrets: {
    file: 'no-secrets.md',
    about: 'committed secrets (a regex check: no LLM, no cost)',
    body: `---
description: No secret values committed
files: ${list(['**/*'])}
exclude: ${list(['**/*.{png,jpg,jpeg,gif,webp,ico,pdf,woff,woff2,ttf,zip,gz}', 'package-lock.json', 'factlock/**'])}
severity: high
pattern: "(sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----)"
message: Possible secret
redact: true
---
Remove the secret from the file, rotate it, and load it from the environment or a secret store.
`,
  },
  todo: {
    file: 'todo-issue.md',
    about: 'TODO comments reference an issue (a regex check: no LLM, no cost)',
    body: `---
description: TODO comments reference an issue
files: ${list([CODE])}
exclude: ${list(NOT_CODE)}
severity: low
pattern: "\\\\b(TODO|FIXME)\\\\b(?!\\\\(#\\\\d+\\\\))"
message: TODO without an issue reference
---
Write it as TODO(#123), or remove it.
`,
  },
};

export const DEFAULT_TEMPLATES = ['security', 'docs', 'secrets'];

export const README = `# factlock checks

Each \`.md\` file here is one check. The front matter says which files it covers; the body is
the rule. factlock asks the model once per file and reuses the answer until the file, or any
other file the model read to judge it, changes.

| Key | Meaning |
|---|---|
| \`files\` | Globs of the files to check (required) |
| \`exclude\` | Globs to skip |
| \`description\` | One line, shown in reports |
| \`severity\` | Default severity: \`high\`, \`medium\` or \`low\` |
| \`tools\` | \`read\`: the model may open other files (they become dependencies). \`none\`: it sees only the file |
| \`max-usd\` | Spend cap per file |
| \`pattern\` | A regex instead of a rule: a free code check, no LLM |
| \`redact\` | With \`pattern\`: hide the match in messages (for secrets) |

Run \`npx factlock run\`. Run \`npx factlock eject <id>\` to turn a check into TypeScript you can
edit as code. See https://github.com/emergentai/factlock.
`;

export const WORKFLOW = `name: factlock

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read
  pull-requests: write
  security-events: write # SARIF upload to code scanning
  actions: read # a merge reuses its pull request's answers

concurrency:
  group: factlock-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: emergentai/factlock@v0
        with:
          # One of these, as a repository secret:
          anthropic-api-key: \${{ secrets.ANTHROPIC_API_KEY }}
          claude-code-oauth-token: \${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          budget-usd: 2
`;
