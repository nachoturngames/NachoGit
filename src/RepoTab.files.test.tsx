import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, UndoStep, WorkingStatus } from "./types";

const snapshot = (): RepoSnapshot => ({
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
});
const status: WorkingStatus = {
  staged: [{ path: "new.txt", oldPath: "old.txt", status: "renamed" }],
  unstaged: [
    { path: "art/cover.png", oldPath: null, status: "untracked" },
    { path: "gone.txt", oldPath: null, status: "deleted" },
  ],
  conflicted: [],
  headId: "c1",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const api = {
  openInEditor: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  revealFile: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  ignoreFile: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  setIdentity: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  fixupCommit: vi.fn<(...args: unknown[]) => Promise<UndoStep | null>>(() => Promise.resolve(null)),
  undoStep: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  stashFiles: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
};
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot()),
  workingStatus: () => Promise.resolve(status),
  workingFileDiff: () => new Promise(() => {}),
  ...api,
  listEditors: () => Promise.resolve([{ id: "zed", name: "Zed" }]),
  listWorktrees: () => Promise.resolve([]),
  listSubmodules: () => Promise.resolve([]),
  lfsInfo: () => Promise.resolve(snapshot().lfs),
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
});

async function openTab() {
  render(<RepoTab initial={{ kind: "open", path: "/code/app" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
}

async function menuOf(title: string) {
  const user = userEvent.setup();
  await openTab();
  await user.click(screen.getByTitle("Show your changes, ready to commit"));
  await screen.findByRole("heading", { name: "Working changes" });
  const row = document.querySelector<HTMLElement>(`.staging .file-row[title="${title}"]`);
  if (!row) throw new Error(`no row for ${title}`);
  await user.pointer({ keys: "[MouseRight]", target: row });
  return user;
}

describe("a changed file's menu", () => {
  it("opens the file in the editor, and shows it in the file manager", async () => {
    const user = await menuOf("art/cover.png");
    await user.click(screen.getByRole("menuitem", { name: "Open in Zed" }));
    expect(api.openInEditor).toHaveBeenCalledWith("/code/app", "art/cover.png", "zed");
  });

  it("has nothing to open for a deleted file", async () => {
    await menuOf("gone.txt");
    expect(screen.getByRole("menuitem", { name: "Open in Zed" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: /^Show in/ })).toBeDisabled();
    expect(screen.queryByRole("menuitem", { name: "Ignore" })).toBeNull();
  });

  it("ignores a new file, or others like it", async () => {
    const user = await menuOf("art/cover.png");
    await user.click(screen.getByRole("menuitem", { name: "Ignore" }));
    expect(await screen.findByRole("menuitem", { name: "This file" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Everything in art/" })).toBeVisible();
    await user.click(screen.getByRole("menuitem", { name: "All .png files" }));
    await waitFor(() => expect(api.ignoreFile).toHaveBeenCalledWith("/code/app", "art/cover.png", "extension"));
    expect(await screen.findByText("Added to .gitignore.")).toBeVisible();
  });

  it("stashes a renamed file by its new name", async () => {
    const user = await menuOf("old.txt → new.txt");
    await user.click(screen.getByRole("menuitem", { name: "Stash this file…" }));
    const dialog = await screen.findByRole("dialog", { name: "Stash new.txt" });
    await user.type(within(dialog).getByRole("textbox"), "later");
    await user.click(within(dialog).getByRole("button", { name: "Stash" }));
    await waitFor(() => expect(api.stashFiles).toHaveBeenCalledWith("/code/app", ["new.txt"], "later"));
  });
});

describe("a commit's menu", () => {
  it("adds what's staged to the commit", async () => {
    const user = userEvent.setup();
    await openTab();
    const row = screen.getAllByText("first").find((el) => el.closest(".graph"));
    if (!row) throw new Error("no row for the commit");
    await user.pointer({ keys: "[MouseRight]", target: row });
    await user.click(screen.getByRole("menuitem", { name: "Add staged changes to this commit" }));
    await waitFor(() => expect(api.fixupCommit).toHaveBeenCalledWith("/code/app", "c1", "main"));
    expect(await screen.findByText(/are now part of “first”/)).toBeVisible();
  });

  it("stops saying so once that's undone", async () => {
    api.fixupCommit.mockResolvedValueOnce({
      kind: "moveHead",
      operation: "rebase",
      branch: "main",
      before: "c1",
      after: "c2",
    });
    const user = userEvent.setup();
    await openTab();
    const row = screen.getAllByText("first").find((el) => el.closest(".graph"));
    if (!row) throw new Error("no row for the commit");
    await user.pointer({ keys: "[MouseRight]", target: row });
    await user.click(screen.getByRole("menuitem", { name: "Add staged changes to this commit" }));
    await screen.findByText(/are now part of “first”/);
    await waitFor(() => expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(api.undoStep).toHaveBeenCalled());
    expect(screen.queryByText(/are now part of “first”/)).toBeNull();
  });
});

describe("who commits here", () => {
  it("shows it by the commit button, and changes it for this repository", async () => {
    const user = userEvent.setup();
    await openTab();
    await user.click(screen.getByTitle("Show your changes, ready to commit"));
    expect(await screen.findByText("As Ana <ana@example.com>")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Change…" }));
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveAttribute("placeholder", "Ana");
    await user.type(screen.getByRole("textbox", { name: "Email" }), "ana@work.example");
    api.setIdentity.mockRejectedValueOnce("could not lock config file");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not lock");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.setIdentity).toHaveBeenLastCalledWith("/code/app", "", "ana@work.example");
  });
});
