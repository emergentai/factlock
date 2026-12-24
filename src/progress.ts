import type { ProgressState } from './runner.ts';
import { Ui } from './ui.ts';

const WIDTH = 24;

/** One progress line. Plain ASCII unless `ui` is fancy. */
export function formatProgress(s: ProgressState, ui: Ui = new Ui({ write: () => true }, false)): string {
  const pct = s.total ? Math.floor((s.done / s.total) * 100) : 100;
  const stage = `Stage ${s.stageIndex}/${s.stageCount}`;
  const count = `${s.done}/${s.total} ${pct}%`;
  const cost = s.costUsd > 0 ? `  $${s.costUsd.toFixed(2)}` : '';
  const bar = ui.fancy ? ui.bar(s.done, s.total, WIDTH) : `[${ui.bar(s.done, s.total, WIDTH)}]`;
  return `${ui.s(stage, 'bold')}  ${ui.s(s.extractors.join(', '), 'gray')}  ${bar} ${count}${ui.s(cost, 'yellow')}`;
}

/**
 * A progress bar for the extract stage, the only slow part of a run. On a terminal it is a
 * spinner line with a bar that redraws in place; elsewhere (CI logs, pipes, NO_COLOR) it prints a
 * plain line at each 25%.
 */
export class ProgressBar {
  private lastQuarter = -1;
  private lastStage = 0;
  private readonly ui: Ui;

  constructor(ui: Ui = new Ui(process.stderr)) {
    this.ui = ui;
  }

  update(s: ProgressState): void {
    if (this.ui.fancy) {
      if (s.done >= s.total) this.ui.stop();
      else this.ui.live(formatProgress(s, this.ui));
      return;
    }
    const quarter = s.total ? Math.floor((s.done / s.total) * 4) : 4;
    if (s.stageIndex !== this.lastStage) this.lastQuarter = -1;
    this.lastStage = s.stageIndex;
    if (quarter !== this.lastQuarter) {
      this.lastQuarter = quarter;
      this.ui.out.write(`${formatProgress(s)}\n`);
    }
  }

  /** Wipes a half-drawn line so a log message prints cleanly; the spinner redraws on its next tick. */
  clear(): void {
    this.ui.clear();
  }
}
