import { styleText } from 'node:util';
import type { ProgressState } from './runner.ts';

const WIDTH = 24;

/** One progress line. Plain ASCII unless `color`. */
export function formatProgress(s: ProgressState, color = false): string {
  const pct = s.total ? Math.floor((s.done / s.total) * 100) : 100;
  const filled = Math.round((s.done / Math.max(s.total, 1)) * WIDTH);
  const stage = `Stage ${s.stageIndex}/${s.stageCount}`;
  const count = `${s.done}/${s.total} ${pct}%`;
  const cost = s.costUsd > 0 ? `  $${s.costUsd.toFixed(2)}` : '';
  if (!color)
    return `${stage}  ${s.extractors.join(', ')}  [${'#'.repeat(filled)}${'-'.repeat(WIDTH - filled)}] ${count}${cost}`;
  const bar = `${styleText('cyan', '█'.repeat(filled))}${styleText('dim', '░'.repeat(WIDTH - filled))}`;
  return `${styleText('bold', stage)}  ${styleText('dim', s.extractors.join(', '))}  ${bar} ${count}${styleText('yellow', cost)}`;
}

/**
 * A progress bar for the extract stage, the only slow part of a run. On a terminal it redraws one
 * line; elsewhere (CI logs, pipes) it prints a line at each 25%.
 */
export class ProgressBar {
  private active = false;
  private lastQuarter = -1;
  private lastStage = 0;
  private readonly out: Pick<NodeJS.WriteStream, 'write' | 'isTTY'>;

  constructor(out: Pick<NodeJS.WriteStream, 'write' | 'isTTY'> = process.stderr) {
    this.out = out;
  }

  update(s: ProgressState): void {
    if (this.out.isTTY) {
      this.out.write(`\r\x1b[2K${formatProgress(s, true)}`);
      this.active = true;
      if (s.done >= s.total) {
        this.out.write('\n');
        this.active = false;
      }
      return;
    }
    const quarter = s.total ? Math.floor((s.done / s.total) * 4) : 4;
    if (s.stageIndex !== this.lastStage) this.lastQuarter = -1;
    this.lastStage = s.stageIndex;
    if (quarter !== this.lastQuarter) {
      this.lastQuarter = quarter;
      this.out.write(`${formatProgress(s)}\n`);
    }
  }

  /** Wipes a half-drawn line so a log message prints cleanly; the next update redraws it. */
  clear(): void {
    if (this.out.isTTY && this.active) this.out.write('\r\x1b[2K');
  }
}
