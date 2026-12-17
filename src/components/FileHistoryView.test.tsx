import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Blame, FileDiff, FileHistory, FileView } from "../types";

const fileHistory = vi.fn<(...args: unknown[]) => Promise<FileHistory>>();
const blame = vi.fn<(...args: unknown[]) => Promise<Blame>>();
const diff = (path: string): FileDiff => ({
  path,
  binary: false,
  lineOps: true,
  conflict: false,
  modeChange: null,
  submodule: null,
  lfs: null,
  truncated: false,
  hunks: [
    {
      id: "h",
      header: "@@ -1 +1 @@",
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 1,
      lines: [{ kind: "add", oldNo: null, newNo: 1, text: path, noNewline: false }],
    },
  ],
});
const commitFileDiff = vi.fn((_repo: string, _id: string, file: string) => Promise.resolve(diff(file)));
vi.mock("../api", () => ({ fileHistory, blame, commitFileDiff }));
// jsdom lays nothing out, so it has no scrolling.
Element.prototype.scrollIntoView = () => {};
const { FileHistoryView } = await import("./FileHistoryView");

const history: FileHistory = {
  entries: [
    {
      id: "c3".padEnd(40, "0"),
      summary: "Tidy up",
      author: "Ana",
      email: "a@x",
      time: 3_000,
      path: "g.txt",
      oldPath: null,
      status: "modified",
    },
    {
      id: "c2".padEnd(40, "0"),
      summary: "Rename f to g",
      author: "Ana",
      email: "a@x",
      time: 2_000,
      path: "g.txt",
      oldPath: "f.txt",
      status: "renamed",
    },
    {
      id: "c1".padEnd(40, "0"),
      summary: "Add f",
      author: "Bo",
      email: "b@x",
      time: 1_000,
      path: "f.txt",
      oldPath: null,
      status: "added",
    },
  ],
  truncated: false,
};

const blamed: Blame = {
  commits: [
    { id: "c1".padEnd(40, "0"), summary: "Add f", author: "Bo", email: "b@x", time: 1_000, uncommitted: false },
    { id: "0".repeat(40), summary: "", author: "Not Committed Yet", email: "", time: 4_000, uncommitted: true },
  ],
  lines: [
    { commit: 0, text: "one" },
    { commit: 0, text: "two" },
    { commit: 1, text: "three" },
  ],
  truncated: false,
};

function renderView(view: FileView) {
  const handlers = {
    onChange: vi.fn(),
    onClose: vi.fn(),
    onJump: vi.fn(),
    onChanged: vi.fn(() => Promise.resolve()),
    onConfirm: vi.fn(),
    withLock: vi.fn((_label: string, change: () => Promise<string | void>) => change()),
  };
  render(<FileHistoryView repoPath="/repo" view={view} gitBusy={false} {...handlers} />);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  fileHistory.mockResolvedValue(history);
  blame.mockResolvedValue(blamed);
});

describe("FileHistoryView", () => {
  it("lists the commits that changed the file beside the change each made", async () => {
    const user = userEvent.setup();
    const h = renderView({ file: "g.txt", mode: "history", rev: null });
    const list = await screen.findByRole("listbox", { name: "Commits" });
    expect(fileHistory).toHaveBeenCalledWith("/repo", "g.txt");
    expect(within(list).getAllByRole("option")).toHaveLength(3);
    expect(within(list).getByText("Renamed from f.txt")).toBeInTheDocument();
    // The newest is picked first.
    await waitFor(() =>
      expect(commitFileDiff).toHaveBeenCalledWith("/repo", history.entries[0].id, "g.txt", null, false),
    );

    await user.click(within(list).getByText("Rename f to g"));
    await waitFor(() =>
      expect(commitFileDiff).toHaveBeenCalledWith("/repo", history.entries[1].id, "g.txt", "f.txt", false),
    );
    // Arrow keys move through the list; the oldest has the old name.
    await user.keyboard("{ArrowDown}");
    expect(within(list).getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    await waitFor(() =>
      expect(commitFileDiff).toHaveBeenCalledWith("/repo", history.entries[2].id, "f.txt", null, false),
    );

    await user.click(screen.getByRole("button", { name: "Blame this version" }));
    // Under the name it had then, keeping the name it has now.
    expect(h.onChange).toHaveBeenCalledWith({
      file: "g.txt",
      mode: "blame",
      rev: history.entries[2].id,
      revFile: "f.txt",
    });
    await user.click(screen.getByRole("button", { name: "Show in graph" }));
    expect(h.onJump).toHaveBeenCalledWith(history.entries[2].id);
  });

  it("says so when no commit has changed the file", async () => {
    fileHistory.mockResolvedValue({ entries: [], truncated: false });
    renderView({ file: "new.txt", mode: "history", rev: null });
    expect(await screen.findByText("No commit has changed this file yet.")).toBeInTheDocument();
  });

  it("blames each run of lines once, and jumps to its commit", async () => {
    const user = userEvent.setup();
    const h = renderView({ file: "f.txt", mode: "blame", rev: null });
    expect(await screen.findByText("three")).toBeInTheDocument();
    expect(blame).toHaveBeenCalledWith("/repo", "f.txt", null);
    // One button for the two lines of c1, and a label for the uncommitted line.
    const commits = screen.getAllByRole("button", { name: /c100000/ });
    expect(commits).toHaveLength(1);
    expect(screen.getByText("Not committed yet")).toBeInTheDocument();
    await user.click(commits[0]);
    expect(h.onJump).toHaveBeenCalledWith(blamed.commits[0].id);
  });

  it("blames an older version by its old name and goes back to the file as it is now", async () => {
    const user = userEvent.setup();
    const rev = "c1".padEnd(40, "0");
    const h = renderView({ file: "g.txt", mode: "blame", rev, revFile: "f.txt" });
    expect(await screen.findByText("Blame at commit c100000")).toBeInTheDocument();
    expect(blame).toHaveBeenCalledWith("/repo", "f.txt", rev);
    await user.click(screen.getByRole("button", { name: "Blame the version in the working folder" }));
    expect(h.onChange).toHaveBeenCalledWith({ file: "g.txt", mode: "blame", rev: null, revFile: null });
  });

  it("looks up a staged rename's history by its committed name", async () => {
    renderView({ file: "h.txt", historyFile: "g.txt", mode: "history", rev: null });
    await screen.findByRole("listbox", { name: "Commits" });
    expect(fileHistory).toHaveBeenCalledWith("/repo", "g.txt");
    // Not in HEAD under its new name, so nothing to blame there yet.
    expect(screen.getByRole("button", { name: "Blame" })).toBeDisabled();
  });

  it("switches between history and blame, and closes on Esc", async () => {
    const user = userEvent.setup();
    const h = renderView({ file: "f.txt", mode: "blame", rev: null });
    await screen.findByText("three");
    expect(screen.getByRole("button", { name: "Blame" })).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(h.onChange).toHaveBeenCalledWith({ file: "f.txt", mode: "history", rev: null });
    await user.keyboard("{Escape}");
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows an error from blame", async () => {
    blame.mockRejectedValue("b.bin is a binary file, so it has no lines to blame");
    renderView({ file: "b.bin", mode: "blame", rev: null });
    expect(await screen.findByText(/binary file/)).toBeInTheDocument();
  });
});
