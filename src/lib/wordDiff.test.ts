import { describe, expect, it } from "vitest";
import type { DiffLine, LineKind } from "../types";
import { hunkWordSpans, wordSpans } from "./wordDiff";

const line = (kind: LineKind, text: string): DiffLine => ({ kind, text, oldNo: null, newNo: null, noNewline: false });

describe("wordSpans", () => {
  it("marks the word that changed on each side", () => {
    const a = "const total = price * count;";
    const b = "const total = price * amount;";
    const found = wordSpans(a, b)!;
    expect(found.old.map(([f, t]) => a.slice(f, t))).toEqual(["count"]);
    expect(found.new.map(([f, t]) => b.slice(f, t))).toEqual(["amount"]);
  });

  it("marks an added word on the new side only", () => {
    const a = "return value;";
    const b = "return await value;";
    const found = wordSpans(a, b)!;
    expect(found.old).toEqual([]);
    expect(found.new.map(([f, t]) => b.slice(f, t)).join("")).toBe("await ");
  });

  it("joins neighbouring changed tokens into one span", () => {
    const a = "a(b, c)";
    const b = "a(x.y, c)";
    const found = wordSpans(a, b)!;
    expect(found.new.map(([f, t]) => b.slice(f, t))).toEqual(["x.y"]);
  });

  it("gives up on lines that were rewritten", () => {
    expect(wordSpans("import React from 'react';", "export default function App() {}")).toBeNull();
  });

  it("leaves equal and very long lines alone", () => {
    expect(wordSpans("same", "same")).toBeNull();
    expect(wordSpans("x".repeat(5000), "y".repeat(5000))).toBeNull();
  });
});

describe("hunkWordSpans", () => {
  it("pairs removed lines with the added lines after them, in order", () => {
    const lines = [
      line("context", "fn main() {"),
      line("del", "  let a = 1;"),
      line("del", "  let b = 2;"),
      line("add", "  let a = 10;"),
      line("add", "  let b = 20;"),
      line("add", "  let c = 30;"),
      line("context", "}"),
    ];
    const spans = hunkWordSpans(lines);
    const text = (i: number) => spans[i]?.map(([f, t]) => lines[i].text.slice(f, t));
    expect(text(1)).toEqual(["1"]);
    expect(text(3)).toEqual(["10"]);
    expect(text(2)).toEqual(["2"]);
    expect(text(4)).toEqual(["20"]);
    expect(spans[5]).toBeUndefined();
    expect(spans[0]).toBeUndefined();
  });

  it("leaves added lines with nothing removed before them alone", () => {
    expect(hunkWordSpans([line("add", "new"), line("context", "x")])).toEqual([undefined, undefined]);
  });
});
