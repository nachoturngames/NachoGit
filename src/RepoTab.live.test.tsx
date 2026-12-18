import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setAutoFetchMinutes } from "./lib/autoFetch";
import type {
  CommitRow,
  LfsInfo,
  RefInfo,
  RepoChange,
  RepoSnapshot,
  UndoStep,
  UpdatedBranch,
  WorkingStatus,
} from "./types";

const commit = (id: string): CommitRow => ({
  id,
  summary: `Summary of ${id}`,
  author: "Ana",
  time: 0,
  col: 0,
  color: 0,
  merge: false,
});
const ref = (short: string, target: string, upstream: string | null = null): RefInfo =>
  short.startsWith("origin/")
    ? { name: `refs/remotes/${short}`, short, kind: "remote", target, branch: short.slice(7) }
    : { name: `refs/heads/${short}`, short, kind: "local", target, upstream };

const lfs: LfsInfo = { patterns: [], state: "unused" };
const base: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c2",
  refs: [ref("main", "c2", "origin/main"), ref("topic", "c1", "origin/topic"), ref("origin/dev", "c1")],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs,
  commits: [commit("c2"), commit("c1")],
  graph: { width: 1, runs: [], bends: [] },
};
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c2",
  headBranch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  operation: null,
};

/** The same repository after someone committed c3 on topic from a terminal. */
const moved: RepoSnapshot = {
  ...base,
  refs: base.refs.map((r) => (r.short === "topic" ? { ...r, target: "c3" } : r)),
  commits: [commit("c3"), ...base.commits],
};

