import { openUrl } from "@tauri-apps/plugin-opener";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  busyTerminals,
  logError,
  resizeTerminal,
  startTerminal,
  stopTerminal,
  terminalTakenIn,
  writeTerminal,
} from "../api";
import type { TerminalExit } from "../types";
import { IS_MAC, IS_WINDOWS } from "./platform";
import { keyOwner } from "./terminalKeys";

/**
 * "stopped" is the user's doing, "exited" the program's with nothing wrong,
 * and "crashed" everything else.
 */
export type TerminalStatus = "idle" | "running" | "stopping" | "stopped" | "exited" | "crashed";

export function isRunning(status: TerminalStatus): boolean {
  return status === "running" || status === "stopping";
}

export interface SessionOptions {
  name: string;
  cwd: string;
  /** The command it runs, or null for a shell to type in. */
  command: string | null;
}

/** Lines kept above the screen, for each terminal. */
const SCROLLBACK = 5000;
/** Output is reported as taken in this often, or after this much of it. */
const REPORT_EVERY = 100;
const REPORT_AFTER = 64 * 1024;
/** An exit this soon after Ctrl+C is the user stopping it, whatever code it gives. */
const INTERRUPT_WINDOW = 10_000;

/** How long to wait for the last output of a program that was stopped. */
const LAST_WORDS = 2000;

/** Puts back what a program may have left changed: the mouse, colors, and so on. Hides the cursor, as nothing takes input now. */
const RESTORE = "\x1b[?25l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1l\x1b[0m";

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** The terminal's colors in the theme on screen, from App.css. */
export function terminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue(name).trim() || undefined;
  const theme: ITheme = {
    background: color("--bg"),
    foreground: color("--text"),
    cursor: color("--brand"),
    cursorAccent: color("--bg"),
    selectionBackground: color("--picked"),
    scrollbarSliderBackground: color("--term-scrollbar"),
    scrollbarSliderHoverBackground: color("--term-scrollbar-hover"),
    scrollbarSliderActiveBackground: color("--term-scrollbar-hover"),
  };
  for (const name of ANSI) {
    theme[name] = color(`--term-${name}`);
    const bright = `bright${name[0].toUpperCase()}${name.slice(1)}` as `bright${Capitalize<typeof name>}`;
    theme[bright] = color(`--term-bright-${name}`);
  }
  return theme;
}

const FONT_SIZE = 12;

/** Resolves once the font is there to be measured; measured too early, every column would be off. */
function fontReady(family: string): Promise<unknown> {
  if (!document.fonts?.load) return Promise.resolve();
  return document.fonts.load(`${FONT_SIZE}px ${family}`).catch(() => {});
}

