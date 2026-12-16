import { describe, expect, it } from "vitest";
import type { ConflictFile, ConflictRegion } from "../types";
import {
  carryOver,
  CLEARED,
  compose,
  initial,
  LEFT_OUT,
  makeup,
  openCount,
  pointIn,
  regionAt,
  resultTops,
  setLine,
  setLines,
  setSide,
  setSideInFile,
  shownRows,
  shownText,
  sideTops,
  swapped,
  ticked,
  tickedInFile,
  topFor,
  typedInto,
  wordDiff,
  type Conflict,
  type Part,
  type Resolution,
} from "./conflict";

const conflict: Conflict = {
  kind: "conflict",
  ours: ["a1", "a2", "a3"],
  base: null,
  theirs: ["b1", "b2"],
  oursLabel: "HEAD",
  theirsLabel: "feature",
};
const removed: Conflict = { ...conflict, ours: ["gone"], theirs: [] };
const regions: ConflictRegion[] = [
  { kind: "common", lines: ["top"] },
  conflict,
  { kind: "merged", lines: ["new"], ours: ["old"], theirs: ["new"] },
  removed,
  { kind: "common", lines: ["end"] },
];
const file: ConflictFile = {
  path: "a.txt",
  inOurs: true,
  inTheirs: true,
  inBase: true,
  submodule: false,
  regions,
  reason: null,
  versions: null,
  crlf: false,
  finalNewline: true,
  sideNewlines: null,
  fingerprint: "f",
};
/** `r` with one region's result replaced. */
const put = (r: Resolution, at: number, part: Part): Resolution => r.map((p, i) => (i === at ? part : p));
const texts = (part: Part) => part.rows.map((r) => r.text);
const line = (part: Part, side: "ours" | "theirs", at: number, on = true) => setLine(conflict, part, side, at, on);

describe("ticking lines", () => {
  it("puts lines in the order they were ticked", () => {
    let part = line(CLEARED, "theirs", 1);
    part = line(part, "ours", 0);
    expect(texts(part)).toEqual(["b2", "a1"]);
    expect(texts(line(part, "theirs", 1, false))).toEqual(["a1"]);
  });

  it("never puts a side's own lines out of order", () => {
    let part = line(CLEARED, "ours", 2);
    part = line(part, "theirs", 0);
    part = line(part, "ours", 0);
    expect(texts(part)).toEqual(["a1", "a3", "b1"]);
    // All of it, with one in place already.
    expect(texts(setSide(conflict, part, "ours", true))).toEqual(["a1", "a2", "a3", "b1"]);
  });

  it("ticks a range as fast as it ticks one line, in the same places", () => {
    let part = setLine(conflict, CLEARED, "ours", 1, true);
    part = setSide(conflict, part, "theirs", true);
    const oneByOne = [0, 1, 2].reduce((p, at) => setLine(conflict, p, "ours", at, true), part);
    expect(setLines(conflict, part, "ours", 0, 2, true)).toEqual(oneByOne);
    expect(texts(setLines(conflict, oneByOne, "ours", 0, 1, false))).toEqual(["b1", "b2", "a3"]);
    const long: Conflict = { ...conflict, ours: Array.from({ length: 30_000 }, (_, i) => `${i}`) };
    const start = performance.now();
    expect(setLines(long, setLine(long, CLEARED, "ours", 9, true), "ours", 0, 29_999, true).rows).toHaveLength(30_000);
    expect(performance.now() - start).toBeLessThan(2000);
  });

  it("reopens the conflict when the last line goes", () => {
    const part = line(line(CLEARED, "ours", 0), "ours", 0, false);
    expect(openCount(regions, put(initial(regions), 1, part))).toBe(2);
  });

  it("keeps both sides in the order ticked, and swaps them", () => {
    const both = setSide(conflict, setSide(conflict, CLEARED, "theirs", true), "ours", true);
    expect(texts(both)).toEqual(["b1", "b2", "a1", "a2", "a3"]);
    expect(makeup(both)).toEqual({ order: ["theirs", "ours"], typed: 0 });
    expect(texts(swapped(both))).toEqual(["a1", "a2", "a3", "b1", "b2"]);
    const typed: Part = {
      rows: [...both.rows.slice(0, 2), { from: "typed", at: 0, text: "mine" }, ...both.rows.slice(2)],
      empty: null,
    };
    expect(texts(swapped(typed))).toEqual(["a1", "a2", "a3", "b1", "b2", "mine"]);
    expect(makeup(typed).typed).toBe(1);
  });

  it("can take a side that has no lines, until lines are chosen", () => {
    const part = setSide(removed, CLEARED, "theirs", true);
    expect(part).toEqual({ rows: [], empty: "theirs" });
    expect(ticked(removed, part, "theirs")).toBe("all");
    const kept = setSide(removed, part, "ours", true);
    expect(kept.empty).toBeNull();
    expect(ticked(removed, kept, "theirs")).toBe("none");
  });

  it("can leave a side again that had no lines to add in one conflict", () => {
    const two = [conflict, removed];
    const some = [CLEARED, setSide(removed, CLEARED, "ours", true)];
    const both = setSideInFile(two, some, "theirs", true);
    expect(tickedInFile(two, both, "theirs")).toBe("all");
    expect(tickedInFile(two, setSideInFile(two, both, "theirs", false), "theirs")).toBe("none");
  });

  it("takes a side in every conflict, and says how much is taken", () => {
    let all: Resolution = initial(regions);
    expect(tickedInFile(regions, all, "ours")).toBe("none");
    all = setSideInFile(regions, all, "ours", true);
    expect(tickedInFile(regions, all, "ours")).toBe("all");
    expect(openCount(regions, all)).toBe(0);
    // What the other side changed on its own stays in.
    expect(compose(file, all)).toBe("top\na1\na2\na3\nnew\ngone\nend\n");
    expect(tickedInFile(regions, put(all, 3, CLEARED), "ours")).toBe("some");
  });
});

