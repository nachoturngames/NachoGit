import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bisect, RepoSnapshot, WorkingStatus } from "./types";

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
  commits: [
    { id: "c1", summary: "first", author: "Ana", time: 0, col: 0, color: 0, merge: false },
    { id: "c0", summary: "older", author: "Ana", time: 0, col: 0, color: 0, merge: false },
  ],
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
const c1 = { id: "c1", summary: "first", author: "Ana" };
const search: Bisect = {
  start: "main",
  current: c1,
  left: 5,
  tries: 3,
  found: null,
  suspects: [],
  checkedOut: true,
  contradiction: false,
};
let bisect: Bisect | null = null;
const startBisect = vi.fn<(...args: unknown[]) => Promise<void>>(() => {
  bisect = search;
  return Promise.resolve();
});
const markBisect = vi.fn<(...args: unknown[]) => Promise<void>>(() => {
  bisect = { ...search, left: 1, tries: 0, found: { ...c1, summary: "the culprit" } };
  return Promise.resolve();
});
const stopBisect = vi.fn<(...args: unknown[]) => Promise<void>>(() => {
  bisect = null;
  return Promise.resolve();
});
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve({ ...status, bisect }),
  startBisect,
  markBisect,
  stopBisect,
  commitDetails: () => new Promise(() => {}),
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

beforeEach(() => {
  vi.clearAllMocks();
  bisect = null;
});

async function openMenu() {
  const user = userEvent.setup();
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
  const row = screen.getByText("older");
  await user.pointer({ keys: "[MouseRight]", target: row });
  return user;
}

describe("finding the commit that broke something", () => {
  it("starts from a commit that works, and goes on until it's found", async () => {
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Find what broke since this commit…" }));
    startBisect.mockRejectedValueOnce("You have uncommitted changes.");
    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("uncommitted changes");
    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(startBisect).toHaveBeenLastCalledWith("/code/app", "c0", "refs/heads/main");

    const banner = await screen.findByRole("status", { name: "Finding the commit that broke it" });
    expect(banner).toHaveTextContent("It's one of 5 commits, about 3 tries to go.");
    await user.click(within(banner).getByRole("button", { name: "It's broken" }));
    expect(markBisect).toHaveBeenCalledWith("/code/app", "bad", null);
    expect(await within(banner).findByText("Found the commit that broke it")).toBeVisible();
    expect(within(banner).getByRole("button", { name: "the culprit" })).toBeVisible();

    await user.click(within(banner).getByRole("button", { name: "Go back to main" }));
    expect(stopBisect).toHaveBeenCalledWith("/code/app");
    await waitFor(() => expect(screen.queryByRole("status", { name: "Finding the commit that broke it" })).toBeNull());
  });

  it("takes a verdict on any commit while it's going on", async () => {
    bisect = search;
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Say this commit works" }));
    expect(markBisect).toHaveBeenCalledWith("/code/app", "good", "c0");
  });
});
