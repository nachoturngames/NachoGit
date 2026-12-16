import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, TabTarget, WorkingStatus, WorktreeInfo } from "./types";

const worktree = (over: Partial<WorktreeInfo>): WorktreeInfo => ({
  path: "/code/repo",
  head: "c1",
  branch: "main",
  main: true,
  bare: false,
  current: true,
  locked: null,
  prunable: null,
  ...over,
});
const topic = worktree({ path: "/code/repo-topic", branch: "topic", main: false, current: false });
const snapshot: RepoSnapshot = {
  path: "/code/repo",
  name: "repo",
  headBranch: "main",
  headId: "c1",
  refs: [
    { name: "refs/heads/main", short: "main", kind: "local", target: "c1" },
    { name: "refs/heads/topic", short: "topic", kind: "local", target: "c1" },
  ],
  stashes: [],
  lfs: { patterns: [], state: "unused" },
  submodules: [],
  worktrees: [worktree({}), topic],
  commits: [{ id: "c1", summary: "first", author: "Ana", time: 0, col: 0, color: 0, merge: false }],
  graph: { width: 1, runs: [], bends: [] },
};
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const openRepo = vi.fn(() => Promise.resolve(snapshot));
const addWorktree = vi.fn<(...args: unknown[]) => Promise<string>>(() => Promise.resolve("/code/repo-new"));
const removeWorktree = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const listWorktrees = vi.fn(() => Promise.resolve(snapshot.worktrees));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo,
  repoRoot: (path: string) => Promise.resolve(path),
  workingStatus: () => Promise.resolve(clean),
  addWorktree,
  removeWorktree,
  listWorktrees,
  listSubmodules: () => Promise.resolve([]),
  pickWorktreeFolder: () => Promise.resolve(null),
  homeFolder: () => Promise.resolve("/home"),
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
Element.prototype.scrollIntoView = () => {};
const { RepoTab } = await import("./RepoTab");

beforeEach(() => vi.clearAllMocks());

async function openTab() {
  const route = vi.fn((_target: TabTarget, empty: boolean) => empty);
  render(<RepoTab initial={{ kind: "open", path: "/code/repo" }} active route={route} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
  route.mockClear();
  return route;
}

describe("worktrees", () => {
  it("adds a worktree from the sidebar and opens it in another tab", async () => {
    const user = userEvent.setup();
    const route = await openTab();
    await user.click(screen.getByRole("button", { name: "New worktree…" }));
    await user.type(await screen.findByRole("combobox", { name: "Branch" }), "new");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(addWorktree).toHaveBeenCalledWith("/code/repo", {
        parent: "/code",
        name: "repo-new",
        branch: "new",
        create: true,
        start: null,
        open: true,
      }),
    );
    await waitFor(() => expect(route).toHaveBeenCalledWith({ kind: "open", path: "/code/repo-new" }, false));
    expect(screen.queryByRole("dialog", { name: "New worktree" })).toBeNull();
  });

  it("opens a branch's worktree from its menu", async () => {
    const user = userEvent.setup();
    const route = await openTab();
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^topicrepo-topic/ }) });
    expect(screen.getByRole("menuitem", { name: "Check out" })).toBeDisabled();
    await user.click(screen.getByRole("menuitem", { name: "Open worktree repo-topic" }));
    await waitFor(() => expect(route).toHaveBeenCalledWith({ kind: "open", path: "/code/repo-topic" }, false));
  });

  it("removes a worktree, offering to force it when git refuses", async () => {
    const user = userEvent.setup();
    await openTab();
    removeWorktree.mockRejectedValueOnce("fatal: '/code/repo-topic' contains modified or untracked files");
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^repo-topictopic/ }) });
    await user.click(screen.getByRole("menuitem", { name: "Remove…" }));
    await user.click(await screen.findByRole("button", { name: "Remove" }));
    expect(removeWorktree).toHaveBeenCalledWith("/code/repo", "/code/repo-topic", false);
    await user.click(await screen.findByRole("button", { name: "Remove anyway" }));
    await waitFor(() => expect(removeWorktree).toHaveBeenCalledWith("/code/repo", "/code/repo-topic", true));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("catches up when another tab switched a worktree's branch", async () => {
    const user = userEvent.setup();
    const route = vi.fn((_target: TabTarget, empty: boolean) => empty);
    const tab = (active: boolean) => (
      <RepoTab initial={{ kind: "open", path: "/code/repo" }} active={active} route={route} onInfo={() => {}} />
    );
    const { rerender } = render(tab(true));
    await screen.findByRole("button", { name: /^topicrepo-topic/ });
    rerender(tab(false));
    listWorktrees.mockResolvedValueOnce([worktree({}), { ...topic, branch: "other" }]);
    rerender(tab(true));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^topicrepo-topic/ })).toBeNull());
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^topic$/ }) });
    expect(screen.getByRole("menuitem", { name: "Check out" })).toBeEnabled();
  });

  it("reloads history when another worktree made a commit this tab hasn't seen", async () => {
    const tab = (active: boolean) => (
      <RepoTab initial={{ kind: "open", path: "/code/repo" }} active={active} route={() => true} onInfo={() => {}} />
    );
    const { rerender } = render(tab(true));
    await screen.findByRole("button", { name: /^topicrepo-topic/ });
    expect(openRepo).toHaveBeenCalledTimes(1);
    rerender(tab(false));
    listWorktrees.mockResolvedValueOnce([worktree({}), { ...topic, head: "c9" }]);
    rerender(tab(true));
    await waitFor(() => expect(openRepo).toHaveBeenCalledTimes(2));
  });

  it("can't remove the worktree open here", async () => {
    const user = userEvent.setup();
    await openTab();
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^repomain$/ }) });
    expect(screen.getByRole("menuitem", { name: "Open in a new tab" })).toBeDisabled();
    expect(screen.queryByRole("menuitem", { name: "Remove…" })).toBeNull();
  });
});
