import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, WorkingStatus } from "../types";
import { StatusBar } from "./StatusBar";

const repo: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "abc",
  refs: [],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};

function status(files: Partial<Pick<WorkingStatus, "staged" | "unstaged">>): WorkingStatus {
  return {
    staged: [],
    unstaged: [],
    conflicted: [],
    headId: "abc",
    headBranch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
    ...files,
  };
}

const quiet = { repo, lastFetch: null, fetchProblem: null, onShowChanges: vi.fn(), onFetchMenu: vi.fn() };

describe("StatusBar changes", () => {
  it("shows the working changes when their counts are clicked", async () => {
    const user = userEvent.setup();
    const onShowChanges = vi.fn();
    const file = { path: "a.txt", oldPath: null, status: "modified" as const };
    render(<StatusBar {...quiet} status={status({ unstaged: [file] })} onShowChanges={onShowChanges} />);
    await user.click(screen.getByRole("button", { name: "1 unstaged · 0 staged" }));
    expect(onShowChanges).toHaveBeenCalledOnce();
  });

  it("says there's nothing to show when the tree is clean", () => {
    render(<StatusBar {...quiet} status={status({})} />);
    expect(screen.getByText("No changes")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /staged/ })).toBeNull();
  });
});

describe("StatusBar fetching", () => {
  it("opens the fetch menu", async () => {
    const user = userEvent.setup();
    const onFetchMenu = vi.fn();
    render(<StatusBar {...quiet} status={status({})} lastFetch={Date.now()} onFetchMenu={onFetchMenu} />);
    await user.click(screen.getByRole("button", { name: "Fetched now" }));
    expect(onFetchMenu).toHaveBeenCalledOnce();
  });

  it("hints at a background fetch that failed, with the reason in its tooltip", () => {
    render(<StatusBar {...quiet} status={status({})} fetchProblem="could not resolve host" />);
    const button = screen.getByRole("button", { name: /Couldn't fetch/ });
    expect(button).toHaveAttribute("title", expect.stringContaining("could not resolve host"));
  });
});

describe("StatusBar in a clone of the latest commits", () => {
  it("offers to get the rest, and only there", async () => {
    const user = userEvent.setup();
    const onDeepen = vi.fn();
    const { rerender } = render(<StatusBar {...quiet} status={status({})} onDeepen={onDeepen} />);
    expect(screen.queryByRole("button", { name: /Get the rest/ })).toBeNull();
    rerender(<StatusBar {...quiet} repo={{ ...repo, shallow: true }} status={status({})} onDeepen={onDeepen} />);
    await user.click(screen.getByRole("button", { name: /Get the rest/ }));
    expect(onDeepen).toHaveBeenCalledOnce();
  });
});
