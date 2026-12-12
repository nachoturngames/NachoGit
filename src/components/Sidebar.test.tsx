import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { RefInfo, RepoSnapshot } from "../types";
import { Sidebar } from "./Sidebar";

const stash = { name: "stash@{0}", id: "s1", message: "On main: half-done notes" };
const repo: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "abc",
  refs: [],
  stashes: [stash],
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
