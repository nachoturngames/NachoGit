import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDiffLayout } from "../lib/diffLayout";
import type { DiffTarget, FileDiff, HunkPick, LineKind } from "../types";

/** One hunk from lines such as "-old" and " same". */
const diffOf = (lines: string[], conflict = false): FileDiff => {
  let oldNo = 1;
  let newNo = 1;
  return {
    path: "a.ts",
    binary: false,
    lineOps: !conflict,
    conflict,
    modeChange: null,
    submodule: null,
    lfs: null,
    truncated: false,
    hunks: [
      {
        id: `h${lines.length}`,
        header: "@@ -1 +1 @@",
        oldStart: 1,
        oldLines: lines.length,
        newStart: 1,
        newLines: lines.length,
        lines: lines.map((l) => {
          const kind: LineKind = l[0] === "+" ? "add" : l[0] === "-" ? "del" : "context";
          return {
            kind,
            text: l.slice(1),
            oldNo: kind === "add" ? null : oldNo++,
            newNo: kind === "del" ? null : newNo++,
            noNewline: false,
          };
        }),
      },
    ],
  };
};

let diff: FileDiff;
const applyHunks = vi.fn<(path: string, file: string, source: string, picks: HunkPick[]) => Promise<void>>(() =>
  Promise.resolve(),
);
vi.mock("../api", () => ({
  applyHunks,
  workingFileDiff: () => Promise.resolve(diff),
  commitFileDiff: () => Promise.resolve(diff),
}));
const highlight = vi.fn<(path: string, texts: string[]) => Promise<(string | null)[]>>((_, texts) =>
  Promise.resolve(texts.map(() => null)),
);
vi.mock("../lib/highlight", async (original) => ({ ...(await original<object>()), highlight }));
const { DiffView } = await import("./DiffView");

const working: DiffTarget = { kind: "working", file: "a.ts", oldFile: null, source: "unstaged" };
const show = (target = working) =>
  render(
    <DiffView
      repoPath="/repo"
      target={target}
      onClose={() => {}}
      onChanged={() => Promise.resolve()}
      gitBusy={false}
      withLock={(_label, change) => change()}
      onConfirm={() => {}}
    />,
  );
/** Each row's cells, as text. */
const rows = () =>
  screen.getAllByRole("row").map((r) =>
    within(r)
      .getAllByRole("cell")
      .map((c) => c.textContent)
      .join("|"),
  );
const press = (text: string, shiftKey = false) => fireEvent.mouseDown(screen.getByText(text), { shiftKey });

beforeEach(() => {
  vi.clearAllMocks();
  diff = diffOf([" same", "-old 1", "-old 2", "+fresh text", " end"]);
});
afterEach(() => {
  setDiffLayout("unified");
  vi.unstubAllGlobals();
});

describe("a side-by-side diff", () => {
  it("is switched to from the header, with old lines next to new ones", async () => {
    const user = userEvent.setup();
    show();
    await screen.findByText("old 1");
    expect(rows()).toEqual(["1|1| |same", "2||-|old 1", "3||-|old 2", "|2|+|fresh text", "4|3| |end"]);
    await user.click(screen.getByRole("button", { name: "Side by side" }));
    expect(rows()).toEqual(["1| |same|1| |same", "2|-|old 1|2|+|fresh text", "3|-|old 2|", "4| |end|3| |end"]);
    expect(localStorage.getItem("nachogit.diffLayout")).toBe("split");
  });

  it("isn't used for a conflict, which has several old sides", async () => {
    setDiffLayout("split");
    diff = diffOf(["-ours", "+theirs"], true);
    show();
    await screen.findByText("ours");
    expect(rows()).toHaveLength(2);
  });

  it("keeps a drag's selection to the side it started on", async () => {
    setDiffLayout("split");
    const { container } = show();
    await screen.findByText("old 1");
    const body = container.querySelector<HTMLElement>(".diff-body")!;
    press("old 1");
    expect(body.dataset.side).toBe("left");
    press("fresh text");
    expect(body.dataset.side).toBe("right");
  });
});

describe.each(["unified", "split"] as const)("staging in the %s layout", (layout) => {
  beforeEach(() => setDiffLayout(layout));
  const staged = () => applyHunks.mock.calls.map(([, , source, picks]) => [source, picks]);

  it("stages a whole hunk", async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole("button", { name: "Stage hunk" }));
    expect(staged()).toEqual([["unstaged", [{ id: "h5", lines: null }]]]);
  });

  it("stages only the lines picked", async () => {
    const user = userEvent.setup();
    show();
    await screen.findByText("old 1");
    press("old 2");
    press("fresh text");
    press("old 1");
    press("old 1");
    await user.click(screen.getByRole("button", { name: "Stage 2 lines" }));
    expect(staged()).toEqual([["unstaged", [{ id: "h5", lines: [2, 3] }]]]);
  });

  it("picks a range with shift", async () => {
    show();
    await screen.findByText("old 1");
    press("old 1");
    press("fresh text", true);
    // Side by side those two share a row, so the line under it isn't between them.
    const count = layout === "split" ? 2 : 3;
    expect(screen.getByRole("button", { name: `Stage ${count} lines` })).toBeInTheDocument();
  });

  it("colors code once it's highlighted, each side as its own text", async () => {
    highlight.mockResolvedValueOnce(["    \nkkk  \nkkk  \n   ", "    \nsssss     \n   "]);
    show();
    await screen.findAllByText("old");
    expect(highlight).toHaveBeenCalledWith("a.ts", ["same\nold 1\nold 2\nend", "same\nfresh text\nend"]);
    expect(screen.getAllByText("old")[0]).toHaveClass("tok-keyword");
    expect(screen.getByText("fresh")).toHaveClass("tok-string");
  });
});

describe("a long diff", () => {
  it("draws the rows near the screen, and others as they come near it", async () => {
    const watched: { el: Element; see: () => void }[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
        observe(el: Element) {
          watched.push({ el, see: () => this.callback([{ isIntersecting: true }]) });
        }
        disconnect() {}
      },
    );
    diff = diffOf(Array.from({ length: 1000 }, (_, i) => `+line ${i}`));
    show();
    await screen.findByText("line 0");
    expect(screen.getAllByRole("row")).toHaveLength(200);
    // The rows can be there before React has run the effects that watch them.
    await waitFor(() => expect(watched).toHaveLength(8));
    act(() => watched[3].see());
    expect(screen.getAllByRole("row")).toHaveLength(300);
    expect(screen.getByText("line 599")).toBeInTheDocument();
  });
});

describe("word changes", () => {
  it("marks the words that changed in an edited line", async () => {
    diff = diffOf(["-let total = price * count;", "+let total = price * amount;"]);
    show();
    expect(await screen.findByText("count")).toHaveClass("word-change");
    expect(screen.getByText("amount")).toHaveClass("word-change");
  });
});
