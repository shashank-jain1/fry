import xterm from "@xterm/headless";
import type { Terminal } from "@earendil-works/pi-tui";

/**
 * A terminal for tests: records every byte the UI writes and feeds it to a headless
 * xterm, so tests can assert both on the raw stream (redraws, synchronized output) and
 * on what a user would actually see.
 */
export class CaptureTerminal implements Terminal {
  readonly writes: string[] = [];
  readonly screen: InstanceType<typeof xterm.Terminal>;
  private onInput?: (data: string) => void;
  title = "";

  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    this.screen = new xterm.Terminal({ cols: columns, rows, scrollback: 10_000, allowProposedApi: true });
  }

  get kittyProtocolActive(): boolean {
    return false;
  }

  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
  }

  stop(): void {}

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data);
    this.screen.write(data);
  }

  moveBy(lines: number): void {
    if (lines > 0) this.write(`\x1b[${lines}B`);
    else if (lines < 0) this.write(`\x1b[${-lines}A`);
  }

  hideCursor(): void {
    this.write("\x1b[?25l");
  }

  showCursor(): void {
    this.write("\x1b[?25h");
  }

  clearLine(): void {
    this.write("\x1b[K");
  }

  clearFromCursor(): void {
    this.write("\x1b[J");
  }

  clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }

  setTitle(title: string): void {
    this.title = title;
  }

  setProgress(): void {}

  setProgramStatus(): void {}

  /** Simulate the user pressing keys. */
  input(data: string): void {
    this.onInput?.(data);
  }

  /** Wait until xterm has processed everything written so far. */
  flush(): Promise<void> {
    return new Promise((resolve) => this.screen.write("", resolve));
  }

  /** Every line of the buffer, scrollback included, with trailing spaces trimmed. */
  lines(): string[] {
    const buffer = this.screen.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < buffer.length; i++) out.push(buffer.getLine(i)?.translateToString(true) ?? "");
    while (out.length && out.at(-1) === "") out.pop();
    return out;
  }

  /** The rows currently visible on screen. */
  visible(): string[] {
    const buffer = this.screen.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < this.rows; i++) out.push(buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? "");
    return out;
  }

  output(): string {
    return this.writes.join("");
  }
}
