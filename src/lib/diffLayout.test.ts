import { describe, expect, it, vi } from "vitest";
import type { DiffLine } from "../types";
import { linesBetween, splitRows } from "./diffLayout";

/** Lines from a string of " ", "-" and "+". */
const lines = (signs: string): DiffLine[] =>
  [...signs].map((s) => ({
    kind: s === "-" ? "del" : s === "+" ? "add" : "context",
    text: s,
    oldNo: null,
    newNo: null,
    noNewline: false,
  }));
const rows = (signs: string) => splitRows(lines(signs)).map((r) => [r.left, r.right]);

describe("splitRows", () => {
  it("puts removed lines next to the added ones after them", () => {
    expect(rows(" --+ ")).toEqual([
      [0, 0],
      [1, 3],
      [2, null],
      [4, 4],
    ]);
    expect(rows("-++")).toEqual([
      [0, 1],
      [null, 2],
    ]);
  });

  it("doesn't pair added lines with removed ones after them", () => {
    expect(rows("+-")).toEqual([
      [null, 0],
      [1, null],
    ]);
    expect(rows("")).toEqual([]);
  });

  it("shows every line once on each side it's on", () => {
    const signs = " -+--+++ +- -";
    const all = splitRows(lines(signs)).flatMap((r) => (r.left === r.right ? [r.left] : [r.left, r.right]));
    expect(all.filter((i) => i !== null).sort((a, b) => a - b)).toEqual([...signs].map((_, i) => i));
  });
});

describe("linesBetween", () => {
  const all = lines(" --++ -+");
  it("takes every changed line between two in one column", () => {
    expect(linesBetween(all, 1, 7, "unified")).toEqual([1, 2, 3, 4, 6, 7]);
    expect(linesBetween(all, 4, 2, "unified")).toEqual([2, 3, 4]);
  });

  it("stays on one side when side by side, unless the clicks were on both", () => {
    expect(linesBetween(all, 1, 6, "split")).toEqual([1, 2, 6]);
    expect(linesBetween(all, 7, 4, "split")).toEqual([4, 7]);
    expect(linesBetween(all, 1, 4, "split")).toEqual([1, 2, 3, 4]);
  });
});

describe("the layout picked", () => {
  it("is one column until changed, then remembered", async () => {
    const { diffLayout, setDiffLayout } = await import("./diffLayout");
    expect(diffLayout()).toBe("unified");
    setDiffLayout("split");
    expect(diffLayout()).toBe("split");
    vi.resetModules();
    expect((await import("./diffLayout")).diffLayout()).toBe("split");
    localStorage.clear();
    vi.resetModules();
    expect((await import("./diffLayout")).diffLayout()).toBe("unified");
  });
});