/** Opens a link printed in a terminal. Only web addresses: a program could print anything. */
function openLink(uri: string) {
  if (/^https?:\/\//i.test(uri)) void openUrl(uri).catch((e) => logError(`Couldn't open ${uri}: ${e}`));
}

/** One start of a program, until it has ended. */
interface Run {
  /** The id the backend knows it by. */
  id: number;
  /** Never rejects. */
  started: Promise<void>;
  /** Never rejects. Resolves once its last output has come and it has said how it ended. */
  over: Promise<void>;
  /** What's typed and not sent yet. Its own, so it can't end up in a later run. */
  typed: string;
  typing: boolean;
}

/** The size of the last terminal shown, for those started out of sight. */
let lastSize = { cols: 120, rows: 24 };

let nextKey = 1;
const sessions = new Set<TerminalSession>();

/** The names of what would be interrupted by closing the tab of the repository at `cwd`. */
export async function busyIn(cwd: string): Promise<string[]> {
  const mine = [...sessions].filter((s) => s.cwd === cwd && isRunning(s.status));
  if (mine.length === 0) return [];
  const busy = await busyTerminals();
  return busy.filter((b) => mine.some((s) => s.backendId === b.id)).map((b) => b.name);
}

/** Whether the repository at `cwd` has any terminals running, if only a shell that waits for input. */
export function hasTerminals(cwd: string): boolean {
  return [...sessions].some((s) => s.cwd === cwd && isRunning(s.status));
}

/**
 * One terminal: its screen, and the program running in it, if any. It lives
 * outside React, so it keeps taking output in while nothing shows it. A saved
 * command keeps its session from one run to the next.
 */
export class TerminalSession {
  readonly key = `terminal-${nextKey++}`;
  readonly cwd: string;
  private name: string;
  private command: string | null;
  status: TerminalStatus = "idle";
  exit: TerminalExit | null = null;

  private readonly term: Terminal;
  private readonly fit = new FitAddon();
  /** Holds the screen; moved into whatever shows it. */
  private readonly element = document.createElement("div");
  private readonly sizes: ResizeObserver | null;
  private opened: Promise<void> | null = null;
  private shown = false;
  private disposed = false;

  private startOnceShown = false;

  private run: Run | null = null;
  private startedAt = 0;
  private interruptedAt = -Infinity;
  private takenIn = 0;
  private reportTimer: number | undefined;
  private resizeTimer: number | undefined;

  constructor(
    { name, cwd, command }: SessionOptions,
    private readonly onChange: () => void,
  ) {
    this.name = name;
    this.cwd = cwd;
    this.command = command;
    const family = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace";
    this.term = new Terminal({
      ...lastSize,
      fontFamily: family,
      fontSize: FONT_SIZE,
      lineHeight: 1.2,
      scrollback: SCROLLBACK,
      theme: terminalTheme(),
      // Programs pick colors for a dark background; on Daylight some would be unreadable.
      minimumContrastRatio: 4.5,
      linkHandler: { activate: (_, uri) => openLink(uri) },
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(new WebLinksAddon((_, uri) => openLink(uri)));
    this.term.attachCustomKeyEventHandler((e) => this.onKey(e));
    this.term.onData((data) => this.type(data));
    this.term.onResize(() => this.sendSize());

    this.element.className = "terminal-screen";
    // After the terminal has had the key, so the app's own shortcuts and the
    // diff's Escape don't act on it too.
    this.element.addEventListener("keydown", (e) => {
      if (this.owner(e) !== "app") e.stopPropagation();
    });
    this.sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.fitToElement());
    sessions.add(this);
  }

  /** Runs another command from its next start on. */
  change({ name, command }: { name: string; command: string }) {
    this.name = name;
    this.command = command;
  }

  /** The id the backend knows the running program by. */
  get backendId(): number | null {
    return this.run?.id ?? null;
  }

  /** How long ago the program started, in ms. */
  get age(): number {
    return performance.now() - this.startedAt;
  }

  // ---------- The screen ----------

  /** Shows the screen in `container`. Resolves once it has its size. */
  attach(container: HTMLElement): Promise<void> {
    container.append(this.element);
    this.shown = true;
    this.opened ??= fontReady(this.term.options.fontFamily ?? "").then(() => {
      if (this.disposed) return;
      this.term.open(this.element);
      this.sizes?.observe(this.element);
    });
    return this.opened.then(() => {
      if (!this.shown) return;
      this.fitToElement();
      if (this.startOnceShown) this.start();
    });
  }

  /** Starts it as soon as its size is known. A shell started at another size draws its prompt twice. */
  startWhenShown() {
    this.startOnceShown = true;
  }

  /** Takes the screen out of view. It stays up to date. */
  detach() {
    this.shown = false;
    this.element.remove();
  }

  focus() {
    // Nothing to focus before it's open.
    void this.opened?.then(() => {
      if (this.shown && !this.disposed) this.term.focus();
    });
  }

  blur() {
    if (this.hasFocus()) this.term.blur();
  }

  hasFocus(): boolean {
    return this.element.contains(document.activeElement);
  }

  setTheme(theme: ITheme) {
    this.term.options.theme = theme;
  }

  clear() {
    this.term.clear();
  }

  private fitToElement() {
    if (this.disposed || !this.shown || this.element.clientWidth === 0 || this.element.clientHeight === 0) return;
    this.fit.fit();
    lastSize = { cols: this.term.cols, rows: this.term.rows };
  }

  private sendSize() {
    // Once it settles: dragging the panel's edge passes through many sizes.
    window.clearTimeout(this.resizeTimer);
    this.resizeTimer = window.setTimeout(() => {
      const run = this.run;
      if (!run) return;
      run.started
        .then(() => resizeTerminal(run.id, this.term.cols, this.term.rows))
        .catch((e) => logError(`Couldn't resize a terminal: ${e}`));
    }, 50);
  }

  // ---------- Keys ----------

  private owner(e: KeyboardEvent) {
    return keyOwner(e, { mac: IS_MAC, windows: IS_WINDOWS }, this.term.hasSelection());
  }

  /** Whether the terminal should act on a key. */
  private onKey(e: KeyboardEvent): boolean {
    const owner = this.owner(e);
    if (owner === "copy" && e.type === "keydown") {
      e.preventDefault();
      const text = this.term.getSelection();
      if (text) {
        void navigator.clipboard.writeText(text).catch((err) => logError(`Couldn't copy from a terminal: ${err}`));
        this.term.clearSelection();
      }
    }
    // Pasting is left to the page, which then hands the terminal the text.
    return owner === "terminal";
  }

  /** Sends what's typed, in order: one message at a time, with what came meanwhile in the next. */
  private type(data: string) {
    const run = this.run;
    if (!run) return;
    if (data.includes("\x03")) this.interruptedAt = performance.now();
    run.typed += data;
    if (!run.typing) void this.sendTyped(run);
  }

  private async sendTyped(run: Run) {
    run.typing = true;
    try {
      // The backend drops what's typed into a terminal it doesn't have yet.
      await run.started;
      while (run.typed && this.run === run) {
        const data = run.typed;
        run.typed = "";
        await writeTerminal(run.id, data);
      }
    } catch (e) {
      logError(`Couldn't write to a terminal: ${e}`);
      run.typed = "";
    } finally {
      run.typing = false;
    }
  }

  // ---------- The program ----------

  /** Starts the shell or command, unless it's running. */
  start() {
    if (this.disposed || isRunning(this.status)) return;
    this.startOnceShown = false;
    // In a callback, as it has to come after what `say` wrote about the last run.
    if (this.exit) this.term.write("", () => this.term.write("\x1b[?25h"));
    this.exit = null;
    this.interruptedAt = -Infinity;
    // A report still due would be about the last run, and swallow this one's.
    window.clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.takenIn = 0;
    let finished = () => {};
    const over = new Promise<void>((resolve) => (finished = resolve));
    // Output of an earlier run may still be on its way; it's not this one's.
    const mine = () => this.run !== null && this.run.id === id;
    const { id, started } = startTerminal(
      { name: this.name, cwd: this.cwd, command: this.command, cols: this.term.cols, rows: this.term.rows },
      (data) => {
        if (mine()) this.term.write(data, () => mine() && this.tookIn(id, data.length));
      },
      (exit) => {
        if (!mine()) return;
        const stopping = this.status === "stopping";
        this.ended(exit);
        finished();
        // `stop` sees to the rest itself. Otherwise the backend still has to
        // let go of it, and says so if something it started is left.
        if (!stopping) void stopTerminal(id, false).catch((e) => this.couldntStop(e));
      },
    );
    const ready = started.catch((e) => {
      if (!mine()) return;
      this.run = null;
      this.term.write(`\x1b[31m${String(e).replace(/\r?\n/g, "\r\n")}\x1b[0m\r\n`);
      this.setStatus("crashed");
      finished();
    });
    this.run = { id, started: ready, over, typed: "", typing: false };
    this.startedAt = performance.now();
    this.setStatus("running");
  }

  /**
   * Ends the program and everything it started. Resolves once it's gone, or to false if some of it
   * won't end. A second call doesn't wait for it to clean up.
   */
  async stop(): Promise<boolean> {
    const run = this.run;
    if (!run) return true;
    const now = this.status === "stopping";
    this.setStatus("stopping");
    try {
      // Until then there's nothing to stop, and it would go on to start.
      await run.started;
      await stopTerminal(run.id, now);
      // It's gone, but the last it printed may still be on its way.
      if (this.run === run) await Promise.race([run.over, new Promise((r) => setTimeout(r, LAST_WORDS))]);
    } catch (e) {
      // Still there, so it can be stopped again.
      if (this.run === run) this.setStatus("running");
      this.couldntStop(e);
      return false;
    }
    if (this.run === run) this.ended({ code: 0, signal: null });
    return true;
  }

  private couldntStop(e: unknown) {
    logError(`Couldn't stop ${this.name}: ${e}`);
    if (!this.disposed) this.term.write(`\r\n\x1b[31mCouldn't stop everything. ${e}\x1b[0m\r\n`);
  }

  async restart(): Promise<void> {
    if (this.status === "stopping") return;
    // With some of it left, the port may well be taken.
    if (await this.stop()) this.start();
  }

  private ended(exit: TerminalExit) {
    const interrupted = performance.now() - this.interruptedAt < INTERRUPT_WINDOW;
    const status =
      this.status === "stopping" || interrupted
        ? "stopped"
        : exit.code === 0 && exit.signal === null
          ? "exited"
          : "crashed";
    this.exit = exit;
    this.say(
      status === "stopped" ? "Stopped" : exit.signal ? `Ended: ${exit.signal}` : `Exited with code ${exit.code}`,
    );
    this.run = null;
    this.setStatus(status);
  }

  /** Writes a line of the app's own after everything the program printed. */
  private say(line: string) {
    this.term.write("", () => {
      const { type, cursorX } = this.term.buffer.active;
      // Back from a full-screen program's screen, which also puts the cursor back.
      const leave = type === "alternate" ? "\x1b[?1049l" : "";
      this.term.write(`${leave}${RESTORE}${cursorX > 0 ? "\r\n" : ""}\x1b[2m${line}\x1b[0m\r\n\r\n`);
    });
  }

  /**
   * Tells the backend that output is on screen, so it lets more come. While
   * nobody's looking only now and then, which keeps a program that prints
   * without end from taking up the app's time.
   */
  private tookIn(id: number, bytes: number) {
    this.takenIn += bytes;
    const report = () => {
      window.clearTimeout(this.reportTimer);
      this.reportTimer = undefined;
      const taken = this.takenIn;
      this.takenIn = 0;
      if (taken > 0 && this.run?.id === id) void terminalTakenIn(id, taken).catch(() => {});
    };
    if (this.shown && this.takenIn >= REPORT_AFTER) report();
    else this.reportTimer ??= window.setTimeout(report, REPORT_EVERY);
  }

  private setStatus(status: TerminalStatus) {
    this.status = status;
    if (!this.disposed) this.onChange();
  }

  /** Ends it for good, program and all. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    void this.stop().finally(() => sessions.delete(this));
    this.run = null;
    this.sizes?.disconnect();
    window.clearTimeout(this.resizeTimer);
    this.element.remove();
    this.term.dispose();
  }
}
