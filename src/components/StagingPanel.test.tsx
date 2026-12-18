import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EMPTY_DRAFT } from "../lib/draft";
import type { StatusEntry, WorkingStatus } from "../types";
import type { DialogSpec } from "./Dialog";

const discardFiles = vi.fn(() => Promise.resolve());
vi.mock("../api", () => ({ discardFiles, commitTemplate: () => Promise.resolve(null) }));
const { ROWS_PER_PAGE, StagingPanel } = await import("./StagingPanel");

const untracked = (n: number): StatusEntry[] =>
  Array.from({ length: n }, (_, i) => ({ path: `gen/file-${i}.txt`, oldPath: null, status: "untracked" }));

function renderPanel(unstaged: StatusEntry[], staged: StatusEntry[] = []) {
  const status: WorkingStatus = {
    staged,
    unstaged,
    conflicted: [],
    headId: "abc",
    headBranch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
  };
  const handlers = {
    onConfirm: vi.fn<(spec: DialogSpec) => void>(),
    onDiscarded: vi.fn(),
    onChanged: vi.fn(() => Promise.resolve()),
    // Runs the change straight away, as the app does when no other operation is running.
    withLock: vi.fn((_label: string, change: () => Promise<string | void>) => change()),
  };
  render(
    <StagingPanel
      repoPath="/repo"
      headId="abc"
      headBranch="main"
      status={status}
      openFile={null}
      onOpenFile={vi.fn()}
      onCommitted={vi.fn()}
      gitBusy={false}
      {...handlers}
      draft={EMPTY_DRAFT}
      onDraftChange={vi.fn()}
    />,
  );
  return handlers;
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

  it("asks before discarding one file, then discards it", async () => {
    const user = userEvent.setup();
    discardFiles.mockClear();
    const h = renderPanel([{ path: "src/app.ts", oldPath: null, status: "modified" }]);

    await user.click(screen.getByRole("button", { name: "Discard src/app.ts" }));
    expect(discardFiles).not.toHaveBeenCalled();
    const spec = h.onConfirm.mock.calls[0][0];
    expect(spec.title).toBe("Discard changes to app.ts?");
    expect(spec.danger).toBe(true);

    expect(await spec.onConfirm("", false)).toBeUndefined();
    expect(discardFiles).toHaveBeenCalledWith("/repo", ["src/app.ts"]);
    expect(h.onDiscarded).toHaveBeenCalledWith(["src/app.ts"]);
    expect(h.onChanged).toHaveBeenCalled();
  });

  it("discards every unstaged file, and only those, with Discard all", async () => {
    const user = userEvent.setup();
    discardFiles.mockClear();
    const h = renderPanel(untracked(2), [{ path: "staged.ts", oldPath: null, status: "modified" }]);
    await user.click(screen.getByRole("button", { name: "Discard all" }));
    const spec = h.onConfirm.mock.calls[0][0];
    expect(spec.title).toBe("Discard 2 files?");
    await spec.onConfirm("", false);
    expect(discardFiles).toHaveBeenCalledWith("/repo", ["gen/file-0.txt", "gen/file-1.txt"]);
  });

  it("keeps the dialog open with git's error when discarding fails", async () => {
    const user = userEvent.setup();
    discardFiles.mockImplementationOnce(() => Promise.reject("git restore failed: nope"));
    const h = renderPanel(untracked(1));
    await user.click(screen.getByRole("button", { name: "Discard gen/file-0.txt" }));
    const spec = h.onConfirm.mock.calls[0][0];
    expect(spec.title).toBe("Delete file-0.txt?");
    expect(await spec.onConfirm("", false)).toBe("git restore failed: nope");
    // Git may have changed some files before failing, so the list refreshes anyway.
    expect(h.onDiscarded).toHaveBeenCalledWith(["gen/file-0.txt"]);
    expect(h.onChanged).toHaveBeenCalled();
  });

  it("offers no discard for staged files", () => {
    renderPanel([], [{ path: "staged.ts", oldPath: null, status: "modified" }]);
    expect(screen.queryByRole("button", { name: /^Discard/ })).toBeNull();
  });
});
