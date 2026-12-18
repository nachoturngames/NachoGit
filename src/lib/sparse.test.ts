import { describe, expect, it } from "vitest";
import { hasPickedInside, isCovered, sparseSummary, togglePicked } from "./sparse";

describe("picking folders", () => {
  it("covers a picked folder and everything in it, but not its neighbours", () => {
    const picked = new Set(["src/app"]);
    expect(isCovered("src/app", picked)).toBe(true);
    expect(isCovered("src/app/ui", picked)).toBe(true);
    expect(isCovered("src/application", picked)).toBe(false);
    expect(isCovered("src", picked)).toBe(false);
    expect(hasPickedInside("src", picked)).toBe(true);
    expect(hasPickedInside("src/app", picked)).toBe(false);
  });

  it("takes in the folders inside one when it's picked, and unpicks it", () => {
    const picked = togglePicked(new Set(["src/app", "src/lib", "docs"]), "src");
    expect([...picked].sort()).toEqual(["docs", "src"]);
    expect([...togglePicked(picked, "src")]).toEqual(["docs"]);
  });
});

describe("sparseSummary", () => {
  it("says what's checked out", () => {
    expect(sparseSummary({ cone: true, folders: [], patterns: [] })).toBe("Only the files at the top");
    expect(sparseSummary({ cone: true, folders: ["a"], patterns: [] })).toBe("1 folder checked out");
    expect(sparseSummary({ cone: false, folders: [], patterns: ["*.md", "!x"] })).toBe("Checked out by 2 patterns");
  });
});
