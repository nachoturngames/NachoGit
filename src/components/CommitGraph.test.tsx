import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { RefInfo, RepoSnapshot } from "../types";
import { CommitGraph } from "./CommitGraph";

beforeAll(() => {
  // jsdom has neither; the graph only needs them to exist.
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  HTMLCanvasElement.prototype.getContext = () => null;
});

const branch = (short: string): RefInfo => ({ name: `refs/heads/${short}`, short, kind: "local", target: "c1" });

const repo: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c1",
  refs: [branch("main"), branch("fix/crash"), branch("many/branch-01")],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [{ id: "c1", summary: "First", author: "Ada", time: 0, col: 0, color: 0, merge: false }],
  graph: { width: 1, runs: [], bends: [] },
};

function renderGraph(props: Partial<React.ComponentProps<typeof CommitGraph>> = {}) {
  const handlers = { onSelect: vi.fn(), onCheckoutRef: vi.fn(), onRefMenu: vi.fn(), onOpenChanges: vi.fn() };
  render(
    <CommitGraph
      repo={repo}
      wip={null}
      selected={-1}
      scrollRequest={null}
      onCommitMenu={vi.fn()}
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe("CommitGraph", () => {
  it("lists the refs a commit's badges have no room for", async () => {
    const user = userEvent.setup();
    const { onRefMenu, onCheckoutRef } = renderGraph();
    await user.click(screen.getByRole("button", { name: "Show 2 more branches and tags" }));
    const list = screen.getByRole("menu");
    const items = within(list).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["fix/crash", "many/branch-01"]);

    await user.click(items[0]);
    expect(onRefMenu).toHaveBeenCalledWith(expect.anything(), repo.refs[1]);
    expect(screen.queryByRole("menu")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Show 2 more branches and tags" }));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onCheckoutRef).not.toHaveBeenCalled();
  });

  it("opens the working changes from the WIP row", async () => {
    const user = userEvent.setup();
    const { onSelect, onOpenChanges } = renderGraph({ wip: { added: 1, modified: 2, deleted: 0 } });
    await user.click(screen.getByText("Uncommitted changes"));
    expect(onSelect).toHaveBeenCalledWith(0);
    expect(onOpenChanges).toHaveBeenCalledOnce();
    expect(screen.getByText("Review and commit")).toBeInTheDocument();
  });
});
