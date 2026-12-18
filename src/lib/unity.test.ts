import { describe, expect, it } from "vitest";
import type { MissingMeta } from "../types";
import { metaWarning, stageCompanionsLabel } from "./unity";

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

describe("Godot's files", () => {
  const godot = (file: string, kind: string, problem: MissingMeta["problem"]): MissingMeta => ({
    file,
    meta: `${file}${kind}`,
    problem,
  });

  it("names the kind of file missing", () => {
    expect(metaWarning([godot("player.gd", ".uid", "notStaged")])).toBe(
      "player.gd is staged without a .uid, so whatever uses it may lose it.",
    );
    expect(metaWarning([godot("old.gd", ".uid", "leftBehind")])).toBe("old.gd is deleted, but its .uid stays.");
  });

  it("counts a file missing both kinds once", () => {
    const both = [godot("a.png", ".uid", "notStaged"), godot("a.png", ".import", "notStaged")];
    expect(metaWarning(both)).toBe("a.png is staged without a .uid or .import, so whatever uses it may lose it.");
    expect(stageCompanionsLabel(["a.png.uid", "a.png.import"], both)).toBe("Stage the .uid and .import files");
    expect(stageCompanionsLabel(["a.png.uid"], both)).toBe("Stage the .uid");
  });
});