describe("the saved text", () => {
  it("waits until every conflict is settled", () => {
    const part = initial(regions);
    expect(compose(file, part)).toBeNull();
    expect(compose(file, put(part, 1, LEFT_OUT))).toBeNull();
    expect(compose(file, put(put(part, 1, LEFT_OUT), 3, LEFT_OUT))).toBe("top\nnew\nend\n");
  });

  it("keeps the file's last line break as it was", () => {
    const one = { ...file, regions: [conflict] };
    expect(compose({ ...one, finalNewline: false }, [line(CLEARED, "ours", 0)])).toBe("a1");
    expect(compose(one, [LEFT_OUT])).toBe("");
  });

  it("ends as the side taken last does when the file ends in a conflict", () => {
    const one = { ...file, regions: [conflict], sideNewlines: { ours: false, theirs: true } };
    const ours = setSide(conflict, CLEARED, "ours", true);
    expect(compose(one, [ours])).toBe("a1\na2\na3");
    expect(compose(one, [setSide(conflict, ours, "theirs", true)])).toBe("a1\na2\na3\nb1\nb2\n");
  });

  it("keeps the line break of a line that isn't its side's last", () => {
    const one = { ...file, regions: [conflict], sideNewlines: { ours: false, theirs: false } };
    expect(compose(one, [setLine(conflict, CLEARED, "ours", 0, true)])).toBe("a1\n");
    expect(compose(one, [setLine(conflict, CLEARED, "ours", 2, true)])).toBe("a3");
  });

  it("can save nothing at all", () => {
    const settled = [setSide(conflict, CLEARED, "ours", true)];
    const { resolution } = typedInto([conflict], settled, "", 0);
    expect(compose({ ...file, regions: [conflict] }, resolution)).toBe("");
  });

  it("keeps CRLF", () => {
    const one = { ...file, crlf: true, regions: [conflict] };
    expect(compose(one, [setSide(conflict, CLEARED, "theirs", true)])).toBe("b1\r\nb2\r\n");
  });

  it("copes with very long files", () => {
    const lines = Array.from({ length: 300_000 }, () => "");
    const big = { ...file, regions: [{ kind: "common" as const, lines }] };
    expect(compose(big, initial(big.regions))?.length).toBe(300_000);
  });
});

