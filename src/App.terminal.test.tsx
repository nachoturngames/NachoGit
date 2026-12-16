import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { forgetRunCommands } from "./lib/runCommands";
import type { RepoSnapshot, TerminalExit, TerminalOptions, WorkingStatus } from "./types";

const snapshot = (path: string): RepoSnapshot => ({
  path,
  name: path.split("/").pop() ?? path,
  headBranch: "main",
  headId: null,
  refs: [],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
});
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: null,
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};

let status = clean;

/** What the backend would be running. */
interface Program {
  id: number;
  options: TerminalOptions;
  print: (text: string) => void;
  end: (exit: TerminalExit) => void;
}
let programs: Program[] = [];
const latest = (): Program | undefined => programs[programs.length - 1];
let busy: string[] = [];
const stopTerminal = vi.fn<(id: number, now: boolean) => Promise<void>>((id) => {
  const program = programs.find((p) => p.id === id);
  programs = programs.filter((p) => p.id !== id);
  // The stop is over before the last output is here.
  if (program) setTimeout(() => act(() => (program.print("cleaned up"), program.end({ code: 130, signal: null }))));
  return Promise.resolve();
});
const writeTerminal = vi.fn<(id: number, data: string) => Promise<void>>(() => Promise.resolve());
const terminalTakenIn = vi.fn<(id: number, bytes: number) => Promise<void>>(() => Promise.resolve());
/** Starting one takes until this is done. */
let starting = Promise.resolve();
let nextId = 1;

vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  launchPath: () => Promise.resolve(null),
  openRepo: (path: string) => Promise.resolve(snapshot(path)),
  repoRoot: (path: string) => Promise.resolve(path),
  trackedFiles: () => Promise.resolve({ files: [], truncated: false }),
  workingStatus: () => Promise.resolve(status),
  conflictFile: () => Promise.reject(new Error("not part of this test")),
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  logError: vi.fn(),
  startTerminal: (
    options: TerminalOptions,
    onOutput: (data: Uint8Array) => void,
    onExit: (exit: TerminalExit) => void,
  ) => {
    const id = nextId++;
    programs.push({ id, options, print: (text) => onOutput(new TextEncoder().encode(text)), end: onExit });
    return { id, started: starting };
  },
  stopTerminal,
  writeTerminal,
  resizeTerminal: () => Promise.resolve(),
  terminalTakenIn,
  busyTerminals: () =>
    Promise.resolve(
      programs.filter((p) => busy.includes(p.options.name)).map((p) => ({ id: p.id, name: p.options.name })),
    ),
  suggestCommands: () => Promise.resolve([{ name: "dev", command: "pnpm run dev" }]),
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => {}) }));
vi.mock("./components/UpdateBanner", () => ({ UpdateBanner: () => null }));
// jsdom can't measure text, which the real one needs to draw.
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    options = {};
    cols = 80;
    rows = 24;
    buffer = { active: { type: "normal", cursorX: 0 } };
    private input = document.createElement("textarea");
    private screen = document.createElement("pre");
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    onData(listener: (data: string) => void) {
      this.input.addEventListener("input", () => listener(this.input.value));
    }
    onResize() {}
    open(parent: HTMLElement) {
      this.input.setAttribute("aria-label", "Terminal input");
      parent.append(this.input, this.screen);
    }
    write(data: string | Uint8Array, done?: () => void) {
      this.screen.append(typeof data === "string" ? data : new TextDecoder().decode(data));
      done?.();
    }
    focus() {
      this.input.focus();
    }
    blur() {
      this.input.blur();
    }
    hasSelection() {
      return false;
    }
    dispose() {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
// The graph's row for conflicts measures itself.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
const { default: App } = await import("./App");

const web = { id: "w", name: "web", command: "pnpm dev" };

beforeEach(() => {
  localStorage.clear();
  forgetRunCommands();
  programs = [];
  busy = [];
  starting = Promise.resolve();
  status = clean;
  writeTerminal.mockClear();
  stopTerminal.mockClear();
  localStorage.setItem("nachogit.openTabs", JSON.stringify({ paths: ["/code/a", "/code/b"], active: 0 }));
});

/** The repository tab on screen. Both are in the page. */
async function shown() {
  return within(
    await waitFor(() => {
      const shell = document.querySelector<HTMLElement>(".shell:not([hidden]):not(.no-repo)");
      if (!shell) throw new Error("No repository is open yet");
      return shell;
    }),
  );
}
const toggle = () =>
  fireEvent.keyDown(document.activeElement ?? window, { key: "`", code: "Backquote", ctrlKey: true });

describe("the terminal", () => {
  it("opens a shell in the repository and gives it the keyboard", async () => {
    render(<App />);
    const repo = await shown();
    await waitFor(() => expect(repo.getByRole("button", { name: "Terminal" })).toBeVisible());
    toggle();
    const input = await repo.findByRole("textbox", { name: "Terminal input" });
    await waitFor(() => expect(input).toHaveFocus());
    expect(programs.map((p) => [p.options.cwd, p.options.command])).toEqual([["/code/a", null]]);

    // Its keys aren't the app's: this would close the tab.
    fireEvent.keyDown(input, { key: "w", ctrlKey: true });
    expect(screen.getAllByRole("tab", { name: /^[ab]$/ })).toHaveLength(2);

    // Hidden, it keeps running, and comes back as it was.
    toggle();
    expect(repo.queryByRole("region", { name: "Terminal" })).toBeNull();
    act(() => programs[0].print("still here"));
    toggle();
    expect(await repo.findByText(/still here/)).toBeVisible();
    expect(programs).toHaveLength(1);
    expect(stopTerminal).not.toHaveBeenCalled();
  });

  it("keeps what's typed before the shell has started", async () => {
    let started = () => {};
    starting = new Promise((resolve) => (started = resolve));
    render(<App />);
    const repo = await shown();
    await waitFor(() => repo.getByRole("button", { name: "Terminal" }));
    toggle();
    const input = await repo.findByRole("textbox", { name: "Terminal input" });
    await waitFor(() => expect(programs).toHaveLength(1));
    fireEvent.input(input, { target: { value: "ls" } });
    fireEvent.input(input, { target: { value: " -a" } });
    await act(() => Promise.resolve());
    expect(writeTerminal).not.toHaveBeenCalled();
    started();
    await waitFor(() => expect(writeTerminal.mock.calls.map(([, data]) => data).join("")).toBe("ls -a"));
  });

  it("closes a shell that's left, and the panel after the last", async () => {
    render(<App />);
    const repo = await shown();
    await waitFor(() => repo.getByRole("button", { name: "Terminal" }));
    toggle();
    await waitFor(() => expect(programs).toHaveLength(1));
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 60_000);
    act(() => programs[0].end({ code: 0, signal: null }));
    vi.restoreAllMocks();
    await waitFor(() => expect(repo.queryByRole("region", { name: "Terminal" })).toBeNull());
  });
});

