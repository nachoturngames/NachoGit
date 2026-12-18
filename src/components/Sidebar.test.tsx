import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { PullRequest, PullRequests, RefInfo, RepoSnapshot, SubmoduleInfo, WorktreeInfo } from "../types";
import { Sidebar } from "./Sidebar";

const stash = { name: "stash@{0}", id: "s1", base: "abc", message: "On main: half-done notes" };
const repo: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "abc",
  refs: [],
  stashes: [stash],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};

function renderSidebar() {
  const onStashMenu = vi.fn();
  render(
    <Sidebar
      repo={repo}
      headBranch="main"
      ahead={0}
      onJump={vi.fn()}
      onCheckout={vi.fn()}
      onRefMenu={vi.fn()}
      onStashMenu={onStashMenu}
    />,
  );
  return { onStashMenu, item: screen.getByRole("button", { name: stash.message }) };
}

describe("Sidebar stashes", () => {
  it("opens the stash's menu on click", async () => {
    const user = userEvent.setup();
    const { onStashMenu, item } = renderSidebar();
    expect(item).toBeEnabled();
    await user.click(item);
    expect(onStashMenu).toHaveBeenCalledWith(expect.anything(), stash);
  });

  it("opens the stash's menu on right-click", async () => {
    const user = userEvent.setup();
    const { onStashMenu, item } = renderSidebar();
    await user.pointer({ keys: "[MouseRight]", target: item });
    expect(onStashMenu).toHaveBeenCalledWith(expect.anything(), stash);
  });
});

const ref = (kind: RefInfo["kind"], short: string, target = "abc"): RefInfo => ({
  name: kind === "local" ? `refs/heads/${short}` : kind === "remote" ? `refs/remotes/${short}` : `refs/tags/${short}`,
  short,
  kind,
  target,
});

function renderBranches(props: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  const refs = [
    ref("local", "main"),
    ref("local", "feature/login"),
    ref("local", "feature/deep/nested"),
    ref("local", "many/branch-01"),
    ref("local", "many/branch-02"),
    ref("remote", "origin/many/branch-01"),
  ];
  render(
    <Sidebar
      repo={{ ...repo, refs }}
      headBranch="feature/login"
      ahead={0}
      onJump={vi.fn()}
      onCheckout={vi.fn()}
      onRefMenu={vi.fn()}
      onStashMenu={vi.fn()}
      {...props}
    />,
  );
}

