import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictFile, Integration, MergeOutcome, RefInfo, RepoSnapshot, WorkingStatus } from "./types";

const refs: RefInfo[] = [
  { name: "refs/heads/main", short: "main", kind: "local", target: "c2" },
  { name: "refs/heads/feature", short: "feature", kind: "local", target: "c1" },
  { name: "refs/remotes/origin/main", short: "origin/main", kind: "remote", target: "c2" },
];
const snapshot: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c2",
  refs,
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c2",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const merging: WorkingStatus = {
  ...clean,
  conflicted: [{ path: "a.txt", oldPath: null, status: "conflicted" }],
  operation: { kind: "merge", branch: null, message: "Merge branch 'feature'", step: null, total: null },
};

const workingStatus = vi.fn<(path: string) => Promise<WorkingStatus>>(() => Promise.resolve(clean));
/** What a merge, rebase or step of one returns, with nothing to undo. */
const done = (kind: Exclude<MergeOutcome["kind"], "conflicts">): Integration => ({ outcome: { kind }, step: null });
const mergeBranch = vi.fn<(...args: unknown[]) => Promise<Integration>>(() => Promise.resolve(done("merged")));
const rebaseBranch = vi.fn<(...args: unknown[]) => Promise<Integration>>(() => Promise.resolve(done("rebased")));
const resolveOperation = vi.fn<(...args: unknown[]) => Promise<Integration>>(() => Promise.resolve(done("merged")));
const undoStep = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
/** Each file in conflict holds one conflict: "x" against "y". */
const conflictFile = vi.fn((_path: string, file: string): Promise<ConflictFile> =>
  Promise.resolve({
    path: file,
    inOurs: true,
    inTheirs: true,
    submodule: false,
    regions: [{ kind: "conflict", ours: ["x"], base: null, theirs: ["y"], oursLabel: "HEAD", theirsLabel: "feature" }],
    reason: null,
    crlf: false,
    finalNewline: true,
    fingerprint: file,
  }),
);
const resolveConflict = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  conflictFile,
  resolveConflict,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus,
  mergeBranch,
  rebaseBranch,
  resolveOperation,
  undoStep,
  STALE_UNDO: "The repository has changed since",
  UNDO_LOCAL_CHANGES: "Uncommitted changes are in the way",
  commitDetails: () => new Promise(() => {}),
  logError: vi.fn(),
}));
// The graph shows a WIP row for conflicts, and measures itself.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
HTMLCanvasElement.prototype.getContext = () => null;
const { RepoTab } = await import("./RepoTab");

beforeEach(() => {
  vi.clearAllMocks();
  workingStatus.mockResolvedValue(clean);
});

async function openTab() {
  render(<RepoTab initial={{ kind: "open", path: "/repo" }} active route={() => true} onInfo={() => {}} />);
  // The details panel is an <aside> too.
  const filter = await screen.findByPlaceholderText("Filter");
  const sidebar = filter.closest("aside") as HTMLElement;
  return {
    /** A ref's sidebar item, by short name. */
    item: (short: string) => {
      const ref = refs.find((r) => r.short === short);
      const el = ref && sidebar.querySelector<HTMLElement>(`[data-ref="${ref.name}"]`);
      if (!el) throw new Error(`no sidebar item for ${short}`);
      return el;
    },
  };
}

