import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConflictFile, ConflictRegion, ImageVersions, RefInfo, RepoOperation, WorkingStatus } from "../types";

const read = vi.fn<(path: string, file: string) => Promise<ConflictFile>>();
const resolveConflict = vi.fn<(...args: unknown[]) => Promise<string>>();
const takeConflictSide = vi.fn<(...args: unknown[]) => Promise<string>>();
const stageFiles = vi.fn<(...args: unknown[]) => Promise<void>>();
const conflictImages = vi.fn<(...args: unknown[]) => Promise<ImageVersions>>();
vi.mock("../api", () => ({
  logError: vi.fn(),
  conflictImages,
  conflictFile: read,
  resolveConflict,
  takeConflictSide,
  stageFiles,
}));
const { ConflictResolver } = await import("./ConflictResolver");

const conflict = (ours: string[], theirs: string[], base: string[] | null = null): ConflictRegion => ({
  kind: "conflict",
  ours,
  base,
  theirs,
  oursLabel: "HEAD",
  theirsLabel: "feature",
});
const file = (over: Partial<ConflictFile> = {}): ConflictFile => ({
  path: "a.txt",
  inOurs: true,
  inTheirs: true,
  inBase: true,
  submodule: false,
  regions: [
    { kind: "common", lines: ["top"] },
    conflict(["a1", "a2"], ["b1", "b2"]),
    { kind: "merged", lines: ["new"], ours: ["old"], theirs: ["new"] },
    conflict(["x"], ["y"]),
  ],
  reason: null,
  versions: null,
  crlf: false,
  finalNewline: true,
  sideNewlines: null,
  fingerprint: "1",
  ...over,
});

const refs: RefInfo[] = [{ name: "refs/heads/feature", short: "feature", kind: "local", target: "f" }];
const merge: RepoOperation = {
  kind: "merge",
  branch: null,
  message: "Merge branch 'feature'",
  commit: "f",
  step: null,
  total: null,
};
const status = (files: string[], operation: RepoOperation | null = merge): WorkingStatus => ({
  staged: [],
  unstaged: [],
  conflicted: files.map((path) => ({ path, oldPath: null, status: "conflicted" })),
  headId: "m",
  headBranch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  operation,
});

const onClose = vi.fn();
const onStep = vi.fn();
const onConfirm = vi.fn();
const request = { file: null };

function show(files = ["a.txt"], operation: RepoOperation | null = merge) {
  const draw = (files: string[], filesVersion: number) => (
    <ConflictResolver
      repoPath="/repo"
      status={status(files, operation)}
      refs={refs}
      request={request}
      onClose={onClose}
      onChanged={() => Promise.resolve()}
      onStep={onStep}
      gitBusy={false}
      withLock={(_, change) => change()}
      onConfirm={onConfirm}
      filesVersion={filesVersion}
      active
    />
  );
  const view = render(draw(files, 0));
  return { redraw: (files: string[], version = 0) => view.rerender(draw(files, version)) };
}

const result = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Result" });
const group = (name: string) => screen.findByRole("group", { name });
const tick = async (user: ReturnType<typeof userEvent.setup>, where: string, line: string) =>
  user.click(within(await group(where)).getByText(line));

beforeEach(() => {
  vi.clearAllMocks();
  read.mockImplementation((_, path) => Promise.resolve(file({ path })));
  resolveConflict.mockResolvedValue("2");
  takeConflictSide.mockResolvedValue("2");
  stageFiles.mockResolvedValue();
});

