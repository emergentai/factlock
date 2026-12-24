/**
 * Terminal styling with no dependencies. One `Ui` per output stream: when the stream is a
 * terminal (and not CI, NO_COLOR or TERM=dumb) it gets colour, glyphs and a live spinner;
 * otherwise every helper returns plain text, so pipes, logs and CI stay exactly as they were.
 */

export interface Stream {
  write(s: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

export interface Env {
  [k: string]: string | undefined;
}

/** Whether `stream` should get colour, glyphs and animation. FORCE_COLOR turns it on, NO_COLOR off. */
export function isFancy(stream: Stream, env: Env = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR && env.FORCE_COLOR !== '0') return true;
  if (env.FORCE_COLOR === '0') return false;
  if (!stream.isTTY) return false;
  if (env.TERM === 'dumb') return false;
  if (env.CI && env.CI !== 'false' && env.CI !== '0') return false;
  return true;
}

const ESC = '\x1b[';
const CODES = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  gray: [90, 39],
} as const;
export type Style = keyof typeof CODES;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, '');
/** Printed width, ignoring colour codes. Good enough for the glyphs we use (all single-width). */
export const width = (s: string): number => [...stripAnsi(s)].length;

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export class Ui {
  readonly fancy: boolean;
  readonly out: Stream;
  private spin: NodeJS.Timeout | null = null;
  private spinText = '';
  private frame = 0;
  private drawn = false;

  constructor(out: Stream, fancy = isFancy(out)) {
    this.out = out;
    this.fancy = fancy;
  }

  get columns(): number {
    return Math.max(40, Math.min(this.out.columns || 80, 100));
  }

  /** Wraps text in styles; plain when not fancy. */
  s(text: string, ...styles: Style[]): string {
    if (!this.fancy || !styles.length) return text;
    return styles.reduce((t, st) => `${ESC}${CODES[st][0]}m${t}${ESC}${CODES[st][1]}m`, text);
  }

  /** Glyphs, with ASCII stand-ins when plain. */
  get g() {
    return this.fancy
      ? { ok: '✓', bad: '✗', todo: '○', dot: '●', arrow: '→', bar: '█', rest: '░', sep: '·', warn: '!' }
      : { ok: 'ok', bad: 'x', todo: 'o', dot: '*', arrow: '->', bar: '#', rest: '-', sep: '-', warn: '!' };
  }

  ok(t: string): string {
    return `${this.s(this.g.ok, 'green')} ${t}`;
  }
  bad(t: string): string {
    return `${this.s(this.g.bad, 'red')} ${t}`;
  }
  todo(t: string): string {
    return `${this.s(this.g.todo, 'gray')} ${t}`;
  }
  warn(t: string): string {
    return `${this.s(this.g.warn, 'yellow', 'bold')} ${t}`;
  }

  /** `filled` of `total` as a bar of `w` cells. */
  bar(done: number, total: number, w = 24): string {
    const filled = Math.round((done / Math.max(total, 1)) * w);
    return this.s(this.g.bar.repeat(filled), 'cyan') + this.s(this.g.rest.repeat(w - filled), 'gray');
  }

  /** The short branded header. */
  header(version: string, what: string): string {
    const mark = this.s('◆', 'cyan', 'bold');
    return `${mark} ${this.s('factlock', 'bold')} ${this.s(`v${version}`, 'gray')}  ${this.s(what, 'gray')}`;
  }

  /** A rounded box around lines; plain `+--+` ASCII when not fancy. */
  box(title: string, lines: string[]): string {
    const inner = Math.min(
      this.columns - 4,
      Math.max(width(title) + 2, ...lines.map(width), 30),
    );
    const c = this.fancy ? { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' } : { tl: '+', tr: '+', bl: '+', br: '+', h: '-', v: '|' };
    const pad = (t: string) => t + ' '.repeat(Math.max(0, inner - width(t)));
    const top = `${this.s(`${c.tl}${c.h} `, 'gray')}${this.s(title, 'bold')}${this.s(` ${c.h.repeat(Math.max(0, inner - width(title) - 1))}${c.tr}`, 'gray')}`;
    const body = lines.map((l) => `${this.s(c.v, 'gray')} ${pad(l)} ${this.s(c.v, 'gray')}`);
    return [top, ...body, this.s(`${c.bl}${c.h.repeat(inner + 2)}${c.br}`, 'gray')].join('\n');
  }

  /** Truncates to `max` printed cells with an ellipsis. */
  clip(text: string, max: number): string {
    const t = text.replace(/\s+/g, ' ').trim();
    return [...t].length <= max ? t : `${[...t].slice(0, Math.max(1, max - 1)).join('')}…`;
  }

  // ------------------------------------------------------------ live line

  /** Shows a spinner line (fancy only). Calling again replaces its text. */
  live(text: string): void {
    if (!this.fancy) return;
    this.spinText = text;
    if (this.spin) return;
    this.out.write(`${ESC}?25l`);
    process.once('exit', () => this.out.write(`${ESC}?25h`));
    this.draw();
    this.spin = setInterval(() => {
      this.frame = (this.frame + 1) % FRAMES.length;
      this.draw();
    }, 80);
    this.spin.unref();
  }

  private draw(): void {
    const line = `${this.s(FRAMES[this.frame]!, 'cyan')} ${this.spinText}`;
    this.out.write(`\r${ESC}2K${line}`);
    this.drawn = true;
  }

  /** Wipes the live line so a message can print above it; the spinner redraws on its next tick. */
  clear(): void {
    if (this.fancy && this.drawn) {
      this.out.write(`\r${ESC}2K`);
      this.drawn = false;
    }
  }

  /** Stops the spinner, leaving `final` (or nothing) in its place. */
  stop(final?: string): void {
    if (this.spin) clearInterval(this.spin);
    this.spin = null;
    if (this.fancy) {
      this.out.write(`\r${ESC}2K${ESC}?25h`);
      this.drawn = false;
    }
    if (final !== undefined) this.out.write(`${final}\n`);
  }

  /** Prints a line above the live line. */
  line(text: string): void {
    this.clear();
    this.out.write(`${text}\n`);
    if (this.spin) this.draw();
  }
}

export const humanTime = (ms: number): string =>
  ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
