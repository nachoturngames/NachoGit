import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { RepoSnapshot } from "../types";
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