describe("Sidebar branch folders", () => {
  it("groups branches by folder, opening only the one with the checked-out branch", () => {
    renderBranches();
    expect(screen.getByRole("button", { name: /^feature/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "login" })).toBeInTheDocument();
    const many = screen.getAllByRole("button", { name: /^many/ });
    expect(many.map((b) => b.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
    expect(screen.queryByRole("button", { name: "branch-02" })).toBeNull();
  });

  it("opens and closes a folder on click", async () => {
    const user = userEvent.setup();
    renderBranches();
    const [localMany] = screen.getAllByRole("button", { name: /^many/ });
    await user.click(localMany);
    expect(screen.getByRole("button", { name: "branch-02" })).toBeInTheDocument();
    await user.click(localMany);
    expect(screen.queryByRole("button", { name: "branch-02" })).toBeNull();
  });

  it("opens every folder while filtering", async () => {
    const user = userEvent.setup();
    renderBranches();
    await user.type(screen.getByPlaceholderText("Filter"), "branch-02");
    expect(screen.getByRole("button", { name: "branch-02" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "login" })).toBeNull();
  });

  it("offers New branch and Stash changes on the section headers", async () => {
    const user = userEvent.setup();
    const onNewBranch = vi.fn();
    const onStash = vi.fn();
    renderBranches({ onNewBranch, onStash });
    await user.click(screen.getByRole("button", { name: "New branch…" }));
    await user.click(screen.getByRole("button", { name: "Stash changes…" }));
    expect(onNewBranch).toHaveBeenCalledOnce();
    expect(onStash).toHaveBeenCalledOnce();
  });

  it("disables the stash button when there's nothing to stash", () => {
    renderBranches({ onNewBranch: vi.fn() });
    expect(screen.getByRole("button", { name: "No changes to stash" })).toBeDisabled();
  });
});

const worktree = (over: Partial<WorktreeInfo>): WorktreeInfo => ({
  path: "/code/repo",
  head: "abc",
  branch: "main",
  main: true,
  bare: false,
  current: true,
  locked: null,
  prunable: null,
  ...over,
});

describe("Sidebar worktrees", () => {
  const worktrees = [
    worktree({}),
    worktree({ path: "/code/repo-topic", head: "def", branch: "topic", main: false, current: false }),
    worktree({ path: "/code/repo-gone", branch: "gone", main: false, current: false, prunable: "folder missing" }),
  ];

  function renderWorktrees(props: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
    const handlers = { onJump: vi.fn(), onOpenWorktree: vi.fn(), onWorktreeMenu: vi.fn(), onCheckout: vi.fn() };
    render(
      <Sidebar
        repo={{ ...repo, refs: [ref("local", "main"), ref("local", "topic", "def")], worktrees }}
        headBranch="main"
        ahead={0}
        onRefMenu={vi.fn()}
        onStashMenu={vi.fn()}
        {...handlers}
        {...props}
      />,
    );
    return handlers;
  }

  it("lists every worktree with what it has checked out", () => {
    renderWorktrees();
    expect(screen.getByRole("button", { name: /Worktrees/ })).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: /^repo-topic/ })).toHaveTextContent("topic");
    expect(screen.getByRole("button", { name: /^repo-gone/ })).toHaveTextContent("missing");
    // The one open here is marked.
    expect(screen.getByRole("button", { name: /^repomain$/ })).toHaveClass("active");
  });

  it("jumps on click, opens on double-click and shows its menu on right-click", async () => {
    const user = userEvent.setup();
    const h = renderWorktrees();
    const topic = screen.getByRole("button", { name: /^repo-topic/ });
    await user.dblClick(topic);
    expect(h.onJump).toHaveBeenCalledWith("def");
    expect(h.onOpenWorktree).toHaveBeenCalledWith(worktrees[1]);
    await user.pointer({ keys: "[MouseRight]", target: topic });
    expect(h.onWorktreeMenu).toHaveBeenCalledWith(expect.anything(), worktrees[1]);
    // A missing one, or the one open here, doesn't open.
    h.onOpenWorktree.mockClear();
    await user.dblClick(screen.getByRole("button", { name: /^repo-gone/ }));
    await user.dblClick(screen.getByRole("button", { name: /^repomain$/ }));
    expect(h.onOpenWorktree).not.toHaveBeenCalled();
  });

  it("opens a branch's worktree on double-click rather than checking it out", async () => {
    const user = userEvent.setup();
    const h = renderWorktrees();
    const branch = screen.getByRole("button", { name: /^topicrepo-topic/ });
    expect(branch).toHaveAttribute("title", expect.stringContaining("checked out in /code/repo-topic"));
    await user.dblClick(branch);
    expect(h.onOpenWorktree).toHaveBeenCalledWith(worktrees[1]);
    expect(h.onCheckout).not.toHaveBeenCalled();
  });

  it("starts closed with only the main worktree, and offers New worktree", async () => {
    const user = userEvent.setup();
    const onNewWorktree = vi.fn();
    renderWorktrees({ repo: { ...repo, worktrees: [worktrees[0]] }, onNewWorktree });
    expect(screen.getByRole("button", { name: /Worktrees/ })).toHaveAttribute("aria-expanded", "false");
    await user.click(screen.getByRole("button", { name: "New worktree…" }));
    expect(onNewWorktree).toHaveBeenCalledOnce();
  });
});

describe("Sidebar submodules", () => {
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

  it("lists submodules with their state and opens a menu on click", async () => {
    const user = userEvent.setup();
    const submodules = [sub({}), sub({ path: "vendor/fonts", state: "notSetUp", checkedOut: null })];
    const onSubmoduleMenu = vi.fn();
    const onAddSubmodule = vi.fn();
    render(
      <Sidebar
        repo={{ ...repo, submodules }}
        headBranch="main"
        ahead={0}
        onJump={vi.fn()}
        onCheckout={vi.fn()}
        onRefMenu={vi.fn()}
        onStashMenu={vi.fn()}
        onSubmoduleMenu={onSubmoduleMenu}
        onAddSubmodule={onAddSubmodule}
      />,
    );
    const lib = screen.getByRole("button", { name: /^vendor\/lib/ });
    expect(lib).toHaveTextContent("aaaaaaa");
    const fonts = screen.getByRole("button", { name: /^vendor\/fonts/ });
    expect(fonts).toHaveTextContent("not set up");
    expect(fonts).toHaveClass("faded");
    await user.click(lib);
    expect(onSubmoduleMenu).toHaveBeenCalledWith(expect.anything(), submodules[0]);
    await user.click(screen.getByRole("button", { name: "Add submodule…" }));
    expect(onAddSubmodule).toHaveBeenCalledOnce();
  });

  it("starts closed when there are none", () => {
    renderBranches();
    expect(screen.getByRole("button", { name: /Submodules/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: "Add submodule…" })).toBeDisabled();
  });
});