describe("typing in the result", () => {
  const chosen = put(initial(regions), 1, setSide(conflict, CLEARED, "ours", true));
  const start = shownText(shownRows(regions, chosen));
  const from = (r: Resolution, i = 1) => r[i].rows.map((row) => row.from);
  /** Types `text`, with the caret after it. */
  function type(resolution: Resolution, text: string, caretLine: number) {
    return typedInto(regions, resolution, text, caretLine);
  }

  it("shows a blank line for an open conflict", () => {
    expect(start).toBe("top\na1\na2\na3\nnew\n\nend");
    expect(openCount(regions, chosen)).toBe(1);
  });

  it("marks only the changed line as typed", () => {
    const { resolution, region } = type(chosen, start.replace("a2", "a2!"), 2);
    expect(region).toBe(1);
    expect(from(resolution)).toEqual(["ours", "typed", "ours"]);
    expect(ticked(conflict, resolution[1], "ours")).toBe("some");
    expect(resolution[0]).toBe(chosen[0]);
  });

  it("settles an open conflict by typing in its blank line", () => {
    const { resolution, region } = type(chosen, "top\na1\na2\na3\nnew\nmine\nend", 5);
    expect(region).toBe(3);
    expect(texts(resolution[3])).toEqual(["mine"]);
    expect(openCount(regions, resolution)).toBe(0);
  });

  it("keeps an open conflict open when its blank line is deleted", () => {
    const { resolution } = type(chosen, "top\na1\na2\na3\nnew\nend", 4);
    expect(openCount(regions, resolution)).toBe(1);
    expect(shownText(shownRows(regions, resolution))).toBe(start);
  });

  it("goes on in the same conflict after Enter on its blank line", () => {
    const entered = type(chosen, "top\na1\na2\na3\nnew\n\n\nend", 6).resolution;
    // As many lines as the box has, so the caret stays where it was.
    expect(shownText(shownRows(regions, entered))).toBe("top\na1\na2\na3\nnew\n\n\nend");
    const { resolution } = type(entered, "top\na1\na2\na3\nnew\n\nfoo\nend", 6);
    expect(texts(resolution[3])).toEqual(["", "foo"]);
    expect(resolution[4]).toBe(chosen[4]);
  });

  it("takes deleting all of a conflict's lines as leaving them out", () => {
    const { resolution } = type(chosen, "top\nnew\n\nend", 1);
    expect(resolution[1]).toEqual(LEFT_OUT);
  });

  it("puts a new line where the caret is, even between equal lines", () => {
    const twice: ConflictRegion[] = [
      { kind: "common", lines: ["}"] },
      { ...conflict, ours: ["}"] },
    ];
    const taken = [initial(twice)[0], setSide(twice[1] as Conflict, CLEARED, "ours", true)];
    // Enter at the end of the first line, then at the end of the second.
    expect(typedInto(twice, taken, "}\n\n}", 1).resolution.map((p) => p.rows.length)).toEqual([2, 1]);
    expect(typedInto(twice, taken, "}\n}\n", 2).resolution.map((p) => p.rows.length)).toEqual([1, 2]);
  });

  it("keeps a typed stand-in for a carriage return as it is", () => {
    const one: ConflictRegion[] = [{ kind: "common", lines: ["x"] }];
    expect(texts(typedInto(one, initial(one), "a\u240db", 0).resolution[0])).toEqual(["a\u240db"]);
  });

  it("survives everything being replaced at once", () => {
    const { resolution } = type(chosen, "x", 0);
    expect(texts(resolution[0])).toEqual(["x"]);
    expect(resolution[1]).toEqual(LEFT_OUT);
    // Never decided, so it still has to be.
    expect(openCount(regions, resolution)).toBe(1);
  });

  it("keeps the carriage returns a text box would drop", () => {
    const mixed: ConflictRegion[] = [{ kind: "common", lines: ["one\r", "two", "th\rree"] }];
    const was = initial(mixed);
    const text = shownText(shownRows(mixed, was));
    expect(text).not.toContain("\r");
    const { resolution } = typedInto(mixed, was, text.replace("two", "2"), 1);
    expect(texts(resolution[0])).toEqual(["one\r", "2", "th\rree"]);
    // A new line ends as the one above it does.
    expect(texts(typedInto(mixed, was, `one\nadded\n${text.slice(4)}`, 1).resolution[0])[1]).toBe("added\r");
  });
});

describe("comparing two lines", () => {
  const marked = (a: string, b: string) =>
    wordDiff(a, b)
      .map((w) => (w.differs ? `[${w.text}]` : w.text))
      .join("");

  it("marks the words that differ", () => {
    expect(marked("const LIMIT = 7500;", "const LIMIT = 5000;")).toBe("const LIMIT = [7500];");
    expect(marked("f(a)", "f(a, b)")).toBe("f(a)");
    expect(marked("f(a, b)", "f(a)")).toBe("f(a[, b])");
  });

  it("leaves lines with little in common alone", () => {
    expect(marked("return 1;", "const total = sum(lines);")).toBe("return 1;");
    expect(wordDiff("x", undefined)).toEqual([{ text: "x", differs: false }]);
  });
});

describe("scrolling together", () => {
  const starts = sideTops(regions);

  it("gives both sides the height of the longer one", () => {
    // One line; a heading and three; one; a heading and one; one.
    expect(starts).toEqual([0, 20, 104, 124, 168, 188]);
    expect(resultTops(regions, initial(regions))).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it("finds the region at a point", () => {
    expect([0, 19, 20, 110, 187, 500].map((p) => regionAt(starts, p))).toEqual([0, 0, 1, 2, 4, 4]);
  });

  it("lines up both ends, and the same conflict in between", () => {
    const result = resultTops(regions, initial(regions));
    const view = { height: 100, max: 88 };
    expect(carryOver(pointIn({ ...view, top: 0 }), starts, result)).toBe(0);
    expect(carryOver(pointIn({ ...view, top: 88 }), starts, result)).toBe(100);
    expect(carryOver(62, starts, result)).toBe(30);
    expect(topFor(pointIn({ ...view, top: 40 }), view)).toBeCloseTo(40);
    expect(topFor(50, { height: 100, max: 0 })).toBe(0);
  });
});
