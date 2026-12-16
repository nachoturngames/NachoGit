import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffTarget, FileDiff, LineKind } from "../types";

const diffOf = (kinds: LineKind[], binary = false): FileDiff => ({
  path: "f.txt",
  binary,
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
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: kinds.map((kind, i) => ({ kind, oldNo: i + 1, newNo: i + 1, text: `line ${i}`, noNewline: false })),
    },
  ],
});
const commitFileDiff = vi.fn<(...args: unknown[]) => Promise<FileDiff>>(() => Promise.resolve(diffOf(["del", "add"])));
const workingFileDiff = vi.fn<(...args: unknown[]) => Promise<FileDiff>>(() => Promise.resolve(diffOf(["add"])));
vi.mock("../api", () => ({ commitFileDiff, workingFileDiff }));
const { DiffView } = await import("./DiffView");

function renderDiff(target: DiffTarget, embedded = false) {
  const onFileView = vi.fn();
  render(
    <DiffView
      repoPath="/repo"
      target={target}
      embedded={embedded}
      onClose={() => {}}
      onChanged={() => Promise.resolve()}
      gitBusy={false}
      withLock={(_label, change) => change()}
      onConfirm={() => {}}
      onFileView={onFileView}
    />,
  );
  return onFileView;
}

beforeEach(() => vi.clearAllMocks());

