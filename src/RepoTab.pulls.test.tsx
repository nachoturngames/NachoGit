import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type {
  CheckedOutPull,
  CiJobs,
  Comparison,
  MergedPull,
  PullDetails,
  PullDraft,
  PullRequest,
  PullRequests,
  RepoSnapshot,
  WorkingStatus,
} from "./types";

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
const details: PullDetails = {
  base: "main",
  state: "open",
  body: "<!-- hidden -->Why it's needed",
  head: "c9",
  baseId: "c1",
  reviews: [{ author: "bo", approved: true }],
  comments: [{ author: "bo", body: "Looks good", at: "2026-01-01T00:00:00Z" }],
  moreComments: false,
  mine: false,
  canApprove: true,
  canRequestChanges: true,
  canMerge: true,
  readiness: { kind: "ready", but: null },
  methods: ["squash", "merge"],
  deleteBranch: false,
};
const comparison: Comparison = {
  from: "c1",
  to: "c9",
  unrelated: false,
  shallow: false,
  commits: [{ id: "c9", summary: "Change it", author: "grace", time: 0 }],
  ahead: 1,
  behind: 0,
  files: [{ path: "a.txt", oldPath: null, status: "modified" }],
};
const pullDetails = vi.fn((): Promise<PullDetails> => Promise.resolve(details));
const fetchPull = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const reviewPull = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const mergePull = vi.fn<(...args: unknown[]) => Promise<MergedPull>>(() =>
  Promise.resolve({ done: true, branchKept: null }),
);
const compare = vi.fn(() => Promise.resolve(comparison));
const ciJobs = vi.fn<(...args: unknown[]) => Promise<CiJobs | null>>(() => Promise.resolve(null));
const fetchAll = vi.fn(() => Promise.resolve());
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
  pullDetails,
  fetchPull,
  reviewPull,
  mergePull,
  fetchAll,
  compare,
  ciJobs,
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

async function openReview() {
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: /^Their change/ }));
  await user.click(screen.getByRole("menuitem", { name: "Review #12" }));
  await screen.findByText("a.txt");
  return user;
}

it("shows one and approves the commit that was looked at", async () => {
  const user = await openReview();
  expect(fetchPull).toHaveBeenCalledWith("/repo", theirs, "c1", "c9");
  expect(screen.getByText("Why it's needed")).toBeInTheDocument();
  expect(screen.getByText("Approved by bo")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Request changes" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Approve" }));
  expect(reviewPull).toHaveBeenCalledWith("/repo", theirs, { head: "c9", base: "main", verdict: "approve", body: "" });
});

it("keeps what was written if it couldn't be sent", async () => {
  reviewPull.mockRejectedValueOnce("github.com says: no");
  const user = await openReview();
  await user.type(screen.getByRole("textbox", { name: "Comment" }), "Hm");
  await user.click(screen.getByRole("button", { name: "Comment" }));
  expect(await screen.findByText("github.com says: no")).toBeInTheDocument();
  expect(screen.getByRole("textbox", { name: "Comment" })).toHaveValue("Hm");
});

it("merges one after asking, then fetches", async () => {
  const user = await openReview();
  await user.selectOptions(screen.getByRole("combobox", { name: "How to merge" }), "merge");
  await user.click(screen.getByRole("button", { name: "Merge…" }));
  expect(mergePull).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox", { name: "Delete change on GitHub after" }));
  await user.click(screen.getByRole("button", { name: "Merge" }));
  expect(mergePull).toHaveBeenCalledWith("/repo", theirs, {
    head: "c9",
    base: "main",
    method: "merge",
    deleteBranch: true,
  });
  expect(await screen.findByText("Merged #12 into main.")).toBeInTheDocument();
  await waitFor(() => expect(fetchAll).toHaveBeenCalled());
});

it("shows it as it is now when a merge is refused", async () => {
  const user = await openReview();
  mergePull.mockRejectedValueOnce("There are newer commits in it than the ones you looked at.");
  pullDetails.mockResolvedValueOnce({ ...details, body: "Newer" });
  await user.click(screen.getByRole("button", { name: "Merge…" }));
  await user.click(screen.getByRole("button", { name: "Merge" }));
  expect(await screen.findByText(/^Couldn't merge #12\. There are newer commits/)).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(await screen.findByText("Newer")).toBeInTheDocument();
  expect(fetchAll).not.toHaveBeenCalled();
});

it("cuts a long comment short until asked for all of it", async () => {
  const body = Array.from({ length: 30 }, (_, i) => `- **line ${i}**`).join("\n");
  pullDetails.mockResolvedValueOnce({ ...details, comments: [{ ...details.comments[0], body }] });
  const user = await openReview();
  expect(screen.getByText(/- line 0/)).toBeInTheDocument();
  expect(screen.queryByText(/line 29/)).toBeNull();
  await user.click(screen.getByRole("button", { name: "Show more" }));
  expect(screen.getByText(/line 29/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Show less" }));
  expect(screen.queryByText(/line 29/)).toBeNull();
});

it("can't approve or merge before its changes are there to see", async () => {
  fetchPull.mockReturnValueOnce(new Promise(() => {}));
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: /^Their change/ }));
  await user.click(screen.getByRole("menuitem", { name: "Review #12" }));
  expect(await screen.findByRole("button", { name: "Approve" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Merge…" })).toBeDisabled();
});

it("says which branch it goes into now, and merges into that", async () => {
  pullDetails.mockResolvedValue({ ...details, base: "release" });
  const user = await openReview();
  expect(screen.getByText("release")).toBeInTheDocument();
  expect(ciJobs).toHaveBeenCalledWith("/repo", "c9", { ...theirs, base: "release" });
  await user.click(screen.getByRole("button", { name: "Merge…" }));
  expect(screen.getByRole("dialog", { name: "Merge #12 into release?" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Merge" }));
  expect(mergePull).toHaveBeenCalledWith(
    "/repo",
    { ...theirs, base: "release" },
    expect.objectContaining({ base: "release" }),
  );
  pullDetails.mockResolvedValue(details);
});

it("can't approve or merge changes it couldn't get, but can try again", async () => {
  fetchPull.mockRejectedValueOnce("no connection");
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: /^Their change/ }));
  await user.click(screen.getByRole("menuitem", { name: "Review #12" }));
  await screen.findByText(/no connection/);
  expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Merge…" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Get them again" }));
  await screen.findByText("a.txt");
  expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();
});

it("doesn't show changes it can't tell in a shallow clone", async () => {
  compare.mockResolvedValueOnce({ ...comparison, unrelated: true, shallow: true });
  const user = await openTab();
  await user.click(screen.getByRole("button", { name: /^Their change/ }));
  await user.click(screen.getByRole("menuitem", { name: "Review #12" }));
  expect(await screen.findByText(/doesn't have enough history/)).toBeInTheDocument();
  expect(screen.queryByText("a.txt")).toBeNull();
  expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
});
