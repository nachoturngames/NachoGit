import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { RepoSnapshot, UndoStep, WorkingStatus } from "../types";
import type { CiFeed } from "../lib/ci";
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

function renderToolbar(search: Partial<CommitSearch> = {}, ci?: CiFeed) {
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
    onCreate: vi.fn(),
    lastFetch: null,
    fetchProblem: null,
    onSync: vi.fn(),
    onCheckoutBranch: vi.fn(),
    onPull: vi.fn(),
    onPullModeChange: vi.fn(),
    onFetch: vi.fn(),
    onPush: vi.fn(),
    onBranch: vi.fn(),
    onRecover: vi.fn(),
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
        ci={ci}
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
        onCreate={vi.fn()}
        lastFetch={null}
        fetchProblem={null}
        onSync={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        onRecover={vi.fn()}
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

it("shows how CI went on the commit checked out", () => {
  const want = vi.fn<CiFeed["want"]>(() => () => {});
  const state = (id: string) => (id === "abc" ? "failed" : undefined);
  renderToolbar({}, { state, want, subscribe: () => () => {} } as Partial<CiFeed> as CiFeed);
  expect(screen.getByRole("img", { name: "CI failed" })).toBeInTheDocument();
  expect(want).toHaveBeenCalledWith("abc");
});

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
  const stash = { name: "stash@{0}", id: "s1", base: "abc", message: "On main: wip" };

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
        onCreate={vi.fn()}
        lastFetch={null}
        fetchProblem={null}
        onSync={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        onRecover={vi.fn()}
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
        onCreate={vi.fn()}
        lastFetch={null}
        fetchProblem={null}
        onSync={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        onRecover={vi.fn()}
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

describe("Toolbar sync button", () => {
  const at = (over: Partial<WorkingStatus>): WorkingStatus => ({
    staged: [],
    unstaged: [],
    conflicted: [],
    headId: "abc",
    headBranch: "main",
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    operation: null,
    ...over,
  });

  function renderSync(status: WorkingStatus | null, over: Partial<Parameters<typeof Toolbar>[0]> = {}) {
    const handlers = {
      onSync: vi.fn(),
      onPull: vi.fn(),
      onPush: vi.fn(),
      onFetch: vi.fn(),
      onPullModeChange: vi.fn(),
      onMenu: vi.fn(),
    };
    render(
      <Toolbar
        repo={repo}
        status={status}
        busy={null}
        lastFetch={null}
        fetchProblem={null}
        opening={false}
        pullMode="rebase"
        recent={[]}
        search={{ query: "", onQuery: vi.fn(), onStep: vi.fn(), matches: 0, current: -1 }}
        nextUndo={null}
        nextRedo={null}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onOpen={vi.fn()}
        onOpenPath={vi.fn()}
        onClone={vi.fn()}
        onCreate={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onBranch={vi.fn()}
        onRecover={vi.fn()}
        onStash={vi.fn()}
        onApplyStash={vi.fn()}
        onPalette={vi.fn()}
        {...handlers}
        {...over}
      />,
    );
    return handlers;
  }

  it.each([
    ["Sync: pull 3, push 2", at({ ahead: 2, behind: 3 }), "onSync"],
    ["Pull 1 commit", at({ behind: 1 }), "onPull"],
    ["Push 2 commits", at({ ahead: 2 }), "onPush"],
    ["Publish branch", at({ upstream: null }), "onPush"],
    ["Fetch", at({}), "onFetch"],
    ["Fetch", at({ headBranch: null, upstream: null }), "onFetch"],
    ["Fetch", null, "onFetch"],
  ] as const)("reads %s and does that", async (name, status, handler) => {
    const user = userEvent.setup();
    const h = renderSync(status);
    await user.click(screen.getByRole("button", { name }));
    for (const key of ["onSync", "onPull", "onPush", "onFetch"] as const)
      expect(h[key]).toHaveBeenCalledTimes(key === handler ? 1 : 0);
  });

  it("pulls the way the menu last did", async () => {
    const user = userEvent.setup();
    const h = renderSync(at({ behind: 1 }));
    await user.click(screen.getByRole("button", { name: "Pull 1 commit" }));
    expect(h.onPull).toHaveBeenCalledWith("rebase");
  });

  it("shows the operation running in place of the next step", () => {
    renderSync(at({ ahead: 2, behind: 3 }), { busy: "Pulling 1/2…" });
    expect(screen.getByRole("button", { name: "Pulling 1/2…" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /^Sync/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Pulling 1/2…");
  });

  it("won't pull in the middle of a merge, and says why", () => {
    const operation = { kind: "merge", branch: null, message: null, step: null, total: null } as const;
    renderSync(at({ ahead: 2, behind: 3, operation }));
    const button = screen.getByRole("button", { name: /^Sync/ });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("title", "Finish or abort the merge in progress first");
  });

  it("can't publish without a remote, and says why", () => {
    renderSync(at({ upstream: null, noRemote: true }));
    const button = screen.getByRole("button", { name: "Publish branch" });
    expect(button).toBeDisabled();
    expect(button.title).toMatch(/no remote/);
  });

  it.each([
    [at({ upstream: null }), false],
    [at({ upstreamGone: true }), true],
    [at({}), true],
    [at({ behind: 1 }), false],
  ])("%#: stands out only when there's something to do", (status, quiet) => {
    renderSync(status);
    const main = screen.getByRole("button", { name: /^(Publish branch|Fetch|Pull 1 commit)$/ });
    expect(main.parentElement?.classList.contains("quiet")).toBe(quiet);
  });

  it("keeps every other way in its menu", async () => {
    const user = userEvent.setup();
    const h = renderSync(at({ ahead: 2, behind: 3 }));
    await user.click(screen.getByRole("button", { name: "Fetch, pull or push another way" }));
    const items = actions(h.onMenu);
    expect(items.map((i) => i.label)).toEqual([
      "Fetch all remotes",
      "Pull (follow git config)",
      "Pull (fast-forward if possible)",
      "Pull (fast-forward only)",
      "Pull (rebase)",
      "Push",
    ]);
    const merge = items[2];
    if ("onSelect" in merge) merge.onSelect();
    expect(h.onPullModeChange).toHaveBeenCalledWith("merge");
    expect(h.onPull).toHaveBeenCalledWith("merge");
  });
});
