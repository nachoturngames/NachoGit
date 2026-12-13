import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictFile } from "../types";
import type { DialogSpec } from "./Dialog";

const conflictFile = vi.fn<(path: string, file: string) => Promise<ConflictFile>>();
const resolveConflict = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
const takeConflictSide = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
vi.mock("../api", () => ({ conflictFile, resolveConflict, takeConflictSide }));
const { ConflictView } = await import("./ConflictView");

const twoConflicts: ConflictFile = {
  path: "a.txt",
  inOurs: true,
  inTheirs: true,
  submodule: false,
  regions: [
    { kind: "common", lines: ["one"] },
    {
      kind: "conflict",
      ours: ["main two"],
      base: null,
      theirs: ["feature two"],
      oursLabel: "HEAD",
      theirsLabel: "feature",
    },
    { kind: "common", lines: Array.from({ length: 20 }, (_, i) => `line ${i}`) },
    { kind: "conflict", ours: ["main end"], base: ["old end"], theirs: [], oursLabel: "HEAD", theirsLabel: "feature" },
  ],
  reason: null,
  crlf: false,
  finalNewline: true,
  fingerprint: "abc",
};

function renderView(operation: "merge" | "rebase" = "merge") {
  const handlers = {
    onClose: vi.fn(),
    onResolved: vi.fn(),
    onChanged: vi.fn(() => Promise.resolve()),
    onConfirm: vi.fn<(spec: DialogSpec) => void>(),
    // Runs the change straight away, as the app does when no other operation is running.
    withLock: vi.fn((_label: string, change: () => Promise<string | void>) => change()),
  };
  render(<ConflictView repoPath="/repo" file="a.txt" operation={operation} gitBusy={false} {...handlers} />);
  return handlers;
}

beforeEach(() => {
  vi.clearAllMocks();
  conflictFile.mockResolvedValue(twoConflicts);
});

