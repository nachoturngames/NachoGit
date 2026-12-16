import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, SubmoduleInfo, TabTarget, WorkingStatus } from "./types";

const sub = (over: Partial<SubmoduleInfo>): SubmoduleInfo => ({
  path: "vendor/lib",
  name: "lib",
  url: "https://example.com/lib.git",
  recorded: "aaaaaaa111",
  checkedOut: "aaaaaaa111",
  state: "inStep",
  changes: false,
  ...over,
});
const snapshot: RepoSnapshot = {
  path: "/code/app",
  name: "app",
  headBranch: "main",
  headId: "c1",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c1" }],
  stashes: [],
  lfs: { patterns: [], state: "unused" },
  worktrees: [],
  submodules: [
    sub({}),
    sub({ path: "vendor/moved", state: "moved", checkedOut: "bbbbbbb222" }),
    sub({ path: "vendor/fonts", state: "notSetUp", checkedOut: null }),
  ],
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
const updateSubmodules = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const syncSubmodules = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const addSubmodule = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const listSubmodules = vi.fn(() => Promise.resolve(snapshot.submodules));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  repoRoot: (path: string) => Promise.resolve(path),
  workingStatus: () => Promise.resolve(clean),
  updateSubmodules,
  syncSubmodules,
  addSubmodule,
  listSubmodules,
  listWorktrees: () => Promise.resolve([]),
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
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={route} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
  route.mockClear();
  return route;
}

describe("submodules", () => {
  it("opens a submodule in another tab", async () => {
    const user = userEvent.setup();
    const route = await openTab();
    await user.click(screen.getByRole("button", { name: /^vendor\/lib/ }));
    expect(screen.getByRole("menuitem", { name: "Check out the recorded commit" })).toBeDisabled();
    await user.click(screen.getByRole("menuitem", { name: "Open in a new tab" }));
    await waitFor(() => expect(route).toHaveBeenCalledWith({ kind: "open", path: "/code/app/vendor/lib" }, false));
  });

  it("sets up one, puts a moved one back, and updates all", async () => {
    const user = userEvent.setup();
    await openTab();
    await user.click(screen.getByRole("button", { name: /^vendor\/fonts/ }));
    expect(screen.getByRole("menuitem", { name: "Open in a new tab" })).toBeDisabled();
    await user.click(screen.getByRole("menuitem", { name: "Set up" }));
    await waitFor(() => expect(updateSubmodules).toHaveBeenCalledWith("/code/app", ["vendor/fonts"]));

    await user.click(await screen.findByRole("button", { name: /^vendor\/moved/ }));
    await user.click(screen.getByRole("menuitem", { name: "Check out the recorded commit" }));
    await waitFor(() => expect(updateSubmodules).toHaveBeenLastCalledWith("/code/app", ["vendor/moved"]));

    await user.click(await screen.findByRole("button", { name: /^vendor\/lib/ }));
    await user.click(screen.getByRole("menuitem", { name: "Set up and update all 2" }));
    await waitFor(() =>
      expect(updateSubmodules).toHaveBeenLastCalledWith("/code/app", ["vendor/moved", "vendor/fonts"]),
    );

    await user.click(await screen.findByRole("button", { name: /^vendor\/lib/ }));
    await user.click(screen.getByRole("menuitem", { name: "Sync URLs from .gitmodules" }));
    await waitFor(() => expect(syncSubmodules).toHaveBeenCalledWith("/code/app"));
  });

  it("catches up when a submodule moved while away", async () => {
    const tab = (active: boolean) => (
      <RepoTab initial={{ kind: "open", path: "/code/app" }} active={active} route={() => true} onInfo={() => {}} />
    );
    const { rerender } = render(tab(true));
    expect(await screen.findByRole("button", { name: /^vendor\/lib/ })).not.toHaveTextContent("moved");
    rerender(tab(false));
    listSubmodules.mockResolvedValueOnce([
      sub({ state: "moved", checkedOut: "ccccccc333" }),
      ...snapshot.submodules.slice(1),
    ]);
    rerender(tab(true));
    await waitFor(() => expect(screen.getByRole("button", { name: /^vendor\/lib/ })).toHaveTextContent("moved"));
  });

  it("adds a submodule", async () => {
    const user = userEvent.setup();
    await openTab();
    await user.click(screen.getByRole("button", { name: "Add submodule…" }));
    await user.type(
      await screen.findByRole("textbox", { name: "Repository URL" }),
      "https://example.com/icons.git{Enter}",
    );
    await waitFor(() =>
      expect(addSubmodule).toHaveBeenCalledWith("/code/app", "https://example.com/icons.git", "icons"),
    );
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add submodule" })).toBeNull());
  });
});