/** Drags `from` onto `to` with the pointer, as a user would. */
function drag(from: HTMLElement, to: HTMLElement) {
  fireEvent.pointerDown(from, { button: 0, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(to, { clientX: 30, clientY: 80 });
  fireEvent.pointerUp(to, { clientX: 30, clientY: 80 });
}

describe("dragging a branch onto another", () => {
  it("offers to merge or rebase, and merges", async () => {
    const user = userEvent.setup();
    const { item } = await openTab();
    drag(item("feature"), item("main"));

    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((b) => b.textContent),
    ).toEqual(["Merge feature into main", "Merge feature into main (no fast-forward)", "Rebase feature onto main"]);
    await user.click(within(menu).getByRole("menuitem", { name: "Merge feature into main" }));
    expect(mergeBranch).toHaveBeenCalledWith("/repo", "refs/heads/feature", "main", false);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("makes the merge undoable", async () => {
    const user = userEvent.setup();
    const step = {
      kind: "moveHead" as const,
      operation: "merge",
      branch: "main",
      before: "c2",
      after: "c3",
      switchedFrom: null,
    };
    mergeBranch.mockResolvedValueOnce({ outcome: { kind: "merged" }, step });
    const { item } = await openTab();
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(undo).toBeDisabled();
    drag(item("feature"), item("main"));
    await user.click(await screen.findByRole("menuitem", { name: "Merge feature into main" }));
    await waitFor(() => expect(undo).toBeEnabled());
    expect(undo).toHaveAttribute("title", expect.stringContaining("Undo merge into main"));
    await user.click(undo);
    expect(undoStep).toHaveBeenCalledWith("/repo", step, false);
  });

  it("rebases from the drop menu", async () => {
    const user = userEvent.setup();
    const { item } = await openTab();
    drag(item("feature"), item("main"));
    await user.click(await screen.findByRole("menuitem", { name: "Rebase feature onto main" }));
    expect(rebaseBranch).toHaveBeenCalledWith("/repo", "feature", "refs/heads/main");
  });

  it("only offers what makes sense for a remote branch", async () => {
    const { item } = await openTab();
    drag(item("origin/main"), item("feature"));
    const menu = await screen.findByRole("menu");
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((b) => b.textContent),
    ).toEqual(["Merge origin/main into feature", "Merge origin/main into feature (no fast-forward)"]);
  });

  it("says why when a merge is already in progress", async () => {
    workingStatus.mockResolvedValue(merging);
    const { item } = await openTab();
    drag(item("feature"), item("main"));
    const first = await screen.findByRole("menuitem", { name: "Merge feature into main" });
    expect(first).toBeDisabled();
    expect(first).toHaveAttribute("title", "Finish or abort the merge in progress first");
  });

  it("offers to stash when git refuses for uncommitted changes", async () => {
    const user = userEvent.setup();
    mergeBranch.mockRejectedValueOnce("You have uncommitted changes. Commit or stash them first, then try again.");
    const { item } = await openTab();
    drag(item("feature"), item("main"));
    await user.click(await screen.findByRole("menuitem", { name: "Merge feature into main" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("uncommitted changes");
    expect(screen.getByRole("button", { name: "Stash changes…" })).toBeInTheDocument();
    // The graph is reloaded after a failure too.
    await waitFor(() => expect(workingStatus.mock.calls.length).toBeGreaterThan(1));
  });

  it("says so when there was nothing to merge", async () => {
    const user = userEvent.setup();
    mergeBranch.mockResolvedValueOnce(done("up-to-date"));
    const { item } = await openTab();
    drag(item("feature"), item("main"));
    await user.click(await screen.findByRole("menuitem", { name: "Merge feature into main" }));
    expect(await screen.findByText("main already has every commit in feature.")).toBeInTheDocument();
  });
});

describe("the branch menu", () => {
  it("merges into or rebases the checked-out branch", async () => {
    const user = userEvent.setup();
    const { item } = await openTab();
    await user.pointer({ keys: "[MouseRight]", target: item("feature") });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Merge feature into main" })).toBeEnabled();
    await user.click(within(menu).getByRole("menuitem", { name: "Rebase main onto feature" }));
    expect(rebaseBranch).toHaveBeenCalledWith("/repo", "main", "refs/heads/feature");
  });
});

describe("a stopped merge", () => {
  it("lists the conflicts and continues", async () => {
    const user = userEvent.setup();
    workingStatus.mockResolvedValue(merging);
    await openTab();
    const banner = await screen.findByRole("status", { name: "merge in progress" });
    expect(banner).toHaveTextContent("Merging: Merge branch 'feature'");
    expect(banner).toHaveTextContent("1 file has conflicts");
    expect(within(banner).getByRole("button", { name: "a.txt" })).toBeInTheDocument();
    expect(within(banner).queryByRole("button", { name: "Skip commit" })).toBeNull();
    expect(screen.getByText("Merging: Merge branch 'feature' · 1 conflict")).toBeInTheDocument();

    await user.click(within(banner).getByRole("button", { name: "Continue" }));
    expect(resolveOperation).toHaveBeenCalledWith("/repo", "merge", "continue");
  });

  it("resolves each file in the conflict editor, one after another", async () => {
    const user = userEvent.setup();
    const twoFiles: WorkingStatus = {
      ...merging,
      conflicted: ["a.txt", "b.txt"].map((path) => ({ path, oldPath: null, status: "conflicted" as const })),
    };
    workingStatus.mockResolvedValue(twoFiles);
    await openTab();
    const banner = await screen.findByRole("status", { name: "merge in progress" });
    expect(banner).toHaveTextContent("Resolve them here or in your editor");
    await user.click(within(banner).getByRole("button", { name: "a.txt" }));

    const conflict = await screen.findByRole("region", { name: "Conflict 1" });
    await user.click(within(conflict).getByRole("button", { name: "Theirs" }));
    workingStatus.mockResolvedValue({ ...twoFiles, conflicted: twoFiles.conflicted.slice(1) });
    await user.click(screen.getByRole("button", { name: "Save and mark resolved" }));
    expect(resolveConflict).toHaveBeenCalledWith("/repo", "a.txt", "y\n", "a.txt");

    // On to the next file still in conflict.
    await waitFor(() => expect(conflictFile).toHaveBeenLastCalledWith("/repo", "b.txt"));
    await waitFor(() => expect(document.querySelector(".conflict-view .diff-path")).toHaveTextContent("b.txt"));
  });

  it("asks before switching files with unsaved choices", async () => {
    const user = userEvent.setup();
    workingStatus.mockResolvedValue({
      ...merging,
      conflicted: ["a.txt", "b.txt"].map((path) => ({ path, oldPath: null, status: "conflicted" as const })),
    });
    await openTab();
    const banner = await screen.findByRole("status", { name: "merge in progress" });
    await user.click(within(banner).getByRole("button", { name: "a.txt" }));
    const conflict = await screen.findByRole("region", { name: "Conflict 1" });
    await user.click(within(conflict).getByRole("button", { name: "Theirs" }));

    await user.click(within(banner).getByRole("button", { name: "b.txt" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Leave without saving?");
    expect(document.querySelector(".conflict-view .diff-path")).toHaveTextContent("a.txt");
    await user.click(within(dialog).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(document.querySelector(".conflict-view .diff-path")).toHaveTextContent("b.txt"));
  });

  it("asks before aborting", async () => {
    const user = userEvent.setup();
    workingStatus.mockResolvedValue(merging);
    await openTab();
    const banner = await screen.findByRole("status", { name: "merge in progress" });
    await user.click(within(banner).getByRole("button", { name: "Abort merge" }));
    expect(resolveOperation).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Abort merge" }));
    expect(resolveOperation).toHaveBeenCalledWith("/repo", "merge", "abort");
  });

  it("offers to skip a rebase's commit", async () => {
    const user = userEvent.setup();
    workingStatus.mockResolvedValue({
      ...merging,
      headBranch: null,
      operation: { kind: "rebase", branch: "feature", message: null, step: 2, total: 3 },
    });
    await openTab();
    const banner = await screen.findByRole("status", { name: "rebase in progress" });
    expect(banner).toHaveTextContent("Rebasing feature (commit 2 of 3)");
    await user.click(within(banner).getByRole("button", { name: "Skip commit" }));
    expect(resolveOperation).toHaveBeenCalledWith("/repo", "rebase", "skip");
  });
});