describe("under the conflict resolver", () => {
  it("goes on running, but doesn't get the keyboard", async () => {
    const user = userEvent.setup();
    status = { ...clean, conflicted: [{ path: "a.txt", oldPath: null, status: "conflicted" }] };
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    const input = await repo.findByRole("textbox", { name: "Terminal input" });
    const resolve = await repo.findByRole("button", { name: "Resolve conflicts" });
    act(() => input.focus());
    // Not a click, which would take the keyboard away by itself.
    fireEvent.click(resolve);
    await repo.findByRole("region", { name: "Conflict resolver" });
    expect(input).not.toHaveFocus();

    // The panel can't be seen, so it isn't shown or hidden either.
    toggle();
    expect(input).toBeInTheDocument();
    expect(input).not.toBeVisible();
    expect(input).not.toHaveFocus();
    expect(stopTerminal).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(repo.queryByRole("region", { name: "Conflict resolver" })).toBeNull();
    expect(repo.getByRole("region", { name: "Terminal" })).toBeVisible();
    toggle();
    expect(repo.queryByRole("region", { name: "Terminal" })).toBeNull();
  });
});

describe("run commands", () => {
  it("are suggested and saved, but start only when asked", async () => {
    const user = userEvent.setup();
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    await user.click(repo.getByRole("button", { name: "Command" }));
    const dialog = within(repo.getByRole("dialog", { name: "New command" }));
    await user.click(await dialog.findByRole("button", { name: "dev" }));
    await user.click(dialog.getByRole("button", { name: "Save" }));
    expect(repo.getByRole("tab", { name: "dev, not started" })).toHaveAttribute("aria-selected", "true");
    expect(programs.filter((p) => p.options.command)).toEqual([]);

    await user.click(repo.getByRole("button", { name: "Start dev" }));
    expect(latest()?.options).toMatchObject({ cwd: "/code/a", command: "pnpm run dev" });
    expect(repo.getByRole("tab", { name: "dev, running" })).toBeVisible();
  });

  it("show how they're doing while the panel is closed", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.runCommands", JSON.stringify({ "/code/a": [web] }));
    render(<App />);
    const repo = await shown();
    await waitFor(() => repo.getByRole("button", { name: "Terminal" }));
    expect(repo.queryByRole("button", { name: /^web/ })).toBeNull();
    toggle();
    // Opening the panel with commands saved still gives a terminal, and starts none of them.
    await waitFor(() => expect(programs.map((p) => p.options.command)).toEqual([null]));
    await user.click(repo.getByRole("tab", { name: "web, not started" }));
    await user.click(repo.getByRole("button", { name: "Start web" }));
    await user.click(repo.getByRole("button", { name: "Hide the terminal" }));
    expect(repo.getByRole("button", { name: "web, running" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "a Commands are running" })).toBeVisible();

    act(() => latest()?.end({ code: 3, signal: null }));
    expect(repo.getByRole("button", { name: "web, crashed (exit code 3)" })).toBeVisible();
    expect(screen.getByRole("tab", { name: "a A command crashed" })).toBeVisible();
  });

  it("count as stopped, not crashed, when the user ends them", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.runCommands", JSON.stringify({ "/code/a": [web] }));
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    await user.click(repo.getByRole("tab", { name: "web, not started" }));
    await user.click(repo.getByRole("button", { name: "Start web" }));
    const first = latest()!;
    await user.click(repo.getByRole("button", { name: "Restart" }));
    await waitFor(() => expect(latest()?.id).toBeGreaterThan(first.id));
    expect(stopTerminal).toHaveBeenCalledWith(first.id, false);
    // The second's output is reported as taken in, though the first's was still to be.
    act(() => latest()?.print("12345"));
    await waitFor(() => expect(terminalTakenIn).toHaveBeenCalledWith(latest()?.id, 5));
    expect(repo.getByRole("tab", { name: "web, running" })).toBeVisible();
    // Late word of the first run doesn't count against the second.
    act(() => first.end({ code: 1, signal: null }));
    expect(repo.getByRole("tab", { name: "web, running" })).toBeVisible();

    await user.click(repo.getByRole("button", { name: "Stop" }));
    expect(await repo.findByRole("tab", { name: "web, stopped" })).toBeVisible();
    // With what it printed on its way out, then how it ended.
    expect(repo.getByText(/cleaned up.*Stopped/s)).toBeVisible();

    // Ctrl+C typed into it is stopping it too, whatever code it gives.
    await user.click(repo.getByRole("button", { name: "Start" }));
    fireEvent.input(repo.getByRole("textbox", { name: "Terminal input" }), { target: { value: "\x03" } });
    act(() => latest()?.end({ code: 130, signal: null }));
    expect(repo.getByRole("tab", { name: "web, stopped" })).toBeVisible();
  });

  it("don't restart while something of them won't end, and say so", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.runCommands", JSON.stringify({ "/code/a": [web] }));
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    await user.click(repo.getByRole("tab", { name: "web, not started" }));
    await user.click(repo.getByRole("button", { name: "Start web" }));
    const first = latest()!;
    stopTerminal.mockRejectedValueOnce("These processes won't end: [42]");
    await user.click(repo.getByRole("button", { name: "Restart" }));
    expect(await repo.findByText(/Couldn't stop everything.*\[42\]/)).toBeVisible();
    expect(latest()).toBe(first);
    // Still there, to be stopped again.
    await user.click(repo.getByRole("button", { name: "Stop" }));
    expect(await repo.findByRole("tab", { name: "web, stopped" })).toBeVisible();
  });

  it("never get what was typed into an earlier run", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.runCommands", JSON.stringify({ "/code/a": [web] }));
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    await user.click(repo.getByRole("tab", { name: "web, not started" }));
    await user.click(repo.getByRole("button", { name: "Start web" }));
    const input = repo.getByRole("textbox", { name: "Terminal input" });
    let written = () => {};
    writeTerminal.mockReturnValueOnce(new Promise((resolve) => (written = resolve)));
    fireEvent.input(input, { target: { value: "one" } });
    await waitFor(() => expect(writeTerminal).toHaveBeenCalledTimes(1));
    fireEvent.input(input, { target: { value: "two" } });

    act(() => latest()?.end({ code: 0, signal: null }));
    await user.click(repo.getByRole("button", { name: "Start" }));
    const second = latest()!;
    written();
    fireEvent.input(input, { target: { value: "three" } });
    await waitFor(() => expect(writeTerminal).toHaveBeenLastCalledWith(second.id, "three"));
    expect(writeTerminal).toHaveBeenCalledTimes(2);
  });
});

