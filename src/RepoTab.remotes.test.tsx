import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictFile, RepoSnapshot, UndoStep, WorkingStatus } from "./types";

const origin = { name: "origin", url: "https://example.com/a.git", pushUrl: null };
const snapshot: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c1",
  refs: [
    { name: "refs/heads/main", short: "main", kind: "local", target: "c1", upstream: "origin/main" },
    { name: "refs/remotes/origin/main", short: "origin/main", kind: "remote", target: "c1", branch: "main" },
    { name: "refs/tags/v1", short: "v1", kind: "tag", target: "c1" },
  ],
  stashes: [],
  remotes: [origin],
  lfs: { patterns: [], state: "unused" },
  submodules: [],
  worktrees: [],
  commits: [{ id: "c1", summary: "first", author: "Ana", time: 0, col: 0, color: 0, merge: false }],
  graph: { width: 1, runs: [], bends: [] },
};
const clean: WorkingStatus = {
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  operation: null,
};
type Call<T = void> = (...args: unknown[]) => Promise<T>;
const openRepo = vi.fn(() => Promise.resolve(snapshot));
const workingStatus = vi.fn(() => Promise.resolve(clean));
const conflictFile = vi.fn((): Promise<ConflictFile> =>
  Promise.resolve({
    path: "a.txt",
    inOurs: true,
    inTheirs: true,
    inBase: true,
    submodule: false,
    regions: [{ kind: "conflict", ours: ["x"], base: null, theirs: ["y"], oursLabel: "HEAD", theirsLabel: "feature" }],
    reason: null,
    versions: null,
    crlf: false,
    finalNewline: true,
    sideNewlines: null,
    fingerprint: "a",
  }),
);
const deleteTag = vi.fn<Call<UndoStep>>(() => Promise.resolve({ kind: "deleteTag", name: "v1", id: "c1" }));
const undoStep = vi.fn<Call>(() => Promise.resolve());
const pushTag = vi.fn<Call>(() => Promise.resolve());
const deleteRemoteTag = vi.fn<Call>(() => Promise.resolve());
const addRemote = vi.fn<Call>(() => Promise.resolve());
const renameRemote = vi.fn<Call>(() => Promise.resolve());
const setRemoteUrl = vi.fn<Call>(() => Promise.resolve());
const removeRemote = vi.fn<Call>(() => Promise.resolve());
const fetchAll = vi.fn<Call>(() => Promise.resolve());
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  STALE_UNDO: "The repository has changed since",
  openRepo,
  workingStatus,
  conflictFile,
  deleteTag,
  undoStep,
  pushTag,
  deleteRemoteTag,
  addRemote,
  renameRemote,
  setRemoteUrl,
  removeRemote,
  fetchAll,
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
  const user = userEvent.setup();
  render(<RepoTab initial={{ kind: "open", path: "/repo" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
  return user;
}

type User = Awaited<ReturnType<typeof openTab>>;

async function tagMenu(user: User, item: string) {
  if (!screen.queryByRole("button", { name: "v1" })) await user.click(screen.getByRole("button", { name: /Tags/ }));
  await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: "v1" }) });
  await user.click(screen.getByRole("menuitem", { name: item }));
}

async function remoteMenu(user: User, item: string) {
  await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^.origin1$/ }) });
  await user.click(screen.getByRole("menuitem", { name: item }));
}

