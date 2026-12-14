import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { NewWorktree, RepoSnapshot, WorktreeInfo } from "../types";

const pickWorktreeFolder = vi.fn<(start: string | null) => Promise<string | null>>(() => Promise.resolve("/elsewhere"));
vi.mock("../api", () => ({ pickWorktreeFolder }));
const { WorktreeDialog } = await import("./WorktreeDialog");

const main: WorktreeInfo = {
  path: "/code/app",
  head: "c1",
  branch: "main",
  main: true,
  bare: false,
  current: true,
  locked: null,
  prunable: null,
};
const repo: RepoSnapshot = {
  path: "/code/app",
  name: "app",
  headBranch: "main",
  headId: "c1",
  refs: [
    { name: "refs/heads/main", short: "main", kind: "local", target: "c1" },
    { name: "refs/heads/free", short: "free", kind: "local", target: "c1" },
  ],
  stashes: [],
  lfs: { patterns: [], state: "unused" },
  submodules: [],
  worktrees: [main],
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};

function renderDialog(
  initial = {},
  onCreate = vi.fn<(job: NewWorktree) => Promise<string | void>>(() => Promise.resolve()),
) {
  const onClose = vi.fn();
  render(<WorktreeDialog repo={repo} initial={initial} onCreate={onCreate} onClose={onClose} />);
  return { onCreate, onClose, create: screen.getByRole("button", { name: "Create" }) };
}

describe("WorktreeDialog", () => {
  it("makes a new branch next to the repository, naming the folder after it", async () => {
    const user = userEvent.setup();
    const { onCreate, onClose, create } = renderDialog();
    expect(create).toBeDisabled();
    await user.type(screen.getByRole("combobox", { name: "Branch" }), "feature/login");
    expect(screen.getByText(/Creates branch/)).toHaveTextContent("Creates branch feature/login at main");
    expect(screen.getByRole("textbox", { name: "Folder name" })).toHaveValue("app-feature-login");
    expect(screen.getByText("/code/app-feature-login")).toBeInTheDocument();
    await user.click(create);
    expect(onCreate).toHaveBeenCalledWith({
      parent: "/code",
      name: "app-feature-login",
      branch: "feature/login",
      create: true,
      start: null,
      open: true,
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("checks out an existing branch, ignoring the start point, in a folder picked", async () => {
    const user = userEvent.setup();
    const { onCreate, create } = renderDialog({ start: { rev: "abc123", label: "abc123" } });
    await user.type(screen.getByRole("combobox", { name: "Branch" }), "free");
    expect(screen.getByText(/Checks out the existing branch/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Browse…" }));
    expect(pickWorktreeFolder).toHaveBeenCalledWith("/code");
    await user.clear(screen.getByRole("textbox", { name: "Folder name" }));
    await user.type(screen.getByRole("textbox", { name: "Folder name" }), "mine");
    await user.click(screen.getByRole("checkbox", { name: "Open it in a new tab" }));
    await user.click(create);
    expect(onCreate).toHaveBeenCalledWith({
      parent: "/elsewhere",
      name: "mine",
      branch: "free",
      create: false,
      start: null,
      open: false,
    });
  });

  it("starts a new branch where it was asked to", async () => {
    const user = userEvent.setup();
    const { onCreate } = renderDialog({
      branch: "fix",
      start: { rev: "refs/remotes/origin/fix", label: "origin/fix" },
    });
    expect(screen.getByText(/Creates branch/)).toHaveTextContent("Creates branch fix at origin/fix");
    await user.keyboard("{Enter}");
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ branch: "fix", start: "refs/remotes/origin/fix" }));
  });

  it("won't check out a branch that's checked out already", async () => {
    const user = userEvent.setup();
    const { create } = renderDialog();
    await user.type(screen.getByRole("combobox", { name: "Branch" }), "main");
    expect(screen.getByText(/already checked out in/)).toBeInTheDocument();
    expect(create).toBeDisabled();
  });

  it("stays open with git's error", async () => {
    const user = userEvent.setup();
    const { onClose, create } = renderDialog(
      { branch: "x" },
      vi.fn<(job: NewWorktree) => Promise<string | void>>(() => Promise.resolve("fatal: something")),
    );
    await user.click(create);
    expect(screen.getByRole("alert")).toHaveTextContent("fatal: something");
    expect(onClose).not.toHaveBeenCalled();
  });
});
