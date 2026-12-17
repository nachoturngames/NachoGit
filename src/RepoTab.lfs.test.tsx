import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileLock, LfsState, RepoSnapshot, WorkingStatus } from "./types";

let lfsState: LfsState = "notSetUp";
const snapshot = (): RepoSnapshot => ({
  path: "/code/app",
  name: "app",
  headBranch: "main",
  headId: "c1",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c1" }],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: ["*.psd"], state: lfsState },
  commits: [{ id: "c1", summary: "first", author: "Ana", time: 0, col: 0, color: 0, merge: false }],
  graph: { width: 1, runs: [], bends: [] },
});
const status: WorkingStatus = {
  staged: [],
  unstaged: [
    { path: "art/cover.png", oldPath: null, status: "untracked" },
    { path: "art/menu.psd", oldPath: null, status: "modified" },
  ],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const lfsSetUp = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const lfsInfo = vi.fn(() => Promise.resolve(snapshot().lfs));
const listLocks = vi.fn<(...args: unknown[]) => Promise<FileLock[]>>(() => Promise.resolve([]));
const lockFile = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const unlockFile = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const lfsTrack = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot()),
  workingStatus: () => Promise.resolve(status),
  workingFileDiff: () => new Promise(() => {}),
  lfsSetUp,
  lfsTrack,
  listLocks,
  lockFile,
  unlockFile,
  lockableFiles: () => Promise.resolve(["art/menu.psd"]),
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  lfsInfo,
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

beforeEach(() => {
  vi.clearAllMocks();
  lfsState = "notSetUp";
});

async function openTab() {
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
}

describe("Git LFS", () => {
  it("offers to set up Git LFS when it isn't", async () => {
    const user = userEvent.setup();
    await openTab();
    const banner = screen.getByRole("status", { name: "Git LFS" });
    expect(banner).toHaveTextContent("isn't set up for your account");
    await user.click(screen.getByRole("button", { name: "Set up Git LFS" }));
    await waitFor(() => expect(lfsSetUp).toHaveBeenCalledWith("/code/app"));
  });

  it("says to install Git LFS, and can be dismissed", async () => {
    const user = userEvent.setup();
    lfsState = "notInstalled";
    await openTab();
    expect(screen.getByRole("status", { name: "Git LFS" })).toHaveTextContent("isn't installed");
    expect(screen.queryByRole("button", { name: "Set up Git LFS" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status", { name: "Git LFS" })).toBeNull();
  });

  it("drops the banner once Git LFS was set up outside the app", async () => {
    const tab = (active: boolean) => (
      <RepoTab initial={{ kind: "open", path: "/code/app" }} active={active} route={() => true} onInfo={() => {}} />
    );
    const { rerender } = render(tab(true));
    expect(await screen.findByRole("status", { name: "Git LFS" })).toBeInTheDocument();
    rerender(tab(false));
    lfsInfo.mockResolvedValueOnce({ patterns: ["*.psd"], state: "ready" });
    rerender(tab(true));
    await waitFor(() => expect(screen.queryByRole("status", { name: "Git LFS" })).toBeNull());
  });

  it("shows nothing when Git LFS is ready", async () => {
    lfsState = "ready";
    await openTab();
    expect(screen.queryByRole("status", { name: "Git LFS" })).toBeNull();
  });

  it("tracks a file's extension from its menu", async () => {
    const user = userEvent.setup();
    lfsState = "ready";
    await openTab();
    await user.click(screen.getByTitle("Show your changes, ready to commit"));
    await screen.findByRole("heading", { name: "Working changes" });
    const row = document.querySelector<HTMLElement>('.staging .file-row[title="art/cover.png"]');
    if (!row) throw new Error("no row for art/cover.png");
    await user.pointer({ keys: "[MouseRight]", target: row });
    await user.click(screen.getByRole("menuitem", { name: "Track *.png with Git LFS…" }));
    const dialog = await screen.findByRole("dialog", { name: "Track with Git LFS" });
    const input = within(dialog).getByRole("textbox");
    expect(input).toHaveValue("*.png");
    await user.click(screen.getByRole("button", { name: "Track" }));
    await waitFor(() => expect(lfsTrack).toHaveBeenCalledWith("/code/app", "*.png", false));
  });
});

describe("locked files", () => {
  const theirs: FileLock = { id: "3", path: "art/menu.psd", owner: "Bo", lockedAt: null, ours: false };

  beforeEach(() => {
    lfsState = "ready";
  });

  async function menuOfChange() {
    const user = userEvent.setup();
    await openTab();
    await user.click(screen.getByTitle("Show your changes, ready to commit"));
    await screen.findByRole("heading", { name: "Working changes" });
    const row = document.querySelector<HTMLElement>('.staging .file-row[title="art/menu.psd"]');
    if (!row) throw new Error("no row for art/menu.psd");
    await user.pointer({ keys: "[MouseRight]", target: row });
    return user;
  }

  it("warns about a change to a file someone else has locked, and can take the lock", async () => {
    listLocks.mockResolvedValue([theirs]);
    const user = await menuOfChange();
    expect(screen.getByText(/Bo has locked menu.psd/)).toBeVisible();
    expect(screen.getByRole("button", { name: /Locked files/ })).toBeVisible();

    await user.click(screen.getByRole("menuitem", { name: "Open in a text editor" }));
    expect(await screen.findByRole("dialog", { name: "Bo has locked this file" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    const row = document.querySelector<HTMLElement>('.staging .file-row[title="art/menu.psd"]');
    await user.pointer({ keys: "[MouseRight]", target: row! });
    await user.click(screen.getByRole("menuitem", { name: "Unlock although Bo has it…" }));
    listLocks.mockResolvedValue([]);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(unlockFile).toHaveBeenCalledWith("/code/app", "3", true));
    await waitFor(() => expect(screen.queryByText(/Bo has locked/)).toBeNull());
  });

  it("locks a file from its menu", async () => {
    listLocks.mockResolvedValue([]);
    const user = await menuOfChange();
    await user.click(screen.getByRole("menuitem", { name: "Lock this file" }));
    await waitFor(() => expect(lockFile).toHaveBeenCalledWith("/code/app", "art/menu.psd"));
    expect(await screen.findByText(/^Locked art\/menu.psd/)).toBeVisible();
    expect(listLocks).toHaveBeenCalledTimes(2);
  });

  it("goes without when the remote has no locks", async () => {
    listLocks.mockRejectedValue("Locking is not supported by this server");
    await openTab();
    expect(screen.queryByText(/not supported/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Locked files/ })).toBeNull();
  });
});
