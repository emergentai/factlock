/**
 * factlock: audit your whole repo on every commit for the price of a diff.
 *
 * Write checks as markdown rules, or as extractors (slow work, cached against the exact inputs
 * it read) plus pure `evaluate` functions. factlock re-runs only what changed, keeps finding history across runs,
 * and applies waivers and a baseline. See README.md.
 */
export * from './types.ts';
export { defineConfig, loadConfig, findConfig, resolveTargets } from './config.ts';
export type { Config, ResolvedConfig } from './config.ts';
export { fileDep, sliceDep, pinnedDep, sliceRef, parseSliceRef } from './facts.ts';
export {
  execute,
  defaultStatus,
  cacheVersion,
  inScope,
  validateChecks,
  TARGET_EXTRACTOR,
  DEFAULT_MODEL,
} from './runner.ts';
export type { RunOptions, RunSummary, WorkItem, ProgressState } from './runner.ts';
export { Store } from './store.ts';
export type { StoredFact, RunRow, GcResult } from './store.ts';
export {
  loadWaivers,
  partitionWaivers,
  findingWaiver,
  wholeTargetWaiver,
  loadBaseline,
  writeBaseline,
} from './waivers.ts';
export { reportData, renderReport, renderExplain, summarize } from './report.ts';
export {
  toSarif,
  changes,
  baseRunFor,
  renderSummary,
  renderAnnotations,
  findingLocation,
  SUMMARY_MARKER,
} from './output.ts';
export type { Changes, RunStats, SarifOptions } from './output.ts';
export {
  markdownCheck,
  markdownPrompt,
  loadMarkdownChecks,
  parseMarkdownCheck,
  parseFrontMatter,
  ejectMarkdownCheck,
  ANSWER_SCHEMA as MARKDOWN_ANSWER_SCHEMA,
  MARKDOWN_DIR,
} from './markdown.ts';
export type { MarkdownAnswer, MarkdownCheckDef, MarkdownFact } from './markdown.ts';
export { parseSarif, scannerCheck, triagePrompt, TRIAGE_SCHEMA } from './scanner.ts';
export type { Alert, ScanFact, ScannerCheckDef, Triage, Verdict } from './scanner.ts';
export { listFiles, globToRegExp, matchesGlobs, isTextFile } from './files.ts';
export type { ReportData, CheckSummary } from './report.ts';
export { askLLM, askClaude, runWorker, runClaude, safeName } from './llm/ask.ts';
export type { AskOptions, AskResult } from './llm/ask.ts';
export {
  LlmError,
  BUDGET_EXHAUSTED,
  BACKENDS,
  DEFAULT_BACKEND,
  costOf,
  priceOf,
} from './llm/worker.ts';
export type { BackendId, LlmResult, WorkerArgs, WorkerArgs as RunClaudeArgs, Price, Usage } from './llm/worker.ts';
export { runTool } from './llm/api.ts';
export {
  collectSeenFiles,
  newSeenFiles,
  untrustedCitations,
  citedFile,
} from './llm/evidence.ts';
export type { SeenFiles } from './llm/evidence.ts';
export {
  stableStringify,
  hashValue,
  hashFile,
  sha256,
  slicePath,
  findingDisplay,
  globMatch,
} from './util.ts';