let current = base;
let status = clean;
let change: (c: RepoChange) => void = () => {};
let fetches: { finish: () => void; fail: (why: string) => void; cancel: ReturnType<typeof vi.fn> }[] = [];
const openRepo = vi.fn(() => Promise.resolve(current));
const engineProjects = vi.fn(() => Promise.resolve([]));
const checkoutRemote = vi.fn<(path: string, name: string) => Promise<UpdatedBranch>>();
const pullBranch = vi.fn<(path: string, name: string) => Promise<UpdatedBranch>>();
const rebaseBranch = vi.fn(() => Promise.resolve({ outcome: { kind: "rebased" }, step: null }));
const pull = vi.fn<(path: string, mode: string, branch: string | null) => Promise<UndoStep | null>>(() =>
  Promise.resolve(null),
);
const push = vi.fn(() => Promise.resolve());
const resetBranch = vi.fn(() => Promise.resolve(null));
const cherryPick = vi.fn(() => Promise.resolve({ outcome: { kind: "picked" }, step: null }));
const createTag = vi.fn(() => Promise.resolve(null));
vi.mock("./api", () => ({
  listEditors: () => Promise.resolve([]),
  INTERNAL_ERROR: "NachoGit hit an internal error",
  unityInfo: () => Promise.resolve(null),
  engineProjects,
  openRepo,
  workingStatus: () => Promise.resolve(status),
  listRefs: () => Promise.resolve({ refs: current.refs, stashes: current.stashes }),
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  lfsInfo: () => Promise.resolve(lfs),
  watchRepo: (_path: string, onChange: typeof change) => {
    change = onChange;
    return () => {};
  },
  fetchInBackground: () => {
    let finish = () => {};
    let fail: (why: string) => void = () => {};
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const cancel = vi.fn(() => fail("stopped"));
    fetches.push({ finish, fail, cancel });
    return { done, cancel };
  },
  checkoutRemote,
  pullBranch,
  rebaseBranch,
  pull,
  push,
  resetBranch,
  cherryPick,
  createTag,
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
  localStorage.clear();
  current = base;
  status = clean;
  fetches = [];
});

async function openTab() {
  render(<RepoTab initial={{ kind: "open", path: "/repo" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByText("Summary of c1");
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
}

async function menuFor(user: ReturnType<typeof userEvent.setup>, summary: string) {
  await user.pointer({ keys: "[MouseRight]", target: screen.getByText(summary) });
  return within((await screen.findAllByRole("menu"))[0]);
}

const sidebarItem = (short: string) => {
  const name = base.refs.find((r) => r.short === short)?.name;
  return document.querySelector<HTMLElement>(`aside [data-ref="${name}"]`)!;
};

describe("staying current", () => {
  it("shows a commit made elsewhere, keeping the selected commit", async () => {
    const user = userEvent.setup();
    await openTab();
    await user.click(screen.getByText("Summary of c1"));
    const selected = () => document.querySelector(".commit-row.selected")?.textContent;
    expect(selected()).toContain("Summary of c1");

    current = moved;
    act(() => change({ git: true, files: false }));
    // Never behind the overlay of a repository being opened.
    expect(document.querySelector(".loading-overlay")).toBeNull();
    expect(await screen.findByText("Summary of c3")).toBeInTheDocument();
    expect(selected()).toContain("Summary of c1");
  });

  it("looks for Godot and Unreal projects again after each edit to .gitignore", async () => {
    // Every edit leaves the same status: .gitignore changed.
    status = { ...clean, unstaged: [{ path: ".gitignore", oldPath: null, status: "modified" }] };
    await openTab();
    await waitFor(() => expect(engineProjects).toHaveBeenCalled());
    const scans = engineProjects.mock.calls.length;
    act(() => change({ git: false, files: true }));
    await waitFor(() => expect(engineProjects).toHaveBeenCalledTimes(scans + 1));
    act(() => change({ git: false, files: true }));
    await waitFor(() => expect(engineProjects).toHaveBeenCalledTimes(scans + 2));
  });

  it("reads the history again only if something moved", async () => {
    await openTab();
    act(() => change({ git: true, files: true }));
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(openRepo).toHaveBeenCalledTimes(1);
  });

  it("fetches in the background and shows what came", async () => {
    await openTab();
    await waitFor(() => expect(fetches).toHaveLength(1));
    current = moved;
    act(() => fetches[0].finish());
    expect(await screen.findByText("Summary of c3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Fetched now" })).toBeInTheDocument();
  });

  it("shows what a background fetch brought even if it was turned off too late to stop it", async () => {
    await openTab();
    await waitFor(() => expect(fetches).toHaveLength(1));
    fetches[0].cancel.mockImplementation(() => {});
    act(() => setAutoFetchMinutes(0));
    try {
      expect(fetches[0].cancel).toHaveBeenCalled();
      current = moved;
      act(() => fetches[0].finish());
      expect(await screen.findByText("Summary of c3")).toBeInTheDocument();
    } finally {
      act(() => setAutoFetchMinutes(2));
    }
  });

  it("only hints at a background fetch that failed", async () => {
    await openTab();
    await waitFor(() => expect(fetches).toHaveLength(1));
    act(() => fetches[0].fail("could not resolve host"));
    expect(await screen.findByRole("button", { name: /Couldn't fetch/ })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("remote branches", () => {
  it("checks out the local one and updates it on double-click, stopping a background fetch", async () => {
    checkoutRemote.mockResolvedValue({ branch: "dev", update: { kind: "updated" }, step: null });
    await openTab();
    await waitFor(() => expect(fetches).toHaveLength(1));
    fireEvent.doubleClick(sidebarItem("origin/dev"));
    await waitFor(() => expect(checkoutRemote).toHaveBeenCalledWith("/repo", "origin/dev"));
    expect(fetches[0].cancel).toHaveBeenCalled();
  });

  it("asks whether to merge or rebase when the branches went separate ways", async () => {
    const user = userEvent.setup();
    checkoutRemote.mockResolvedValue({
      branch: "dev",
      update: { kind: "diverged", upstream: "origin/dev", ahead: 1, behind: 2 },
      step: null,
    });
    await openTab();
    fireEvent.doubleClick(sidebarItem("origin/dev"));
    await screen.findByText(/dev is checked out, but not updated: it has 1 commit that/);
    await waitFor(() => expect(screen.getByRole("button", { name: "Rebase" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Rebase" }));
    await waitFor(() => expect(rebaseBranch).toHaveBeenCalledWith("/repo", "dev", "refs/remotes/origin/dev"));
    // It may not follow origin/dev, and then a pull would refuse.
    expect(pull).not.toHaveBeenCalled();
  });

  it("asks the same instead of showing git's hints when a pull needs to know", async () => {
    const user = userEvent.setup();
    pull.mockRejectedValueOnce("hint: …\nfatal: Need to specify how to reconcile divergent branches.");
    status = { ...clean, behind: 1 };
    await openTab();
    await user.click(await screen.findByRole("button", { name: "Pull 1 commit" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge" })).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Merge" }));
    // Only into the branch that was asked about.
    await waitFor(() => expect(pull).toHaveBeenLastCalledWith("/repo", "merge", "main"));
  });
});

describe("Sync", () => {
  const sync = async () => {
    const user = userEvent.setup();
    status = { ...clean, ahead: 2, behind: 3 };
    await openTab();
    await user.click(await screen.findByRole("button", { name: "Sync: pull 3, push 2" }));
    return user;
  };

  it("pulls, then pushes the branch", async () => {
    let finishPull = () => {};
    pull.mockImplementationOnce(() => new Promise((resolve) => (finishPull = () => resolve(null))));
    let pushed = () => {};
    push.mockImplementationOnce(() => new Promise<void>((resolve) => (pushed = resolve)));
    await sync();
    expect(await screen.findByRole("button", { name: "Pulling 1/2…" })).toBeDisabled();
    expect(push).not.toHaveBeenCalled();
    await act(async () => finishPull());
    expect(await screen.findByRole("button", { name: "Pushing 2/2…" })).toBeDisabled();
    expect(push).toHaveBeenCalledWith("/repo", false, "main");
    status = clean;
    await act(async () => pushed());
    expect(await screen.findByRole("button", { name: "Fetch" })).toBeEnabled();
  });

  it("doesn't push when the pull conflicts", async () => {
    pull.mockRejectedValueOnce("CONFLICT (content): Merge conflict in a.txt");
    await sync();
    expect(await screen.findByRole("alert")).toHaveTextContent("Merge conflict in a.txt");
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    "fatal: Need to specify how to reconcile divergent branches.",
    "fatal: Not possible to fast-forward, aborting.",
  ])("asks how to combine the two on “%s”, and leaves the push for later", async (message) => {
    pull.mockRejectedValueOnce(message);
    const user = await sync();
    expect(await screen.findByText(/Nothing was pushed/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Rebase" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Rebase" }));
    await waitFor(() => expect(pull).toHaveBeenLastCalledWith("/repo", "rebase", "main"));
    expect(push).not.toHaveBeenCalled();
  });

  const pulled: UndoStep = { kind: "moveHead", operation: "pull", branch: "main", before: "c2", after: "c4" };

  it("keeps the pull undoable and offers a way on when the push is rejected", async () => {
    pull.mockResolvedValueOnce(pulled);
    push.mockRejectedValueOnce("! [rejected] main -> main (non-fast-forward)");
    await sync();
    expect(await screen.findByRole("button", { name: "Force push…" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled());
  });

  it.each([
    "! [rejected] main -> main (fetch first)",
    "remote: error: cannot lock ref 'refs/heads/main': is at b2 but expected a1\n! [remote rejected] main -> main",
  ])("offers to sync again, not to force, when someone pushed in between: %s", async (message) => {
    push.mockRejectedValueOnce(message);
    const user = await sync();
    await waitFor(() => expect(screen.getByRole("button", { name: "Sync" })).toBeEnabled());
    expect(screen.queryByRole("button", { name: "Force push…" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    expect(pull).toHaveBeenLastCalledWith("/repo", "default", "main");
  });

  it.each<[string, Partial<WorkingStatus>, RegExp]>([
    ["another branch got checked out", { headBranch: "dev" }, /dev is checked out now, not main\. Nothing was pushed/],
    [
      "changes set aside for the pull conflict",
      { conflicted: [{ path: "a.txt", oldPath: null, status: "conflicted" }] },
      /conflicts to resolve\. Nothing was pushed/,
    ],
  ])("doesn't push a good pull if %s meanwhile", async (_, after, message) => {
    pull.mockImplementationOnce(() => {
      status = { ...clean, ahead: 1, ...after };
      return Promise.resolve(pulled);
    });
    await sync();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });
});

describe("the commit menu", () => {
  it("pulls and pushes the branch on it", async () => {
    const user = userEvent.setup();
    await openTab();
    const menu = await menuFor(user, "Summary of c2");
    expect(menu.getByRole("menuitem", { name: "Pull main" })).toBeEnabled();
    await user.click(menu.getByRole("menuitem", { name: "Push main" }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/repo", false, "main"));
  });

  it("gives each of several branches its own menu", async () => {
    const user = userEvent.setup();
    pullBranch.mockResolvedValue({ branch: "topic", update: { kind: "up-to-date" }, step: null });
    await openTab();
    const menu = await menuFor(user, "Summary of c1");
    expect(menu.getByRole("menuitem", { name: "origin/dev" })).toBeInTheDocument();
    await user.click(menu.getByRole("menuitem", { name: "topic" }));
    await user.click(within(screen.getByRole("menu", { name: "topic" })).getByRole("menuitem", { name: "Pull" }));
    await waitFor(() => expect(pullBranch).toHaveBeenCalledWith("/repo", "topic"));
    expect(await screen.findByText("topic is already up to date.")).toBeInTheDocument();
  });

  it("cherry-picks onto the checked-out branch, but not its own commit", async () => {
    const user = userEvent.setup();
    await openTab();
    let menu = await menuFor(user, "Summary of c2");
    expect(menu.getByRole("menuitem", { name: "Cherry-pick onto main" })).toBeDisabled();
    await user.keyboard("{Escape}");
    menu = await menuFor(user, "Summary of c1");
    await user.click(menu.getByRole("menuitem", { name: "Cherry-pick onto main" }));
    await waitFor(() => expect(cherryPick).toHaveBeenCalledWith("/repo", "c1", "main"));
  });

  it("resets, asking first only when changes would be lost", async () => {
    const user = userEvent.setup();
    await openTab();
    let menu = await menuFor(user, "Summary of c1");
    await user.click(menu.getByRole("menuitem", { name: "Reset main to here" }));
    await user.click(screen.getByRole("menuitem", { name: /^Mixed/ }));
    await waitFor(() => expect(resetBranch).toHaveBeenCalledWith("/repo", "c1", "mixed", "main"));

    menu = await menuFor(user, "Summary of c1");
    await waitFor(() => expect(menu.getByRole("menuitem", { name: "Reset main to here" })).toBeEnabled());
    await user.click(menu.getByRole("menuitem", { name: "Reset main to here" }));
    await user.click(screen.getByRole("menuitem", { name: /^Hard/ }));
    expect(resetBranch).toHaveBeenCalledTimes(1);
    await user.click(await screen.findByRole("button", { name: "Reset and discard" }));
    await waitFor(() => expect(resetBranch).toHaveBeenLastCalledWith("/repo", "c1", "hard", "main"));
  });
});