describe("tags", () => {
  it("pushes a tag and says so", async () => {
    const user = await openTab();
    await tagMenu(user, "Push to origin");
    expect(pushTag).toHaveBeenCalledWith("/repo", "origin", "v1");
    expect(await screen.findByText("Pushed the tag v1 to origin.")).toBeInTheDocument();
  });

  it("keeps unsaved choices in a conflict", async () => {
    workingStatus.mockResolvedValue({
      ...clean,
      conflicted: [{ path: "a.txt", oldPath: null, status: "conflicted" }],
      operation: { kind: "merge", branch: null, message: "Merge branch 'feature'", step: null, total: null },
    });
    const user = await openTab();
    const takeTheirs = async () => {
      const banner = await screen.findByRole("status", { name: "merge in progress" });
      await user.click(within(banner).getByRole("button", { name: "a.txt" }));
      return screen.findByRole("checkbox", { name: "Take feature in every conflict" });
    };
    await user.click(await takeTheirs());
    const kept = async () => {
      expect(await takeTheirs()).toBeChecked();
      await user.keyboard("{Escape}");
    };
    await user.keyboard("{Escape}");

    await tagMenu(user, "Push to origin");
    expect(await screen.findByText("Pushed the tag v1 to origin.")).toBeInTheDocument();
    await waitFor(() => expect(openRepo).toHaveBeenCalledTimes(2));
    await kept();

    await tagMenu(user, "Delete…");
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(openRepo).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await kept();
    workingStatus.mockResolvedValue(clean);
  });

  it("shows why a push failed", async () => {
    const user = await openTab();
    pushTag.mockRejectedValueOnce("git push failed: already exists");
    await tagMenu(user, "Push to origin");
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(screen.queryByText(/Pushed the tag/)).toBeNull();
  });

  it("deletes a tag here, which undo can take back", async () => {
    const user = await openTab();
    await tagMenu(user, "Delete…");
    expect(await screen.findByRole("dialog")).toHaveTextContent("the next fetch brings it back");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(deleteTag).toHaveBeenCalledWith("/repo", "v1");
    expect(deleteRemoteTag).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await user.click(screen.getByTitle("Undo deleting tag v1", { exact: false }));
    await waitFor(() => expect(undoStep).toHaveBeenCalled());
  });

  it("asks before deleting a tag on the remote", async () => {
    const user = await openTab();
    await tagMenu(user, "Delete on origin…");
    expect(deleteRemoteTag).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Delete on origin" }));
    expect(deleteRemoteTag).toHaveBeenCalledWith("/repo", "origin", "v1");
    expect(deleteTag).not.toHaveBeenCalled();
    expect(await screen.findByText("Deleted the tag v1 on origin.")).toBeInTheDocument();
  });

  it("lets you choose the remote when there are several", async () => {
    openRepo.mockResolvedValueOnce({ ...snapshot, remotes: [origin, { ...origin, name: "fork" }] });
    const user = await openTab();
    await tagMenu(user, "Push to");
    await user.click(await screen.findByRole("menuitem", { name: "fork" }));
    expect(pushTag).toHaveBeenCalledWith("/repo", "fork", "v1");
  });
});

describe("remotes", () => {
  it("adds a remote, then fetches", async () => {
    const user = await openTab();
    await user.click(screen.getByRole("button", { name: "Add remote…" }));
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "upstream");
    await user.type(screen.getByRole("textbox", { name: "URL" }), "https://example.com/up.git{Enter}");
    expect(addRemote).toHaveBeenCalledWith("/repo", "upstream", "https://example.com/up.git");
    await waitFor(() => expect(fetchAll).toHaveBeenCalledWith("/repo"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the dialog open when a remote can't be added", async () => {
    const user = await openTab();
    addRemote.mockRejectedValueOnce("error: remote origin already exists.");
    await user.click(screen.getByRole("button", { name: "Add remote…" }));
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "origin");
    await user.type(screen.getByRole("textbox", { name: "URL" }), "x{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(fetchAll).not.toHaveBeenCalled();
  });

  it("renames a remote and changes its URL", async () => {
    const user = await openTab();
    await remoteMenu(user, "Rename…");
    const name = await screen.findByDisplayValue("origin");
    await user.clear(name);
    await user.type(name, "team{Enter}");
    await waitFor(() => expect(renameRemote).toHaveBeenCalledWith("/repo", "origin", "team"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await remoteMenu(user, "Change URL…");
    const url = await screen.findByDisplayValue("https://example.com/a.git");
    await user.clear(url);
    await user.type(url, "https://example.com/b.git{Enter}");
    await waitFor(() => expect(setRemoteUrl).toHaveBeenCalledWith("/repo", "origin", "https://example.com/b.git"));
  });

  it("says what goes before removing a remote", async () => {
    const user = await openTab();
    await remoteMenu(user, "Remove…");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Its remote branch goes from the sidebar");
    expect(dialog).toHaveTextContent("main stays, but no longer has an upstream");
    expect(removeRemote).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(removeRemote).toHaveBeenCalledWith("/repo", "origin"));
  });
});
