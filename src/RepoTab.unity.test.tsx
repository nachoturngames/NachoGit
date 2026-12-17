import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MissingMeta, RepoSnapshot, UnityInfo, WorkingStatus } from "./types";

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
  staged: [{ path: "game/Assets/a.png", oldPath: null, status: "added" }],
  unstaged: [{ path: "game/Assets/a.png.meta", oldPath: null, status: "untracked" }],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
let info: UnityInfo = { projects: ["game"], merging: "off" };
const missingMetas = vi.fn<(...args: unknown[]) => Promise<MissingMeta[]>>(() =>
  Promise.resolve([{ file: "game/Assets/a.png", meta: "game/Assets/a.png.meta", problem: "notStaged" }]),
);
const setUnityMerge = vi.fn<(...args: unknown[]) => Promise<void>>(() => {
  info = { ...info, merging: "on" };
  return Promise.resolve();
});
const stageFiles = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(status),
  unityInfo: () => Promise.resolve(info),
  missingMetas,
  setUnityMerge,
  stageFiles,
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
  localStorage.clear();
  info = { projects: ["game"], merging: "off" };
});

async function openTab() {
  const user = userEvent.setup();
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByRole("status", { name: "Unity" });
  return user;
}

describe("a Unity project", () => {
  it("offers to merge scenes with Unity's tool, once", async () => {
    const user = await openTab();
    await user.click(screen.getByRole("button", { name: "Turn on" }));
    expect(setUnityMerge).toHaveBeenCalledWith("/code/app", true);
    await waitFor(() => expect(screen.queryByRole("status", { name: "Unity" })).toBeNull());
    expect(screen.getByText("Scenes and prefabs are now merged with Unity's tool.")).toBeVisible();
  });

  it("doesn't offer it again after it was turned down", async () => {
    const user = await openTab();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status", { name: "Unity" })).toBeNull();
    expect(JSON.parse(localStorage.getItem("nachogit.unityMergeDismissed") ?? "")).toEqual(["/code/app"]);
  });

  it("warns about a file staged without its .meta, and stages it", async () => {
    const user = await openTab();
    await user.click(screen.getByTitle("Show your changes, ready to commit"));
    expect(await screen.findByText(/a.png is staged without a .meta/)).toBeVisible();
    expect(missingMetas).toHaveBeenLastCalledWith("/code/app", ["game"]);
    await user.click(screen.getByRole("button", { name: "Stage the .meta" }));
    expect(stageFiles).toHaveBeenCalledWith("/code/app", ["game/Assets/a.png.meta"]);
  });
});
