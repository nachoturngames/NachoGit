import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { RefInfo, RepoSnapshot } from "../types";
import { ROW_H } from "../lib/graph";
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
  it("drops the id, then the author, when there's no room for them", () => {
    let resized = () => {};
    const before = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(report: ResizeObserverCallback) {
        resized = () => report([], this);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    renderGraph();
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get");
    const columnsAt = (w: number) => {
      width.mockReturnValue(w);
      act(() => resized());
      return ["Author", "Date", "Commit"].filter((c) => screen.queryByText(c));
    };
    expect(columnsAt(900)).toEqual(["Author", "Date", "Commit"]);
    expect(columnsAt(680)).toEqual(["Author", "Date"]);
    expect(columnsAt(560)).toEqual(["Date"]);
    width.mockRestore();
    globalThis.ResizeObserver = before;
  });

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

describe("CommitGraph's stashes", () => {
  const stash = { name: "stash@{0}", id: "s1", base: "c1", message: "On main: notes" };
  const withStash: RepoSnapshot = {
    ...repo,
    stashes: [stash],
    commits: [{ ...repo.commits[0], id: "s1", summary: stash.message, col: 1, color: 1, stash: true }, ...repo.commits],
  };

  it("have their own menu and no CI mark", async () => {
    const user = userEvent.setup();
    const onStashMenu = vi.fn();
    const onCommitMenu = vi.fn();
    const ci = {
      state: () => "passed",
      want: vi.fn<(id: string) => () => void>(() => () => {}),
      subscribe: () => () => {},
    };
    renderGraph({ repo: withStash, onStashMenu, onCommitMenu, ci: ci as never });
    const row = screen.getByText(stash.message).closest(".commit-row")!;
    expect(row).toHaveTextContent("stash@{0}");
    expect(row.querySelector(".ci-cell")).toBeEmptyDOMElement();
    expect(ci.want.mock.calls).toEqual([["c1"]]);
    await user.pointer({ keys: "[MouseRight]", target: row });
    expect(onStashMenu).toHaveBeenCalledWith(expect.anything(), stash);
    expect(onCommitMenu).not.toHaveBeenCalled();
  });

  it("have a commit's menu when a branch or tag is on them", async () => {
    const user = userEvent.setup();
    const onStashMenu = vi.fn();
    const onCommitMenu = vi.fn();
    const commits = withStash.commits.map((c) => ({ ...c, stash: undefined }));
    renderGraph({ repo: { ...withStash, commits }, onStashMenu, onCommitMenu });
    await user.pointer({ keys: "[MouseRight]", target: screen.getByText(stash.message) });
    expect(onCommitMenu).toHaveBeenCalledWith(expect.anything(), 0);
    expect(onStashMenu).not.toHaveBeenCalled();
  });
});

describe("CommitGraph's scroll position", () => {
  const rows = (...ids: string[]): RepoSnapshot => ({
    ...repo,
    refs: [],
    commits: ids.map((id) => ({ ...repo.commits[0], id, summary: id })),
  });
  const history = Array.from({ length: 60 }, (_, i) => `c${i}`);
  const props = {
    wip: null,
    selected: -1,
    scrollRequest: null,
    onSelect: vi.fn(),
    onCheckoutRef: vi.fn(),
    onRefMenu: vi.fn(),
    onCommitMenu: vi.fn(),
  };

  /** Shows `before` scrolled to row `top`, then `after`; `clampTo` is where the browser put it meanwhile. */
  function refresh(before: string[], top: number, after: string[], clampTo?: number) {
    const { container, rerender } = render(<CommitGraph repo={rows(...before)} {...props} />);
    const el = container.querySelector(".graph-body")!.parentElement!;
    el.scrollTop = top * ROW_H;
    fireEvent.scroll(el);
    if (clampTo !== undefined) el.scrollTop = clampTo * ROW_H;
    rerender(<CommitGraph repo={rows(...after)} {...props} />);
    return el.scrollTop / ROW_H;
  }

  it("stays with the commits being read when new ones come in above", () => {
    expect(refresh(history, 40, ["n1", "n2", ...history])).toBe(42);
  });

  it("stays with the top commit when the ones below it move above it", () => {
    const after = [...history.slice(0, 40), "c41", "new", "c40", ...history.slice(42)];
    expect(refresh(history, 40, after)).toBe(42);
  });

  it("counts removed rows once when the browser has scrolled up for them already", () => {
    expect(refresh(history, 50, history.slice(10), 45)).toBe(40);
  });
});
