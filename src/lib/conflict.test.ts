import { describe, expect, it } from "vitest";
import type { ConflictFile } from "../types";
import { compose, conflictsOf, picked, pickOf, textToLines, linesToText, type Conflict } from "./conflict";

const conflict: Conflict = {
  kind: "conflict",
  ours: ["main"],
  base: null,
  theirs: ["feature 1", "feature 2"],
  oursLabel: "HEAD",
  theirsLabel: "feature",
};

const file: ConflictFile = {
  path: "a.txt",
  inOurs: true,
  inTheirs: true,
  submodule: false,
  regions: [{ kind: "common", lines: ["one"] }, conflict, { kind: "common", lines: ["three"] }, conflict],
  reason: null,
  crlf: false,
  finalNewline: true,
  fingerprint: "f",
};

describe("conflict picks", () => {
  it("gives each side, or both in either order", () => {
    expect(picked(conflict, "ours")).toEqual(["main"]);
    expect(picked(conflict, "theirs")).toEqual(["feature 1", "feature 2"]);
    expect(picked(conflict, "both")).toEqual(["main", "feature 1", "feature 2"]);
    expect(picked(conflict, "both-reversed")).toEqual(["feature 1", "feature 2", "main"]);
  });

  it("tells which pick gave a result, and none once it's edited", () => {
    expect(pickOf(conflict, null)).toBeNull();
    expect(pickOf(conflict, ["main", "feature 1", "feature 2"])).toBe("both");
    expect(pickOf(conflict, ["main!"])).toBeNull();
    // With an empty side, "ours" wins over "both".
    const empty = { ...conflict, ours: [] };
    expect(pickOf(empty, ["feature 1", "feature 2"])).toBe("theirs");
  });
});

describe("compose", () => {
  it("waits until every conflict is resolved", () => {
    expect(conflictsOf(file.regions ?? [])).toHaveLength(2);
    expect(compose(file, [["x"], null])).toBeNull();
  });

  it("joins common lines and resolutions, keeping the final line break", () => {
    expect(compose(file, [["two"], []])).toBe("one\ntwo\nthree\n");
    expect(compose({ ...file, finalNewline: false }, [["two"], ["four"]])).toBe("one\ntwo\nthree\nfour");
    // Nothing left at all: an empty file, not a lone line break.
    expect(compose({ ...file, regions: [conflict] }, [[]])).toBe("");
  });

  it("round-trips the result box, where empty means no lines", () => {
    expect(textToLines("")).toEqual([]);
    expect(textToLines("a\n")).toEqual(["a", ""]);
    expect(linesToText(textToLines("a\n\nb"))).toBe("a\n\nb");
  });
});

describe("compose with long runs of lines", () => {
  it("doesn't overflow the call stack", () => {
    const lines = Array.from({ length: 300_000 }, () => "");
    const big: ConflictFile = { ...file, regions: [{ kind: "common", lines }, conflict] };
    expect(compose(big, [lines])?.length).toBe(600_000);
  });
});
