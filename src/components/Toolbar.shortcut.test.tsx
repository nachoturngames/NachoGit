import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { RepoSnapshot } from "../types";
import { TabActive } from "./TabActive";
import { Toolbar } from "./Toolbar";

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

function renderToolbar(active: boolean) {
  render(
    <TabActive.Provider value={active}>
      <Toolbar
        repo={repo}
        status={null}
        busy={null}
        opening={false}
        pullMode="default"
        recent={[]}
        search={{ query: "fix", onQuery: vi.fn(), onStep: vi.fn(), matches: 0, current: -1 }}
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
        nextUndo={null}
        nextRedo={null}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        onBranch={vi.fn()}
        onRecover={vi.fn()}
        onStash={vi.fn()}
        onApplyStash={vi.fn()}
        onMenu={vi.fn()}
        onPalette={vi.fn()}
      />
    </TabActive.Provider>,
  );
  return screen.getByRole("searchbox");
}

// jsdom's user agent isn't a Mac's, so the shortcut is Ctrl+F.
describe("Toolbar search shortcut", () => {
  it("puts the cursor in commit search, with the query selected", async () => {
    const user = userEvent.setup();
    const input = renderToolbar(true) as HTMLInputElement;
    await user.keyboard("{Control>}f{/Control}");
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 3]);
  });

  it("leaves a hidden tab's search alone", async () => {
    const user = userEvent.setup();
    const input = renderToolbar(false);
    await user.keyboard("{Control>}f{/Control}");
    expect(input).not.toHaveFocus();
  });
});
