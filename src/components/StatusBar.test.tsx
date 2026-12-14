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

describe("StatusBar changes", () => {
  it("shows the working changes when their counts are clicked", async () => {
    const user = userEvent.setup();
    const onShowChanges = vi.fn();
    const file = { path: "a.txt", oldPath: null, status: "modified" as const };
    render(
      <StatusBar repo={repo} status={status({ unstaged: [file] })} lastFetch={null} onShowChanges={onShowChanges} />,
    );
    await user.click(screen.getByRole("button", { name: "1 unstaged · 0 staged" }));
    expect(onShowChanges).toHaveBeenCalledOnce();
  });

  it("says there's nothing to show when the tree is clean", () => {
    render(<StatusBar repo={repo} status={status({})} lastFetch={null} onShowChanges={vi.fn()} />);
    expect(screen.getByText("No changes")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
