import { describe, expect, it } from "vitest";
import type { CommitRow } from "../types";
import { findCommits, mergeMatches, stepMatch } from "./search";

const commit = (id: string, summary: string, author: string): CommitRow => ({
  id,
  summary,
  author,
  time: 0,
  col: 0,
  color: 0,
  merge: false,
});

const commits = [
  commit("a1b2c3d4", "Fix the push dialog", "Ana Lopez"),
  commit("b2c3d4e5", "Add graph search", "Bo Chen"),
  commit("c3d4e5f6", "Merge branch 'fix-search'", "Ana Lopez"),
];

describe("findCommits", () => {
  it("matches summaries and authors, ignoring case", () => {
    expect(findCommits(commits, "SEARCH")).toEqual([1, 2]);
    expect(findCommits(commits, "ana")).toEqual([0, 2]);
  });

  it("matches the start of an id only", () => {
    expect(findCommits(commits, "b2c3")).toEqual([1]);
    expect(findCommits(commits, "d4e5")).toEqual([]);
  });

  it("ignores surrounding spaces, and matches nothing when blank", () => {
    expect(findCommits(commits, "  fix  ")).toEqual([0, 2]);
    expect(findCommits(commits, "   ")).toEqual([]);
  });
});

describe("mergeMatches", () => {
  const rows = new Map(commits.map((c, i) => [c.id, i]));

  it("adds commits in graph order, once, and skips ones that aren't in the graph", () => {
    expect(mergeMatches([1], ["c3d4e5f6", "b2c3d4e5", "a1b2c3d4", "gone"], rows)).toEqual([0, 1, 2]);
  });

  it("gives back the same list when nothing is new", () => {
    const found = [0, 2];
    expect(mergeMatches(found, ["a1b2c3d4"], rows)).toBe(found);
  });
});

describe("stepMatch", () => {
  it("starts at the first match going forward and the last going back", () => {
    expect(stepMatch(-1, 1, 3)).toBe(0);
    expect(stepMatch(-1, -1, 3)).toBe(2);
  });

  it("wraps around at either end", () => {
    expect(stepMatch(2, 1, 3)).toBe(0);
    expect(stepMatch(0, -1, 3)).toBe(2);
    expect(stepMatch(1, 1, 3)).toBe(2);
  });

  it("is -1 when nothing matches", () => {
    expect(stepMatch(-1, 1, 0)).toBe(-1);
  });
});
