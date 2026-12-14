import { describe, expect, it } from "vitest";
import { fuzzyMatch, fuzzyMatchPath } from "./fuzzy";

describe("fuzzyMatch", () => {
  it("matches everything with a blank query", () => {
    expect(fuzzyMatch("Push", "  ")).toEqual({ score: 0, positions: [] });
  });

  it("matches a phrase in one piece, ignoring case", () => {
    expect(fuzzyMatch("Fetch all remotes", "ALL re")?.positions).toEqual([6, 7, 8, 10, 11]);
  });

  it("matches the starts of words", () => {
    expect(fuzzyMatch("Check out main", "co main")?.positions).toEqual([0, 6, 10, 11, 12, 13]);
    expect(fuzzyMatch("CommitGraph", "cg")?.positions).toEqual([0, 6]);
  });

  it("finds the word starts past an earlier, scattered way to match", () => {
    expect(fuzzyMatch("aab-AbleCat.ts", "abc")?.positions).toEqual([4, 5, 8]);
  });

  it("needs the characters in order", () => {
    expect(fuzzyMatch("Push", "hsup")).toBeNull();
  });

  it("refuses a match scattered through the middles of words", () => {
    expect(fuzzyMatch("Stash changes", "tahn")).toBeNull();
  });

  it("ranks a whole-word match above a scattered one", () => {
    const whole = fuzzyMatch("Pull (rebase)", "rebase");
    const loose = fuzzyMatch("Redo creating branch", "rebase");
    expect(whole && loose ? whole.score > loose.score : whole !== null).toBe(true);
  });
});

describe("fuzzyMatchPath", () => {
  it("prefers a match in the file's name", () => {
    const name = fuzzyMatchPath("src/components/Toolbar.tsx", "toolbar");
    const folder = fuzzyMatchPath("src/toolbar-old/index.ts", "toolbar");
    expect(name?.positions).toEqual([15, 16, 17, 18, 19, 20, 21]);
    expect(name!.score).toBeGreaterThan(folder!.score);
  });

  it("falls back to the whole path", () => {
    expect(fuzzyMatchPath("src/lib/graph.ts", "lib/gr")?.positions).toEqual([4, 5, 6, 7, 8, 9]);
  });
});
