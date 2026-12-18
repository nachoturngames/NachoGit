import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext } from "../lib/palette";
import type { RepoSnapshot, TrackedFiles } from "../types";

const trackedFiles = vi.fn<(...args: unknown[]) => Promise<TrackedFiles>>(() =>
  Promise.resolve({ files: ["src/a.ts", "docs/guide.md"], truncated: false }),
);
vi.mock("../api", () => ({ trackedFiles }));
Element.prototype.scrollIntoView = () => {};
const { CommandPalette } = await import("./CommandPalette");

const repo: RepoSnapshot = {
  path: "/repo",
  name: "repo",
  headBranch: "main",
  headId: "c1",
  refs: [{ name: "refs/heads/main", short: "main", kind: "local", target: "c1" }],
  stashes: [],
  worktrees: [],
  submodules: [],
  lfs: { patterns: [], state: "unused" },
  commits: [],
  graph: { width: 1, runs: [], bends: [] },
};

function context(): CommandContext {
  const fns = [
    "fetch",
    "pull",
    "push",
    "newBranch",
    "newWorktree",
    "addRemote",
    "updateSubmodules",
    "addSubmodule",
    "trackWithLfs",
    "pullLfs",
    "stash",
    "applyStash",
    "undo",
    "redo",
    "showChanges",
    "searchCommits",
    "searchCode",
    "reload",
    "open",
    "openPath",
    "clone",
    "create",
    "account",
    "checkout",
  ];
  return {
    repo,
    status: null,
    idle: true,
    pullMode: "default",
    recent: [],
    nextUndo: null,
    nextRedo: null,
    terminals: { open: false, services: [] },
    engineProjects: [],
    checkOutAll: null,
    ...Object.fromEntries(fns.map((f) => [f, vi.fn()])),
  } as unknown as CommandContext;
}

beforeEach(() => vi.clearAllMocks());

function renderPalette() {
  const ctx = context();
  const onFile = vi.fn();
  const onCommit = vi.fn();
  const closed = vi.fn();
  function Host() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button>Opener</button>
        {open && (
          <CommandPalette
            repoPath="/repo"
            context={ctx}
            commits={[]}
            onCommit={onCommit}
            onFile={onFile}
            onClose={(run) => {
              closed(run);
              setOpen(false);
              run?.();
            }}
          />
        )}
      </>
    );
  }
  render(<Host />);
  return { ctx, onFile, onCommit, closed, input: screen.getByRole("combobox") };
}

describe("CommandPalette", () => {
  it("runs the command chosen with the keyboard, after closing", async () => {
    const user = userEvent.setup();
    const { ctx, input } = renderPalette();
    expect(input).toHaveFocus();
    await user.type(input, "fetch");
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Fetch all remotes");
    await user.keyboard("{Enter}");
    expect(ctx.fetch).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("moves through the list with the arrow keys, wrapping round", async () => {
    const user = userEvent.setup();
    const { input } = renderPalette();
    await user.type(input, "pull");
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowUp}");
    expect(options[options.length - 1]).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", options[1].id);
  });

  it("says why a command can't run, and doesn't run it", async () => {
    const user = userEvent.setup();
    const { ctx, input, closed } = renderPalette();
    await user.type(input, "undo");
    const option = screen.getByRole("option", { name: /Undo/ });
    expect(option).toHaveAttribute("aria-disabled", "true");
    expect(option).toHaveTextContent("Nothing to undo");
    await user.keyboard("{Enter}");
    expect(ctx.undo).not.toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("opens a file's history, or its blame with Shift", async () => {
    const user = userEvent.setup();
    const { onFile, input } = renderPalette();
    expect(trackedFiles).toHaveBeenCalledWith("/repo");
    await user.type(input, "guide");
    await screen.findByRole("option", { name: "docs/guide.md" });
    expect(screen.getByText("blame")).toBeInTheDocument();
    await user.keyboard("{Shift>}{Enter}{/Shift}");
    expect(onFile).toHaveBeenCalledWith("docs/guide.md", true);
  });

  it("closes on Escape and gives focus back", async () => {
    const user = userEvent.setup();
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { closed } = renderPalette();
    await user.keyboard("{Escape}");
    expect(closed).toHaveBeenCalledWith(undefined);
    await waitFor(() => expect(opener).toHaveFocus());
    opener.remove();
  });

  it("leaves Enter alone while an input method is composing", async () => {
    const { ctx, input } = renderPalette();
    fireEvent.change(input, { target: { value: "fetch" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(ctx.fetch).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("says when the files couldn't be listed, and tries again", async () => {
    const user = userEvent.setup();
    trackedFiles.mockRejectedValueOnce("git failed");
    const { input } = renderPalette();
    await user.type(input, "guide");
    expect(await screen.findByText("Couldn't list the files: git failed")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("option", { name: "docs/guide.md" })).toBeInTheDocument();
  });

  it("says when only some files are searched", async () => {
    const user = userEvent.setup();
    trackedFiles.mockResolvedValueOnce({ files: ["a.ts"], truncated: true });
    const { input } = renderPalette();
    await user.type(input, "a");
    expect(await screen.findByText("Only the first 1 files are searched.")).toBeInTheDocument();
  });

  it("says when nothing matches", async () => {
    const user = userEvent.setup();
    const { input } = renderPalette();
    await user.type(input, "zzzz");
    expect(screen.getByText("Nothing matches.")).toBeInTheDocument();
  });
});
