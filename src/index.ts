/**
 * factlock: incremental, evidence-checked code audits.
 *
 * Write checks as extractors (slow work, cached against the exact inputs it read) plus pure
 * `evaluate` functions. factlock re-runs only what changed, keeps finding history across runs,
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
export type { ReportData, CheckSummary } from './report.ts';
export {
  askClaude,
  runClaude,
  LlmError,
  BUDGET_EXHAUSTED,
  safeName,
} from './llm/claude-code.ts';
export type { AskOptions, AskResult, LlmResult, RunClaudeArgs } from './llm/claude-code.ts';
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