describe("DiffView's history and blame buttons", () => {
  it("blames a commit's version of the file", async () => {
    const user = userEvent.setup();
    const onFileView = renderDiff({ kind: "commit", id: "c1", file: "f.txt", oldFile: null });
    await screen.findByText("line 1");
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(onFileView).toHaveBeenLastCalledWith({ file: "f.txt", historyFile: null, mode: "history", rev: null });
    await user.click(screen.getByRole("button", { name: "Blame" }));
    expect(onFileView).toHaveBeenLastCalledWith({ file: "f.txt", historyFile: null, mode: "blame", rev: "c1" });
  });

  it("has no blame for a deleted file", async () => {
    commitFileDiff.mockResolvedValueOnce(diffOf(["del", "del"]));
    renderDiff({ kind: "commit", id: "c1", file: "f.txt", oldFile: null });
    await screen.findByText("line 1");
    expect(screen.getByRole("button", { name: "Blame" })).toBeDisabled();
  });

  it("doesn't take a cut-short diff of removals for a deleted file", async () => {
    commitFileDiff.mockResolvedValueOnce({ ...diffOf(["del", "del"]), truncated: true });
    renderDiff({ kind: "commit", id: "c1", file: "f.txt", oldFile: null });
    await screen.findByText("line 1");
    expect(screen.getByRole("button", { name: "Blame" })).toBeEnabled();
  });

  it("offers neither for a staged new file", async () => {
    renderDiff({ kind: "working", file: "new.txt", oldFile: null, source: "staged", status: "added" });
    await screen.findByText("line 0");
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  });

  it("looks up a staged rename's history by its old name, with nothing to blame under the new one", async () => {
    const user = userEvent.setup();
    const onFileView = renderDiff({
      kind: "working",
      file: "g.txt",
      oldFile: "f.txt",
      source: "staged",
      status: "renamed",
    });
    await screen.findByText("line 0");
    expect(screen.getByRole("button", { name: "Blame" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(onFileView).toHaveBeenLastCalledWith({ file: "g.txt", historyFile: "f.txt", mode: "history", rev: null });
  });

  it("offers neither for an untracked file", async () => {
    renderDiff({ kind: "working", file: "new.txt", oldFile: null, source: "untracked" });
    await screen.findByText("line 0");
    expect(screen.queryByRole("button", { name: "History" })).toBeNull();
  });

  it("shows no header when embedded", async () => {
    renderDiff({ kind: "commit", id: "c1", file: "f.txt", oldFile: null }, true);
    await waitFor(() => expect(screen.getByText("line 1")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Graph/ })).toBeNull();
  });
});

describe("DiffView for a submodule", () => {
  const moved = (change: NonNullable<FileDiff["submodule"]>): FileDiff => ({
    ...diffOf(["del", "add"]),
    path: "lib",
    lineOps: false,
    submodule: change,
  });

  it("says which commits it moved between instead of showing its lines, and opens it", async () => {
    const user = userEvent.setup();
    workingFileDiff.mockResolvedValueOnce(moved({ old: "aaaaaaa111", new: "bbbbbbb222", dirty: true }));
    const onOpenSubmodule = vi.fn();
    render(
      <DiffView
        repoPath="/repo"
        target={{ kind: "working", file: "lib", oldFile: null, source: "unstaged" }}
        onClose={() => {}}
        onChanged={() => Promise.resolve()}
        gitBusy={false}
        withLock={(_label, change) => change()}
        onConfirm={() => {}}
        onOpenSubmodule={onOpenSubmodule}
      />,
    );
    expect(await screen.findByText(/Submodule moved from/)).toHaveTextContent(
      "Submodule moved from aaaaaaa to bbbbbbb. It also has changed or untracked files inside",
    );
    expect(screen.queryByText("line 0")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open submodule" }));
    expect(onOpenSubmodule).toHaveBeenCalledWith("lib");
  });

  it("says when one was added or removed", async () => {
    commitFileDiff.mockResolvedValueOnce(moved({ old: null, new: "ccccccc333", dirty: false }));
    renderDiff({ kind: "commit", id: "c1", file: "lib", oldFile: null });
    expect(await screen.findByText(/Submodule added at/)).toHaveTextContent("Submodule added at ccccccc.");
    // Without a way to open it, there's no button.
    expect(screen.queryByRole("button", { name: "Open submodule" })).toBeNull();
  });
});

describe("DiffView for a Git LFS file", () => {
  const lfsDiff = (lfs: NonNullable<FileDiff["lfs"]>): FileDiff => ({ ...diffOf(["del", "add"]), lineOps: false, lfs });

  it("shows the large file's sizes instead of the pointer's lines", async () => {
    commitFileDiff.mockResolvedValueOnce(
      lfsDiff({ old: { oid: "a".repeat(64), size: 1536 }, new: { oid: "b".repeat(64), size: 3 * 1024 * 1024 } }),
    );
    renderDiff({ kind: "commit", id: "c1", file: "big.psd", oldFile: null });
    expect(await screen.findByText(/Large file stored with Git LFS/)).toHaveTextContent(
      "Large file stored with Git LFS, changed from 1.5 KB to 3.0 MB.",
    );
    expect(screen.queryByText("line 0")).toBeNull();
  });

  it("shows the text side of a file moved out of LFS, without the pointer's lines", async () => {
    commitFileDiff.mockResolvedValueOnce({
      ...diffOf(["del", "add"]),
      lineOps: false,
      lfs: { old: { oid: "a".repeat(64), size: 2048 }, new: null },
    });
    renderDiff({ kind: "commit", id: "c1", file: "notes.txt", oldFile: null });
    expect(await screen.findByText(/stored with Git LFS/)).toBeInTheDocument();
    expect(screen.getByText("line 1")).toBeInTheDocument();
    expect(screen.queryByText("line 0")).toBeNull();
  });

  it("says when it's new", async () => {
    commitFileDiff.mockResolvedValueOnce(lfsDiff({ old: null, new: { oid: "c".repeat(64), size: 10 } }));
    renderDiff({ kind: "commit", id: "c1", file: "big.psd", oldFile: null });
    expect(await screen.findByText(/Large file stored/)).toHaveTextContent("Large file stored with Git LFS, 10 bytes.");
  });
});

describe("DiffView when the file changes", () => {
  const target: DiffTarget = { kind: "working", file: "f.txt", oldFile: null, source: "unstaged" };
  const textDiff = (text: string): FileDiff => {
    const diff = diffOf(["add"]);
    diff.hunks[0].lines[0].text = text;
    return diff;
  };
  const view = (filesVersion: number, withLock = (_: string, change: () => Promise<string | void>) => change()) => (
    <DiffView
      repoPath="/repo"
      target={target}
      onClose={() => {}}
      onChanged={() => Promise.resolve()}
      gitBusy={false}
      withLock={withLock}
      onConfirm={() => {}}
      filesVersion={filesVersion}
    />
  );
  /** Has each read wait for an answer, given by its place in the list returned. */
  function holdReads() {
    const answers: ((d: FileDiff) => void)[] = [];
    workingFileDiff.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    return answers;
  }
  afterEach(() => void workingFileDiff.mockImplementation(() => Promise.resolve(diffOf(["add"]))));

  it("doesn't let a slow first read replace a newer one", async () => {
    const answers = holdReads();
    const { rerender } = render(view(0));
    rerender(view(1));
    expect(answers).toHaveLength(2);
    await act(async () => answers[1](textDiff("newer")));
    await act(async () => answers[0](textDiff("older")));
    expect(screen.getByText("newer")).toBeInTheDocument();
    expect(screen.queryByText("older")).toBeNull();
  });

  it("reads a change that came while staging failed", async () => {
    const user = userEvent.setup();
    workingFileDiff.mockResolvedValueOnce(textDiff("older")).mockResolvedValue(textDiff("newer"));
    let fail: (why: string) => void = () => {};
    const failing = () => new Promise<string>((resolve) => (fail = resolve));
    const { rerender } = render(view(0, failing));
    await screen.findByText("older");
    await user.click(screen.getByRole("button", { name: "Stage file" }));
    rerender(view(1, failing));
    expect(workingFileDiff).toHaveBeenCalledTimes(1);
    await act(async () => fail("index.lock exists"));
    expect(await screen.findByText("newer")).toBeInTheDocument();
  });
});
