import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { CheckedOutPull, PullDraft, PullRequest, PullRequests, RepoSnapshot, WorkingStatus } from "./types";

const snapshot: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "fix",
  headId: "c1",
  refs: [{ name: "refs/heads/fix", short: "fix", kind: "local", target: "c1", upstream: null }],
  stashes: [],
  remotes: [{ name: "origin", url: "https://github.com/team/repo", pushUrl: null }],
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
  headBranch: "fix",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation: null,
};
const theirs: PullRequest = {
  kind: "github",
  project: "github.com/team/repo",
  number: 12,
  title: "Their change",
  url: "https://github.com/team/repo/pull/12",
  draft: false,
  author: "grace",
  branch: "change",
  base: "main",
  head: "c9",
  source: "grace/repo",
  fork: true,
  remote: null,
  updated: "2026-01-01T00:00:00Z",
};
const draft: PullDraft = {
  kind: "github",
  branch: "fix",
  targets: [{ project: "github.com/team/repo", bases: ["main"], base: "main", from: "fix", browserOnly: false }],
  title: "Fix it",
  body: "",
  push: null,
};
const pullRequests = vi.fn((): Promise<PullRequests> =>
  Promise.resolve({ kind: "github", signIn: null, list: [theirs], more: false, retryIn: null }),
);
const checkoutPull = vi.fn<(path: string, pull: PullRequest) => Promise<CheckedOutPull>>(() =>
  Promise.resolve({
    branch: "change",
    update: { kind: "up-to-date" },
    step: null,
    from: "refs/remotes/grace/change",
    added: "grace",
  }),
);
const pullDraft = vi.fn<(path: string, branch: string) => Promise<PullDraft>>(() => Promise.resolve(draft));
const createPull = vi.fn<(...args: unknown[]) => Promise<PullRequest>>(() =>
  Promise.resolve({ ...theirs, number: 13, url: "https://github.com/team/repo/pull/13" }),
);
const pullPage = vi.fn<(...args: unknown[]) => Promise<string>>(() => Promise.resolve("https://github.com/form"));
const openUrl = vi.fn<(url: string) => Promise<void>>(() => Promise.resolve());
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("./api", async () => ({
  ...(await import("./test/liveApi")).liveApi,
  INTERNAL_ERROR: "NachoGit hit an internal error",
  STALE_UNDO: "The repository has changed since",
  openRepo: () => Promise.resolve(snapshot),
  workingStatus: () => Promise.resolve(clean),
  pullRequests,
  checkoutPull,
  pullDraft,
  createPull,
  pullPage,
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
  await screen.findByRole("button", { name: /^Their change/ });
  await waitFor(() => expect(document.querySelector(".loading-overlay")).toBeNull());
  return user;
}

it("checks out one from a fork, and says which remote it's from", async () => {
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: /^Their change/ }));
  await user.click(screen.getByRole("menuitem", { name: "Check out change" }));
  expect(checkoutPull).toHaveBeenCalledWith("/repo", theirs);
  expect(await screen.findByText(/which is now the remote grace/)).toBeInTheDocument();
});

it("opens one in the browser", async () => {
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: /^Their change/ }));
  expect(screen.getByRole("menuitem", { name: "Show in the graph" })).toBeDisabled();
  await user.click(screen.getByRole("menuitem", { name: "Open #12 on GitHub" }));
  expect(openUrl).toHaveBeenCalledWith(theirs.url);
});

it("creates one from a branch's menu, then offers to open it", async () => {
  const user = await openTab();
  await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^fix/ }) });
  await user.click(screen.getByRole("menuitem", { name: "Create pull request…" }));
  expect(pullDraft).toHaveBeenCalledWith("/repo", "fix");
  await user.click(await screen.findByRole("button", { name: "Create" }));
  const made = { target: "github.com/team/repo", title: "Fix it", body: "", base: "main", draft: false };
  expect(createPull).toHaveBeenCalledWith("/repo", "fix", made);
  expect(await screen.findByText("Created pull request #13.")).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(pullRequests).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole("button", { name: "Open on GitHub" }));
  expect(openUrl).toHaveBeenCalledWith("https://github.com/team/repo/pull/13");
});

it("goes on in the browser with the branch pushed", async () => {
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: "Create pull request…" }));
  await user.click(await screen.findByRole("button", { name: "Write it on GitHub instead" }));
  expect(pullPage).toHaveBeenCalledWith("/repo", "fix", "github.com/team/repo", "main");
  await waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://github.com/form"));
});

it("opens the one asked for last, whichever is ready first", async () => {
  const user = await openTab();
  let slow: (pull: PullDraft) => void = () => {};
  pullDraft.mockReturnValueOnce(new Promise((resolve) => (slow = resolve)));
  const button = screen.getByRole("button", { name: "Create pull request…" });
  await user.click(button);
  await user.click(button);
  await screen.findByRole("dialog");
  await act(async () => slow({ ...draft, title: "An older one" }));
  expect(screen.getByRole("textbox", { name: "Title" })).toHaveValue("Fix it");
});