describe("Sidebar remotes", () => {
  const origin = { name: "origin", url: "https://me:secret@example.com/a.git", pushUrl: null };

  it("lists a remote without branches, and opens a remote's menu on right-click", async () => {
    const user = userEvent.setup();
    const onRemoteMenu = vi.fn();
    const onAddRemote = vi.fn();
    render(
      <Sidebar
        repo={{
          ...repo,
          refs: [ref("remote", "gone/main")],
          remotes: [origin, { name: "fork", url: null, pushUrl: null }],
        }}
        headBranch="main"
        ahead={0}
        onJump={vi.fn()}
        onCheckout={vi.fn()}
        onRefMenu={vi.fn()}
        onStashMenu={vi.fn()}
        onRemoteMenu={onRemoteMenu}
        onAddRemote={onAddRemote}
      />,
    );
    const head = screen.getByRole("button", { name: /^.origin0$/ });
    expect(head).toHaveAttribute("title", "https://***@example.com/a.git");
    await user.pointer({ keys: "[MouseRight]", target: head });
    expect(onRemoteMenu).toHaveBeenCalledWith(expect.anything(), origin);
    // Left from a remote that's gone, so there's nothing to change.
    await user.pointer({ keys: "[MouseRight]", target: screen.getByRole("button", { name: /^.gone1$/ }) });
    expect(onRemoteMenu).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Add remote…" }));
    expect(onAddRemote).toHaveBeenCalled();
  });
});

describe("Sidebar pull requests", () => {
  const pull = (number: number, rest: Partial<PullRequest> = {}): PullRequest => ({
    kind: "github",
    project: "github.com/team/repo",
    number,
    title: `Change ${number}`,
    url: `https://github.com/team/repo/pull/${number}`,
    draft: false,
    author: "ada",
    branch: "many/branch-01",
    base: "main",
    head: null,
    source: "team/repo",
    fork: false,
    remote: "origin",
    updated: "2026-01-01T00:00:00Z",
    ...rest,
  });
  const answer = (rest: Partial<PullRequests> = {}): PullRequests => ({
    kind: "github",
    signIn: null,
    list: [],
    more: false,
    retryIn: null,
    ...rest,
  });

  it("lists them, and marks the branches that have one", async () => {
    const user = userEvent.setup();
    const onPullMenu = vi.fn();
    const theirs = pull(13, { fork: true, source: "grace/repo", remote: null });
    renderBranches({ pulls: answer({ list: [pull(12), theirs], more: true }), onPullMenu, onNewPull: vi.fn() });
    const row = screen.getByRole("button", { name: /^Change 13/ });
    expect(row).toHaveAttribute("title", expect.stringContaining("grace/repo:many/branch-01 → main"));
    await user.click(row);
    expect(onPullMenu).toHaveBeenCalledWith(expect.anything(), theirs);
    expect(screen.getByText("Only the 2 updated last are listed")).toBeInTheDocument();
    // The remote branch's folder is closed, so open all there are.
    for (const folder of screen.getAllByRole("button", { name: /^many/ })) await user.click(folder);
    expect(screen.getAllByTitle("#12 Change 12")).toHaveLength(1);
    expect(screen.queryByTitle("#13 Change 13")).not.toBeInTheDocument();
  });

  it("calls them merge requests on GitLab", () => {
    renderBranches({ pulls: answer({ kind: "gitlab" }), noNewPull: "Not now" });
    expect(screen.getByRole("button", { name: /^.?Merge requests/ })).toBeInTheDocument();
    expect(screen.getByText("None open")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not now" })).toBeDisabled();
  });

  it("offers to sign in until that's hidden, and says nothing without a forge", async () => {
    const user = userEvent.setup();
    localStorage.clear();
    const onSignIn = vi.fn();
    renderBranches({ pulls: answer({ kind: null, signIn: "github" }), onSignIn });
    await user.click(screen.getByRole("button", { name: "Sign in to GitHub" }));
    expect(onSignIn).toHaveBeenCalledWith("github");
    await user.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByText(/Pull requests/)).not.toBeInTheDocument();
    localStorage.clear();
  });
});

describe("Sidebar issues", () => {
  const issue = (number: number, mine: boolean): import("../types").Issue => ({
    kind: "github",
    project: "github.com/team/repo",
    number,
    title: `Issue ${number}`,
    url: `https://github.com/team/repo/issues/${number}`,
    author: "octo",
    mine,
    labels: ["bug"],
    updated: "2026-12-01T00:00:00Z",
  });

  it("lists them, marks the ones assigned to you, and opens one's menu", async () => {
    const user = userEvent.setup();
    const onIssueMenu = vi.fn();
    renderBranches({
      issues: { kind: "github", signIn: null, list: [issue(3, true), issue(9, false)], more: false, retryIn: null },
      onIssueMenu,
    });
    expect(screen.getByText("#3 · you")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Issue 9/ }));
    expect(onIssueMenu).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ number: 9 }));
  });

  it("isn't there without a forge to ask", () => {
    renderBranches({ issues: { kind: null, signIn: null, list: [], more: false, retryIn: null } });
    expect(screen.queryByText("Issues")).toBeNull();
  });
});
