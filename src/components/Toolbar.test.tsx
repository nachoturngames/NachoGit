import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, UndoStep, WorkingStatus } from "../types";
import type { MenuItem } from "./ContextMenu";
import { Toolbar, type CommitSearch } from "./Toolbar";

const repo: RepoSnapshot = {
  path: "/code/nachogit",
  name: "nachogit",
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

function renderToolbar(search: Partial<CommitSearch> = {}) {
  const props = {
    status: null,
    busy: null,
    opening: false,
    pullMode: "default" as const,
    recent: [],
    nextUndo: null,
    nextRedo: null,
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onOpen: vi.fn(),
    onOpenPath: vi.fn(),
    onClone: vi.fn(),
    onRefresh: vi.fn(),
    onCheckoutBranch: vi.fn(),
    onPull: vi.fn(),
    onPullModeChange: vi.fn(),
    onFetch: vi.fn(),
    onPush: vi.fn(),
    onBranch: vi.fn(),
    onStash: vi.fn(),
    onApplyStash: vi.fn(),
    onMenu: vi.fn(),
    onPalette: vi.fn(),
  };
  const onQuery = vi.fn();
  const onStep = vi.fn();

  // Holds the query like App does, so typing behaves as it does in the app.
  function Harness() {
    const [query, setQuery] = useState(search.query ?? "");
    return (
      <Toolbar
        {...props}
        repo={repo}
        search={{
          matches: 0,
          current: -1,
          ...search,
          query,
          onQuery: (q) => {
            onQuery(q);
            setQuery(q);
          },
          onStep,
        }}
      />
    );
  }
  render(<Harness />);
  return { onQuery, onStep, input: screen.getByRole("searchbox") };
}

describe("Toolbar commit search", () => {
  it("isn't shown without a repository", () => {
    render(
      <Toolbar
        repo={null}
        status={null}
        busy={null}
        opening={false}
        pullMode="default"
        recent={[]}
        search={{ query: "", onQuery: vi.fn(), onStep: vi.fn(), matches: 0, current: -1 }}
        nextUndo={null}
        nextRedo={null}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onOpen={vi.fn()}
        onOpenPath={vi.fn()}
        onClone={vi.fn()}
        onRefresh={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        onStash={vi.fn()}
        onApplyStash={vi.fn()}
        onMenu={vi.fn()}
        onPalette={vi.fn()}
      />,
    );
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("reports each change to the query", async () => {
    const user = userEvent.setup();
    const { input, onQuery } = renderToolbar();
    await user.type(input, "fix");
    expect(onQuery.mock.calls.map((c) => c[0])).toEqual(["f", "fi", "fix"]);
  });

  it("steps forward on Enter and back on Shift+Enter", async () => {
    const user = userEvent.setup();
    const { input, onStep } = renderToolbar({ query: "fix", matches: 3 });
    await user.click(input);
    await user.keyboard("{Enter}");
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(onStep.mock.calls).toEqual([[1], [-1]]);
  });

  it("clears the query on Escape and keeps the key from closing anything else", async () => {
    const user = userEvent.setup();
    const other = vi.fn();
    window.addEventListener("keydown", other);
    const { input, onQuery } = renderToolbar({ query: "fix" });
    await user.click(input);
    await user.keyboard("{Escape}");
    expect(onQuery).toHaveBeenLastCalledWith("");
    expect(input).toHaveValue("");
    expect(other).not.toHaveBeenCalled();

    // With nothing to clear, Escape goes on to the rest of the app.
    await user.keyboard("{Escape}");
    window.removeEventListener("keydown", other);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("shows how many commits match and which one is selected", () => {
    renderToolbar({ query: "fix", matches: 0 });
    expect(screen.getByText("None")).toBeInTheDocument();
  });

  it.each([
    [{ matches: 3, current: -1 }, "3 found"],
    [{ matches: 3, current: 1 }, "2/3"],
  ])("shows the count %o as %s", (search, text) => {
    renderToolbar({ query: "fix", ...search });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("shows no count for a blank query", () => {
    const { input } = renderToolbar({ query: "   ", matches: 0 });
    expect(input.parentElement?.querySelector(".search-count")).toBeNull();
  });
});

/** The items of the first menu opened, without separators. */
function actions(onMenu: ReturnType<typeof vi.fn>) {
  const items: MenuItem[] = onMenu.mock.calls[0][0].items;
  return items.filter((i) => i !== "separator");
}

describe("Toolbar stash", () => {
  const status = (dirty: boolean): WorkingStatus => ({
    staged: [],
    unstaged: dirty ? [{ path: "a.txt", oldPath: null, status: "modified" }] : [],
    conflicted: [],
    headId: "abc",
    headBranch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
  });
  const stash = { name: "stash@{0}", id: "s1", message: "On main: wip" };

  function renderStash(opts: { dirty: boolean; headId?: string | null; stashes?: (typeof stash)[] }) {
    const handlers = { onStash: vi.fn(), onApplyStash: vi.fn(), onMenu: vi.fn(), onPalette: vi.fn() };
    render(
      <Toolbar
        repo={{ ...repo, headId: opts.headId === undefined ? "abc" : opts.headId, stashes: opts.stashes ?? [] }}
        status={status(opts.dirty)}
        busy={null}
        opening={false}
        pullMode="default"
        recent={[]}
        search={{ query: "", onQuery: vi.fn(), onStep: vi.fn(), matches: 0, current: -1 }}
        nextUndo={null}
        nextRedo={null}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onOpen={vi.fn()}
        onOpenPath={vi.fn()}
        onClone={vi.fn()}
        onRefresh={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        {...handlers}
      />,
    );
    return handlers;
  }

  it("stashes when there are changes", async () => {
    const user = userEvent.setup();
    const h = renderStash({ dirty: true });
    await user.click(screen.getByRole("button", { name: "Stash" }));
    expect(h.onStash).toHaveBeenCalled();
  });

  it.each([
    [{ dirty: false }, "No changes to stash"],
    [{ dirty: true, headId: null }, "Make a first commit before stashing"],
  ])("is off for %o and says why", (opts, why) => {
    renderStash(opts);
    const button = screen.getByRole("button", { name: "Stash" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", why);
  });

  it("offers to pop or apply the latest stash", async () => {
    const user = userEvent.setup();
    const h = renderStash({ dirty: false, stashes: [stash] });
    await user.click(screen.getByRole("button", { name: "Stash, or bring a stash back" }));
    const pop = actions(h.onMenu).find((i) => i.label === "Pop latest stash");
    expect(pop?.disabled).toBe(false);
    if (pop && "onSelect" in pop) pop.onSelect();
    expect(h.onApplyStash).toHaveBeenCalledWith(stash, true);
  });

  it("has nothing to pop without stashes", async () => {
    const user = userEvent.setup();
    const h = renderStash({ dirty: true });
    await user.click(screen.getByRole("button", { name: "Stash, or bring a stash back" }));
    const labels = actions(h.onMenu)
      .filter((i) => i.disabled)
      .map((i) => i.label);
    expect(labels).toEqual(["Pop latest stash", "Apply latest stash"]);
  });
});

describe("Toolbar undo and redo", () => {
  const step: UndoStep = {
    kind: "commit",
    branch: "main",
    before: "a".repeat(40),
    after: "b".repeat(40),
    amend: false,
    summary: "Fix the build",
  };

  function renderHistory(opts: { nextUndo: UndoStep | null; nextRedo: UndoStep | null; busy?: string | null }) {
    const handlers = { onUndo: vi.fn(), onRedo: vi.fn() };
    render(
      <Toolbar
        repo={repo}
        status={null}
        busy={opts.busy ?? null}
        opening={false}
        pullMode="default"
        recent={[]}
        search={{ query: "", onQuery: vi.fn(), onStep: vi.fn(), matches: 0, current: -1 }}
        nextUndo={opts.nextUndo}
        nextRedo={opts.nextRedo}
        onOpen={vi.fn()}
        onOpenPath={vi.fn()}
        onClone={vi.fn()}
        onRefresh={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        onStash={vi.fn()}
        onApplyStash={vi.fn()}
        onMenu={vi.fn()}
        onPalette={vi.fn()}
        {...handlers}
      />,
    );
    return handlers;
  }

  it("says what it would undo, and undoes it", async () => {
    const user = userEvent.setup();
    const h = renderHistory({ nextUndo: step, nextRedo: null });
    const undo = screen.getByRole("button", { name: "Undo" });
    expect(undo).toHaveAttribute("title", "Undo commit “Fix the build”");
    await user.click(undo);
    expect(h.onUndo).toHaveBeenCalled();
    const redo = screen.getByRole("button", { name: "Redo" });
    expect(redo).toBeDisabled();
    expect(redo).toHaveAttribute("title", "Nothing to redo");
  });

  it("redoes", async () => {
    const user = userEvent.setup();
    const h = renderHistory({ nextUndo: null, nextRedo: step });
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Redo" }));
    expect(h.onRedo).toHaveBeenCalled();
  });

  it("waits while another operation runs", () => {
    renderHistory({ nextUndo: step, nextRedo: step, busy: "Pushing…" });
    expect(screen.getByRole("button", { name: "Undo" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Redo" })).toBeDisabled();
  });
});
