import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "../lib/draft";
import type { StatusEntry, WorkingStatus } from "../types";

vi.mock("../api", () => ({}));
const { ROWS_PER_PAGE, StagingPanel } = await import("./StagingPanel");

const untracked = (n: number): StatusEntry[] =>
  Array.from({ length: n }, (_, i) => ({ path: `gen/file-${i}.txt`, oldPath: null, status: "untracked" }));

function renderPanel(unstaged: StatusEntry[]) {
  const status: WorkingStatus = {
    staged: [],
    unstaged,
    conflicted: [],
    headId: "abc",
    headBranch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
  };
  render(
    <StagingPanel
      repoPath="/repo"
      headId="abc"
      headBranch="main"
      status={status}
      openFile={null}
      onOpenFile={vi.fn()}
      onChanged={vi.fn()}
      onCommitted={vi.fn()}
      gitBusy={false}
      withLock={vi.fn()}
      draft={EMPTY_DRAFT}
      onDraftChange={vi.fn()}
    />,
  );
}

describe("StagingPanel", () => {
  it("lists every file when there are few", () => {
    renderPanel(untracked(3));
    expect(screen.getAllByRole("button", { name: "Stage" })).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /more of/ })).toBeNull();
  });

  it("shows a long list a page at a time, and counts every file", async () => {
    const user = userEvent.setup();
    const total = ROWS_PER_PAGE * 2 + 200;
    renderPanel(untracked(total));
    expect(screen.getByRole("heading", { name: `Unstaged (${total})` })).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Stage" })).toHaveLength(ROWS_PER_PAGE);

    await user.click(screen.getByRole("button", { name: `Show ${ROWS_PER_PAGE} more of ${total - ROWS_PER_PAGE}` }));
    expect(screen.getAllByRole("button", { name: "Stage" })).toHaveLength(ROWS_PER_PAGE * 2);

    await user.click(screen.getByRole("button", { name: "Show 200 more of 200" }));
    expect(screen.getAllByRole("button", { name: "Stage" })).toHaveLength(total);
    expect(screen.queryByRole("button", { name: /more of/ })).toBeNull();
  });
});
