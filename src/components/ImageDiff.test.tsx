import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DiffTarget, FileDiff, ImageVersion, ImageVersions } from "../types";

const diff: FileDiff = {
  path: "a.png",
  binary: true,
  lineOps: false,
  conflict: false,
  modeChange: null,
  submodule: null,
  lfs: null,
  truncated: false,
  hunks: [],
};
const ready = (data: string): ImageVersion => ({ size: 2048, state: "ready", data });
const commitFileDiff = vi.fn(() => Promise.resolve(diff));
const workingFileDiff = vi.fn(() => Promise.resolve(diff));
const diffImages = vi.fn<(...args: unknown[]) => Promise<ImageVersions>>();
vi.mock("../api", () => ({ commitFileDiff, workingFileDiff, diffImages }));
const { DiffView } = await import("./DiffView");

const commit: DiffTarget = { kind: "commit", id: "c1", file: "a.png", oldFile: null };
const working: DiffTarget = { kind: "working", file: "a.png", oldFile: null, source: "unstaged" };

const view = (target: DiffTarget, filesVersion = 0) => (
  <DiffView
    repoPath="/repo"
    target={target}
    onClose={() => {}}
    onChanged={() => Promise.resolve()}
    gitBusy={false}
    withLock={(_label, change) => change()}
    onConfirm={() => {}}
    filesVersion={filesVersion}
  />
);

beforeEach(() => vi.clearAllMocks());

describe("an image's diff", () => {
  it("shows the image before and after, with its dimensions and size", async () => {
    diffImages.mockResolvedValueOnce({ old: ready("b25l"), new: ready("dHdv") });
    render(view(commit));
    const after = await screen.findByRole("img", { name: "After: a.png" });
    expect(after).toHaveAttribute("src", "data:image/png;base64,dHdv");
    expect(screen.getByRole("img", { name: "Before: a.png" })).toHaveAttribute("src", "data:image/png;base64,b25l");
    expect(diffImages).toHaveBeenCalledWith("/repo", commit);
    Object.defineProperties(after, { naturalWidth: { value: 64 }, naturalHeight: { value: 32 } });
    fireEvent.load(after);
    expect(screen.getByText("64 × 32, 2.0 KB")).toBeInTheDocument();
    expect(screen.queryByText(/Binary file/)).toBeNull();
  });

  it("shows one image when it was added or deleted", async () => {
    diffImages.mockResolvedValueOnce({ old: null, new: ready("dHdv") });
    const { unmount } = render(view(commit));
    expect(await screen.findByRole("img", { name: "Added: a.png" })).toBeInTheDocument();
    unmount();
    diffImages.mockResolvedValueOnce({ old: ready("b25l"), new: null });
    render(view(commit));
    expect(await screen.findByRole("img", { name: "Deleted: a.png" })).toBeInTheDocument();
  });

  it("says why an image isn't shown", async () => {
    diffImages.mockResolvedValueOnce({
      old: { size: 30 * 1024 * 1024, state: "tooLarge" },
      new: { size: 5, state: "notDownloaded" },
    });
    const { unmount } = render(view(commit));
    expect(await screen.findByText("Too large to show.")).toBeInTheDocument();
    expect(screen.getByText("30 MB")).toBeInTheDocument();
    expect(screen.getByText(/not downloaded to this computer/)).toBeInTheDocument();
    unmount();
    diffImages.mockResolvedValueOnce({ old: null, new: ready("eA==") });
    render(view(commit));
    fireEvent.error(await screen.findByRole("img"));
    expect(screen.getByText(/may be damaged/)).toBeInTheDocument();
  });

  it("reads the images again when the files change, keeping the old ones meanwhile", async () => {
    diffImages.mockResolvedValueOnce({ old: ready("b25l"), new: ready("dHdv") });
    const { rerender } = render(view(working));
    await screen.findByRole("img", { name: "After: a.png" });
    let answer: (v: ImageVersions) => void = () => {};
    diffImages.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    rerender(view(working, 1));
    expect(screen.getByRole("img", { name: "After: a.png" })).toHaveAttribute("src", "data:image/png;base64,dHdv");
    answer({ old: ready("b25l"), new: ready("bmV3") });
    await vi.waitFor(() =>
      expect(screen.getByRole("img", { name: "After: a.png" })).toHaveAttribute("src", "data:image/png;base64,bmV3"),
    );
  });

  it("leaves other binary files and conflicts as they were", async () => {
    const { unmount } = render(view({ ...commit, file: "a.psd" }));
    expect(await screen.findByText(/Binary file/)).toBeInTheDocument();
    unmount();
    workingFileDiff.mockResolvedValueOnce({ ...diff, binary: false, conflict: true });
    render(view(working));
    expect(await screen.findByText(/Unresolved conflict/)).toBeInTheDocument();
    expect(diffImages).not.toHaveBeenCalled();
  });
});
