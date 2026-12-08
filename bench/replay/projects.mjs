// The projects the replay benchmark can run on. Each entry says where the code lives, which
// commit the replay ends at (so results are reproducible), and which files are reviewed.
//
// `paths` selects the commits to replay (git pathspecs), `reviewed` picks the reviewed files
// out of `git ls-files` at each commit, and `language` goes into the review prompt.
// `firstParent` follows only the main line, so a replay doesn't jump into merged maintenance
// branches (Express merges its 4.x branch, which has different files). jq's history is linear.

/** Generated (bison/flex) and vendored files of jq are not reviewed. */
const JQ_SKIP = new Set(['src/parser.c', 'src/lexer.c', 'src/jv_dtoa.c']);

export const PROJECTS = {
  jq: {
    url: 'https://github.com/jqlang/jq.git',
    rev: '3d3ee5a68494dfa13844510c0e1d7992a2058a34',
    language: 'C',
    paths: ['src/*.c'],
    reviewed: (f) => /^src\/[^/]+\.c$/.test(f) && !JQ_SKIP.has(f),
  },
  express: {
    firstParent: true,
    url: 'https://github.com/expressjs/express.git',
    rev: '43fca52d28a422c8be48fd489cbd4f2d6152bab6',
    language: 'JavaScript',
    paths: ['lib', 'index.js'],
    reviewed: (f) => /^lib\/.+\.js$/.test(f) || f === 'index.js',
  },
  fastify: {
    firstParent: true,
    url: 'https://github.com/fastify/fastify.git',
    rev: '45a7975dd39237ec7c129564d6dc5248d3422f08',
    language: 'JavaScript',
    paths: ['lib', 'fastify.js'],
    reviewed: (f) => /^lib\/.+\.js$/.test(f) || f === 'fastify.js',
  },
};

/** The project named by `name` (default: FACTLOCK_BENCH, then jq), or an error listing them. */
export function project(name = process.env.FACTLOCK_BENCH ?? 'jq') {
  const p = PROJECTS[name];
  if (!p) throw new Error(`unknown project '${name}' (known: ${Object.keys(PROJECTS).join(', ')})`);
  return { name, ...p };
}