describe("closing a tab", () => {
  it("asks before stopping what runs in it", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nachogit.runCommands", JSON.stringify({ "/code/a": [web] }));
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    await user.click(repo.getByRole("tab", { name: "web, not started" }));
    await user.click(repo.getByRole("button", { name: "Start web" }));
    busy = ["web"];

    await user.click(screen.getByRole("button", { name: "Close a" }));
    const dialog = await screen.findByRole("dialog", { name: "Close a?" });
    expect(dialog).toHaveTextContent("web");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(stopTerminal).not.toHaveBeenCalled();

    const ids = programs.map((p) => p.id);
    await user.click(screen.getByRole("button", { name: "Close a" }));
    await user.click(await screen.findByRole("button", { name: "Stop and close" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: /^a/ })).toBeNull());
    await waitFor(() => expect(stopTerminal.mock.calls.map(([id]) => id).sort((a, b) => a - b)).toEqual(ids));
  });

  it("doesn't ask about a shell that waits for input", async () => {
    const user = userEvent.setup();
    render(<App />);
    const repo = await shown();
    await user.click(await repo.findByRole("button", { name: "Terminal" }));
    await waitFor(() => expect(programs).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Close a" }));
    await waitFor(() => expect(screen.queryByRole("tab", { name: "a" })).toBeNull());
    await waitFor(() => expect(stopTerminal).toHaveBeenCalledTimes(1));
  });
});
