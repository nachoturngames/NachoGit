import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { RepoSnapshot } from "../types";
import { Toolbar, type CommitSearch } from "./Toolbar";

const repo: RepoSnapshot = {
  path: "/code/nachogit",
  name: "nachogit",
  headBranch: "main",
  headId: "abc",
  refs: [],
  stashes: [],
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
    onOpen: vi.fn(),
    onOpenPath: vi.fn(),
    onRefresh: vi.fn(),
    onCheckoutBranch: vi.fn(),
    onPull: vi.fn(),
    onPullModeChange: vi.fn(),
    onFetch: vi.fn(),
    onPush: vi.fn(),
    onBranch: vi.fn(),
    onMenu: vi.fn(),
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
        onOpen={vi.fn()}
        onOpenPath={vi.fn()}
        onRefresh={vi.fn()}
        onCheckoutBranch={vi.fn()}
        onPull={vi.fn()}
        onPullModeChange={vi.fn()}
        onFetch={vi.fn()}
        onPush={vi.fn()}
        onBranch={vi.fn()}
        onMenu={vi.fn()}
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
