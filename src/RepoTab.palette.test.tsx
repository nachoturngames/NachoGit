import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FileHistory, RepoSnapshot, TrackedFiles, WorkingStatus } from "./types";

const snapshot: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c2",
  refs: [
    { name: "refs/heads/main", short: "main", kind: "local", target: "c2" },
    { name: "refs/heads/topic", short: "topic", kind: "local", target: "c2" },
  ],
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
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  operation: null,
};
const fetchAll = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const checkout = vi.fn<(...args: unknown[]) => Promise<null>>(() => Promise.resolve(null));
const fileHistory = vi.fn<(...args: unknown[]) => Promise<FileHistory>>(() =>
  Promise.resolve({ entries: [], truncated: false }),
);
const trackedFiles = vi.fn<(...args: unknown[]) => Promise<TrackedFiles>>(() =>
  Promise.resolve({ files: ["src/deep/Widget.tsx"], truncated: false }),
);
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(clean),
  fetchAll,
  checkout,
  fileHistory,
  trackedFiles,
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

async function openRepo() {
  render(<RepoTab initial={{ kind: "open", path: "/repo" }} active route={() => true} onInfo={() => {}} />);
  await screen.findByRole("button", { name: "Command palette" });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
}

// jsdom's user agent isn't a Mac's, so the shortcut is Ctrl+K.
describe("command palette", () => {
  it("opens with Ctrl+K and runs a command", async () => {
    const user = userEvent.setup();
    await openRepo();
    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "fetch{Enter}");
    await waitFor(() => expect(fetchAll).toHaveBeenCalledWith("/repo"));
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
  });

  it("checks out a branch", async () => {
    const user = userEvent.setup();
    await openRepo();
    await user.click(screen.getByRole("button", { name: "Command palette" }));
    await user.type(await screen.findByRole("combobox"), "topic{Enter}");
    await waitFor(() => expect(checkout).toHaveBeenCalledWith("/repo", { kind: "local", name: "topic" }));
  });

  it("opens a file's history", async () => {
    const user = userEvent.setup();
    await openRepo();
    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByRole("combobox"), "widget");
    await screen.findByRole("option", { name: "src/deep/Widget.tsx" });
    await user.keyboard("{Enter}");
    await waitFor(() => expect(fileHistory).toHaveBeenCalledWith("/repo", "src/deep/Widget.tsx"));
  });

  it("doesn't open over a dialog", async () => {
    const user = userEvent.setup();
    await openRepo();
    await user.click(screen.getByTitle("/repo"));
    await user.click(await screen.findByRole("menuitem", { name: "Clone a repository…" }));
    await screen.findByRole("dialog", { name: "Clone a repository" });
    await user.keyboard("{Control>}k{/Control}");
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
  });
});
