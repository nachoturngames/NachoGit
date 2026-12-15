import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Blame, FileHistory, RepoSnapshot, WorkingStatus } from "./types";

const snapshot: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c2",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c2" }],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};
const dirty: WorkingStatus = {
  staged: [
    { path: "added.txt", oldPath: null, status: "added" },
    { path: "moved.txt", oldPath: "src/a.txt", status: "renamed" },
  ],
  unstaged: [
    { path: "src/a.txt", oldPath: null, status: "modified" },
    { path: "new.txt", oldPath: null, status: "untracked" },
  ],
  conflicted: [],
  headId: "c2",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const history: FileHistory = {
  entries: [
    {
      id: "c2".padEnd(40, "0"),
      summary: "Change a",
      author: "Ana",
      email: "a@x",
      time: 2_000,
      path: "src/a.txt",
      oldPath: null,
      status: "modified",
    },
  ],
  truncated: false,
};
const blamed: Blame = {
  commits: [
    { id: "c2".padEnd(40, "0"), summary: "Change a", author: "Ana", email: "a@x", time: 2_000, uncommitted: false },
  ],
  lines: [{ commit: 0, text: "hello" }],
  truncated: false,
};
const fileHistory = vi.fn<(...args: unknown[]) => Promise<FileHistory>>(() => Promise.resolve(history));
const blame = vi.fn<(...args: unknown[]) => Promise<Blame>>(() => Promise.resolve(blamed));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(dirty),
  fileHistory,
  blame,
  commitFileDiff: () => new Promise(() => {}),
  commitDetails: () => new Promise(() => {}),
  logError: vi.fn(),
}));
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
HTMLCanvasElement.prototype.getContext = () => null;
const { RepoTab } = await import("./RepoTab");

beforeEach(() => vi.clearAllMocks());

async function openChanges() {
  render(<RepoTab initial={{ kind: "open", path: "/repo" }} active route={() => true} onInfo={() => {}} />);
  fireEvent.click(await screen.findByTitle("Show your changes, ready to commit"));
  return screen.findByRole("heading", { name: "Working changes" });
}

function row(path: string) {
  const el = document.querySelector<HTMLElement>(`.staging .file-row[title="${path}"]`);
  if (!el) throw new Error(`no row for ${path}`);
  return el;
}

describe("file history and blame", () => {
  it("opens from a file's right-click menu, switches to blame, and closes on Esc", async () => {
    const user = userEvent.setup();
    await openChanges();
    fireEvent.contextMenu(row("src/a.txt"));
    await user.click(await screen.findByRole("menuitem", { name: "File history" }));
    expect(await screen.findByRole("option", { name: /Change a/ })).toBeInTheDocument();
    expect(fileHistory).toHaveBeenCalledWith("/repo", "src/a.txt");

    await user.click(screen.getByRole("button", { name: "Blame" }));
    expect(await screen.findByText("hello")).toBeInTheDocument();
    expect(blame).toHaveBeenCalledWith("/repo", "src/a.txt", null);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.querySelector(".file-history")).toBeNull());
  });

  it("offers neither for a new file", async () => {
    await openChanges();
    fireEvent.contextMenu(row("new.txt"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "File history" })).toBeDisabled();
    expect(within(menu).getByRole("menuitem", { name: "Blame" })).toBeDisabled();
  });

  it("offers no history for a staged new file", async () => {
    await openChanges();
    fireEvent.contextMenu(row("added.txt"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "File history" })).toBeDisabled();
  });

  it("looks up a staged rename's history by its old name", async () => {
    const user = userEvent.setup();
    await openChanges();
    fireEvent.contextMenu(row("src/a.txt → moved.txt"));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Blame" })).toBeDisabled();
    await user.click(within(menu).getByRole("menuitem", { name: "File history" }));
    await waitFor(() => expect(fileHistory).toHaveBeenCalledWith("/repo", "src/a.txt"));
  });

  it("says so when blame names a commit the graph hasn't loaded", async () => {
    const user = userEvent.setup();
    await openChanges();
    fireEvent.contextMenu(row("src/a.txt"));
    await user.click(await screen.findByRole("menuitem", { name: "Blame" }));
    await user.click(await screen.findByRole("button", { name: /c200000/ }));
    expect(await screen.findByText("Commit c200000 isn't among the commits loaded in the graph.")).toBeInTheDocument();
  });
});
