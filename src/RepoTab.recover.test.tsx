import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LostCommits, RepoSnapshot, WorkingStatus } from "./types";

const snapshot: RepoSnapshot = {
  path: "/code/app",
  name: "app",
  headBranch: "main",
  headId: "c1",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c1" }],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [{ id: "c1", summary: "first", author: "Ana", time: 0, col: 0, color: 0, merge: false }],
  graph: { width: 1, runs: [], bends: [] },
};
const status: WorkingStatus = {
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
const commit = {
  id: "abcdef1234",
  summary: "Half an idea",
  author: "Ana",
  time: 0,
  count: 3,
  stash: false,
  left: { action: "reset: moving to HEAD~3", time: 0 },
};
const stash = { ...commit, id: "5ta5h", summary: "On main: mine", count: 1, stash: true, left: null };
const cancelSearch = vi.fn();
const lostCommits = vi.fn((_path: string, deep: boolean) => ({
  done: Promise.resolve<LostCommits>({ commits: deep ? [commit, stash] : [commit], truncated: false }),
  cancel: cancelSearch,
}));
const createBranch = vi.fn<(...args: unknown[]) => Promise<null>>(() => Promise.resolve(null));
const restoreStash = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const commitDetails = vi.fn<(...args: unknown[]) => Promise<never>>(() => new Promise(() => {}));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(status),
  lostCommits,
  createBranch,
  restoreStash,
  commitDetails,
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  lfsInfo: () => Promise.resolve(snapshot.lfs),
  homeFolder: () => Promise.resolve("/home"),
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

async function openLost() {
  const user = userEvent.setup();
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />);
  await user.click(await screen.findByRole("button", { name: "Branch: main" }));
  await user.click(screen.getByRole("menuitem", { name: "Recover lost commits…" }));
  await screen.findByRole("option", { name: /Half an idea and 2 before it/ });
  return user;
}

describe("recovering lost commits", () => {
  it("brings one back as a branch, with its details beside it", async () => {
    const user = await openLost();
    await waitFor(() => expect(commitDetails).toHaveBeenLastCalledWith("/code/app", "abcdef1234"));
    await user.click(screen.getByRole("button", { name: "Bring back as a branch…" }));
    const dialog = await screen.findByRole("dialog", { name: "Create branch" });
    expect(within(dialog).getByRole("textbox")).toHaveValue("recovered-abcdef1");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() =>
      expect(createBranch).toHaveBeenCalledWith("/code/app", "recovered-abcdef1", "abcdef1234", false),
    );
    // Back to the graph, where it now shows.
    await waitFor(() => expect(screen.queryByRole("listbox", { name: "Lost commits" })).toBeNull());
  });

  it("starts any new branch at the one that's shown", async () => {
    const user = await openLost();
    await user.click(screen.getByRole("button", { name: "Branch" }));
    const dialog = await screen.findByRole("dialog", { name: "Create branch" });
    await user.type(within(dialog).getByRole("textbox"), "idea");
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createBranch).toHaveBeenCalledWith("/code/app", "idea", "abcdef1234", true));
  });

  it("finds dropped stashes in a deeper search, and puts them back", async () => {
    const user = await openLost();
    await user.click(screen.getByRole("button", { name: "Search deeper" }));
    await user.click(await screen.findByRole("button", { name: "Put back in stashes" }));
    expect(restoreStash).toHaveBeenCalledWith("/code/app", "5ta5h");
    expect(await screen.findByText("The stash is back, at the top of the list.")).toBeVisible();
    // The same answer again, and no new search: nothing moved.
    expect(lostCommits).toHaveBeenCalledTimes(2);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox", { name: "Lost commits" })).toBeNull();
  });

  it("stops a deeper search when it's closed", async () => {
    const user = await openLost();
    lostCommits.mockReturnValueOnce({ done: new Promise(() => {}), cancel: cancelSearch });
    await user.click(screen.getByRole("button", { name: "Search deeper" }));
    expect(await screen.findByText(/This can take minutes/)).toBeVisible();
    expect(cancelSearch).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(cancelSearch).toHaveBeenCalledTimes(1);
  });
});