describe("mixing the sides", () => {
  it("builds the result from ticked lines, in the order ticked", async () => {
    const user = userEvent.setup();
    show();
    await tick(user, "Conflict 1, feature", "b2");
    await tick(user, "Conflict 1, main", "a1");
    expect(result()).toHaveValue("top\nb2\na1\nnew\n");
    expect(screen.getByRole("button", { name: "Save and finish" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Swap order" }));
    expect(result()).toHaveValue("top\na1\nb2\nnew\n");
    await tick(user, "Conflict 2, main", "Take this line");
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    expect(resolveConflict).toHaveBeenCalledWith("/repo", "a.txt", "top\na1\nb2\nnew\nx\n", "1");
  });

  it("takes one side everywhere, keeping what didn't clash from the other", async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("checkbox", { name: "Take main in every conflict" }));
    expect(result()).toHaveValue("top\na1\na2\nnew\nx");
  });

  it("takes a range with Shift", async () => {
    const user = userEvent.setup();
    show();
    await tick(user, "Conflict 1, main", "a1");
    await user.keyboard("{Shift>}");
    await tick(user, "Conflict 1, main", "a2");
    expect(result()).toHaveValue("top\na1\na2\nnew\n");
  });

  it("settles a conflict by typing, and undoes the typing as one change", async () => {
    const user = userEvent.setup();
    show();
    await tick(user, "Conflict 1, main", "a1");
    await user.click(screen.getByRole("button", { name: "Next conflict" }));
    const box = result();
    await user.type(box, "mine", { initialSelectionStart: box.value.length });
    expect(box).toHaveValue("top\na1\nnew\nmine");
    expect(screen.getByText("Ready to save")).toBeInTheDocument();
    expect(screen.getByText("1 line typed")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    expect(box).toHaveValue("top\na1\nnew\n");
    fireEvent.keyDown(window, { key: "z", ctrlKey: true, shiftKey: true });
    expect(box).toHaveValue("top\na1\nnew\nmine");
  });

  it("shows the original lines when git wrote them", async () => {
    const user = userEvent.setup();
    read.mockResolvedValue(file({ regions: [conflict(["a"], ["b"], ["was"])] }));
    show();
    await user.click(await screen.findByRole("button", { name: "Original" }));
    expect(screen.getByRole("region", { name: "Original lines" })).toHaveTextContent("was");
  });
});

describe("moving through files", () => {
  it("can change a file saved already, and save it again", async () => {
    const user = userEvent.setup();
    const { redraw } = show(["a.txt", "b.txt"]);
    await user.click(await screen.findByRole("checkbox", { name: "Take main in every conflict" }));
    await user.click(screen.getByRole("button", { name: "Save and open next" }));
    read.mockImplementation((_, path) => Promise.resolve(file({ path, fingerprint: path === "a.txt" ? "2" : "1" })));
    redraw(["b.txt"]);
    const first = await screen.findByRole("button", { name: "a.txt, resolved" });
    expect(screen.getByRole("button", { name: /^b\.txt/ })).toHaveAttribute("aria-current", "true");

    await user.click(first);
    expect(screen.getByRole("button", { name: "Open next file" })).toBeEnabled();
    await user.click(screen.getByRole("checkbox", { name: "Take feature in every conflict" }));
    expect(first).toHaveAccessibleName("a.txt, settled, not saved yet");
    await user.click(screen.getByRole("button", { name: "Save and open next" }));
    // With the fingerprint the first save gave.
    expect(resolveConflict).toHaveBeenLastCalledWith("/repo", "a.txt", "top\na1\na2\nb1\nb2\nnew\nx\ny\n", "2");
  });

  it("asks before leaving changes to a resolved file behind", async () => {
    const user = userEvent.setup();
    const { redraw } = show();
    await user.click(await screen.findByRole("checkbox", { name: "Take main in every conflict" }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    read.mockResolvedValue(file({ fingerprint: "2" }));
    redraw([]);
    await user.click(await screen.findByRole("button", { name: "a.txt, resolved" }));
    await user.click(screen.getByRole("checkbox", { name: "Take feature in every conflict" }));
    await user.click(screen.getByRole("button", { name: /^Graph/ }));
    expect(onClose).not.toHaveBeenCalled();
    expect(onConfirm.mock.lastCall?.[0].message).toContain("a.txt");
    act(() => onConfirm.mock.lastCall?.[0].onConfirm());
    expect(onClose).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "a.txt, resolved" })).toBeInTheDocument();
  });

  it("ends by offering to finish, saying how each file was settled", async () => {
    const user = userEvent.setup();
    const { redraw } = show();
    await user.click(await screen.findByRole("checkbox", { name: "Take main in every conflict" }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    redraw([]);
    expect(await screen.findByRole("heading", { name: "Every conflict is settled" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Commit merge" }));
    expect(onStep).toHaveBeenCalledWith("continue");
  });

  it("keeps the choices when saving fails", async () => {
    const user = userEvent.setup();
    resolveConflict.mockRejectedValue("disk full");
    show();
    await user.click(await screen.findByRole("checkbox", { name: "Take main in every conflict" }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("disk full");
    expect(result()).toHaveValue("top\na1\na2\nnew\nx");
  });
});

describe("reading files", () => {
  it("copes with a file named like an object's own method", async () => {
    show(["toString"]);
    expect(await screen.findByRole("group", { name: "Conflict 1, main" })).toBeInTheDocument();
  });

  it("drops the error once the file can be read again", async () => {
    const { redraw } = show();
    await group("Conflict 1, main");
    read.mockRejectedValueOnce("no luck");
    redraw(["a.txt"], 1);
    expect(await screen.findByRole("alert")).toHaveTextContent("no luck");
    redraw(["a.txt"], 2);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("a file that changes on disk", () => {
  const edited = file({ fingerprint: "9", regions: [{ kind: "common", lines: ["edited"] }] });

  it("is shown anew if nothing was chosen", async () => {
    const { redraw } = show();
    await group("Conflict 1, main");
    read.mockResolvedValue(edited);
    redraw(["a.txt"], 1);
    await waitFor(() => expect(result()).toHaveValue("edited"));
    // Sorted out in an editor: there's only saving left to do.
    expect(screen.getByRole("button", { name: "Save and finish" })).toBeEnabled();
  });

  it("asks before throwing choices away", async () => {
    const user = userEvent.setup();
    const { redraw } = show();
    await tick(user, "Conflict 1, main", "a1");
    read.mockResolvedValue(edited);
    redraw(["a.txt"], 1);
    expect(await screen.findByRole("alert")).toHaveTextContent("changed on disk");
    expect(result()).toHaveValue("top\na1\nnew\n");
    await user.click(screen.getByRole("button", { name: "Start over with the new version" }));
    expect(result()).toHaveValue("edited");
  });
});

describe("files taken whole", () => {
  const versions = {
    ours: { size: null, changed: { summary: "Drop it", time: 1 } },
    theirs: { size: 2048, changed: { summary: "Redraw it", time: 1 } },
  };

  it("keeps a deleted file as it is in the folder, edits and all", async () => {
    const user = userEvent.setup();
    const regions: ConflictRegion[] = [{ kind: "merged", lines: ["edited"], ours: ["base"], theirs: ["changed"] }];
    read.mockResolvedValue(file({ inOurs: false, regions, versions }));
    show();
    expect(await screen.findByText(/deleted this file/)).toHaveTextContent(
      "main deleted this file, and feature changed it",
    );
    expect(screen.getByText(/Drop it/)).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /Keep the file/ }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    expect(resolveConflict).toHaveBeenCalledWith("/repo", "a.txt", "edited\n", "1");
  });

  it("brings a deleted file back from its side", async () => {
    const user = userEvent.setup();
    const regions: ConflictRegion[] = [{ kind: "merged", lines: ["b"], ours: ["base"], theirs: ["b"] }];
    read.mockResolvedValue(file({ inOurs: false, regions, versions }));
    takeConflictSide.mockResolvedValue("");
    const { redraw } = show();
    await user.click(await screen.findByRole("radio", { name: /Delete the file/ }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    read.mockResolvedValue(file({ inOurs: false, regions: null, versions, fingerprint: "" }));
    redraw([]);
    await user.click(await screen.findByRole("button", { name: "a.txt, resolved" }));
    await user.click(screen.getByRole("radio", { name: /Keep the file/ }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    expect(takeConflictSide).toHaveBeenLastCalledWith("/repo", "a.txt", "theirs", "");
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("deletes the file if that's the choice", async () => {
    const user = userEvent.setup();
    const regions: ConflictRegion[] = [{ kind: "merged", lines: ["b"], ours: ["base"], theirs: ["b"] }];
    read.mockResolvedValue(file({ inOurs: false, regions, versions }));
    show();
    await user.click(await screen.findByRole("radio", { name: /Delete the file/ }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    expect(takeConflictSide).toHaveBeenCalledWith("/repo", "a.txt", "ours", "1");
  });

  it("takes a version of a binary file", async () => {
    const user = userEvent.setup();
    read.mockResolvedValue(file({ regions: null, reason: "It's a binary file.", versions }));
    show();
    expect(await screen.findByText("2.0 KB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save and finish" })).toBeDisabled();
    await user.click(screen.getByRole("radio", { name: /feature/ }));
    await user.click(screen.getByRole("button", { name: "Save and finish" }));
    expect(takeConflictSide).toHaveBeenCalledWith("/repo", "a.txt", "theirs", "1");
  });

  it("shows both versions of an image", async () => {
    read.mockImplementation((_, path) =>
      Promise.resolve(file({ path, regions: null, reason: "It's a binary file.", versions })),
    );
    conflictImages.mockResolvedValue({
      old: { size: 1, state: "ready", data: "AAAA" },
      new: { size: 2, state: "ready", data: "BBBB" },
    });
    show(["a.png"]);
    await waitFor(() =>
      expect([...document.querySelectorAll("img")].map((i) => i.getAttribute("src"))).toEqual([
        "data:image/png;base64,AAAA",
        "data:image/png;base64,BBBB",
      ]),
    );
    expect(conflictImages).toHaveBeenCalledWith("/repo", "a.png");
  });

  it("says a file was staged as it is, whichever side was picked before", async () => {
    const user = userEvent.setup();
    read.mockResolvedValue(file({ regions: null, reason: "It's a binary file.", versions }));
    const { redraw } = show();
    await user.click(await screen.findByRole("radio", { name: /feature/ }));
    await user.click(screen.getByRole("button", { name: "Mark resolved as it is" }));
    await act(async () => {
      await onConfirm.mock.lastCall?.[0].onConfirm();
    });
    redraw([]);
    expect(await screen.findByText("Marked resolved")).toBeInTheDocument();
    // Opening it again leads back to the last screen without picking a side.
    await user.click(screen.getByRole("button", { name: "a.txt, resolved" }));
    await user.click(screen.getByRole("button", { name: "Finish" }));
    expect(screen.getByRole("heading", { name: "Every conflict is settled" })).toBeInTheDocument();
    expect(takeConflictSide).not.toHaveBeenCalled();
  });

  it("can stage a file sorted out elsewhere, after asking", async () => {
    const user = userEvent.setup();
    read.mockResolvedValue(file({ regions: null, reason: "It's too large to edit here.", versions }));
    show();
    await user.click(await screen.findByRole("button", { name: "Mark resolved as it is" }));
    expect(stageFiles).not.toHaveBeenCalled();
    onConfirm.mock.lastCall?.[0].onConfirm();
    await waitFor(() => expect(stageFiles).toHaveBeenCalledWith("/repo", ["a.txt"]));
  });
});

it("names a stash's side by what git calls it", async () => {
  read.mockResolvedValue(
    file({
      regions: [
        { kind: "conflict", ours: ["a"], base: null, theirs: ["b"], oursLabel: "", theirsLabel: "Stashed changes" },
      ],
    }),
  );
  show(["a.txt"], null);
  expect(await screen.findByRole("checkbox", { name: "Take Stashed changes in every conflict" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Abort/ })).toBeNull();
});