describe("ConflictView", () => {
  it("saves once every conflict is resolved, picked or typed", async () => {
    const user = userEvent.setup();
    const h = renderView();
    const first = await screen.findByRole("region", { name: "Conflict 1" });
    const second = screen.getByRole("region", { name: "Conflict 2" });
    const save = screen.getByRole("button", { name: "Save and mark resolved" });
    expect(screen.getByText("Conflict: 0 of 2 resolved")).toBeInTheDocument();
    expect(save).toBeDisabled();

    await user.click(within(first).getByRole("button", { name: "Both" }));
    expect(within(first).getByRole("button", { name: "Both" })).toHaveAttribute("aria-pressed", "true");
    expect(within(first).getByRole("textbox")).toHaveValue("main two\nfeature two");
    expect(save).toBeDisabled();

    // Typed by hand: no pick is lit.
    await user.type(within(second).getByRole("textbox"), "my end");
    expect(within(second).getByRole("button", { name: "Ours" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText("Conflict: 2 of 2 resolved")).toBeInTheDocument();

    await user.click(save);
    const text = ["one", "main two", "feature two", ...Array.from({ length: 20 }, (_, i) => `line ${i}`), "my end"];
    expect(resolveConflict).toHaveBeenCalledWith("/repo", "a.txt", text.join("\n") + "\n", "abc");
    expect(h.onResolved).toHaveBeenCalledWith("a.txt");
    expect(h.onChanged).toHaveBeenCalled();
  });

  it("folds long unchanged runs and shows the base on request", async () => {
    const user = userEvent.setup();
    renderView();
    await screen.findByRole("region", { name: "Conflict 1" });
    expect(screen.queryByText("line 10")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show 14 unchanged lines" }));
    expect(screen.getByText("line 10")).toBeInTheDocument();
    expect(screen.getByText("Before either change (1 lines)")).toBeInTheDocument();
  });

  it("explains ours and theirs for a rebase", async () => {
    renderView("rebase");
    expect(await screen.findByText(/In a rebase, ours is the branch you're rebasing onto/)).toBeInTheDocument();
  });

  it("asks before leaving with unsaved choices", async () => {
    const user = userEvent.setup();
    const h = renderView();
    const first = await screen.findByRole("region", { name: "Conflict 1" });
    await user.click(screen.getByRole("button", { name: /Graph/ }));
    expect(h.onClose).toHaveBeenCalledTimes(1);

    await user.click(within(first).getByRole("button", { name: "Theirs" }));
    await user.click(screen.getByRole("button", { name: /Graph/ }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.onConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Leave without saving?" }));
  });

  it("offers only whole-file sides when the file can't be edited here", async () => {
    const user = userEvent.setup();
    conflictFile.mockResolvedValue({
      ...twoConflicts,
      inTheirs: false,
      regions: null,
      reason: "Their side deleted this file and ours changed it.",
      fingerprint: "",
    });
    const h = renderView();
    expect(await screen.findByText(/Their side deleted this file/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save and mark resolved" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete file (theirs)" }));
    expect(takeConflictSide).toHaveBeenCalledWith("/repo", "a.txt", "theirs", "");
    expect(h.onResolved).toHaveBeenCalledWith("a.txt");
  });

  it("shows a failed save and reads the file again", async () => {
    const user = userEvent.setup();
    resolveConflict.mockRejectedValueOnce("a.txt has changed since NachoGit read it");
    const h = renderView();
    const first = await screen.findByRole("region", { name: "Conflict 1" });
    await user.click(within(first).getByRole("button", { name: "Ours" }));
    await user.click(within(screen.getByRole("region", { name: "Conflict 2" })).getByRole("button", { name: "Ours" }));
    await user.click(screen.getByRole("button", { name: "Save and mark resolved" }));
    expect(await screen.findByText("a.txt has changed since NachoGit read it")).toBeInTheDocument();
    expect(h.onResolved).not.toHaveBeenCalled();
    await waitFor(() => expect(conflictFile).toHaveBeenCalledTimes(2));
  });

  it("keeps the choices made when a save is refused and the file is unchanged", async () => {
    const user = userEvent.setup();
    resolveConflict.mockRejectedValueOnce("The result still has conflict markers");
    renderView();
    const first = await screen.findByRole("region", { name: "Conflict 1" });
    await user.click(within(first).getByRole("button", { name: "Theirs" }));
    await user.type(within(screen.getByRole("region", { name: "Conflict 2" })).getByRole("textbox"), "<<<<<<< x");
    await user.click(screen.getByRole("button", { name: "Save and mark resolved" }));
    expect(await screen.findByText("The result still has conflict markers")).toBeInTheDocument();
    await waitFor(() => expect(conflictFile).toHaveBeenCalledTimes(2));
    expect(within(first).getByRole("button", { name: "Theirs" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Conflict: 2 of 2 resolved")).toBeInTheDocument();
  });

  it("asks before taking a whole side over unsaved choices", async () => {
    const user = userEvent.setup();
    const h = renderView();
    const first = await screen.findByRole("region", { name: "Conflict 1" });
    await user.click(within(first).getByRole("button", { name: "Ours" }));
    await user.click(screen.getByRole("button", { name: "Take theirs" }));
    expect(takeConflictSide).not.toHaveBeenCalled();
    const spec = h.onConfirm.mock.calls[0][0];
    expect(spec.title).toBe("Take theirs for the whole file?");
    await spec.onConfirm("", false);
    expect(takeConflictSide).toHaveBeenCalledWith("/repo", "a.txt", "theirs", "abc");
  });

  it("offers nothing for a submodule but the reason", async () => {
    conflictFile.mockResolvedValue({
      ...twoConflicts,
      submodule: true,
      regions: null,
      reason: "It's a submodule.",
      fingerprint: "folder",
    });
    renderView();
    expect(await screen.findByText("It's a submodule.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Take|Delete/ })).toBeNull();
  });
});
