import { describe, expect, it } from "vitest";
import type { MissingMeta } from "../types";
import { metaWarning } from "./unity";

const missing = (file: string, problem: MissingMeta["problem"]): MissingMeta => ({
  file,
  meta: `${file}.meta`,
  problem,
});

describe("metaWarning", () => {
  it("names a file that's alone", () => {
    expect(metaWarning([missing("Assets/Art/a.png", "notStaged")])).toBe(
      "a.png is staged without a .meta, so whatever uses it may lose it.",
    );
  });

  it("says where a .meta that isn't there comes from, and what's left of deleted files", () => {
    const all = [
      missing("Assets/a.cs", "notMade"),
      missing("Assets/b", "notStaged"),
      missing("Assets/c", "leftBehind"),
    ];
    expect(metaWarning(all)).toBe(
      "2 files or folders are staged without a .meta, so whatever uses them may lose it. " +
        "Open the project in Unity to have it made. c is deleted, but its .meta stays.",
    );
  });
});
