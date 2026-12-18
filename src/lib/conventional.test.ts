import { describe, expect, it } from "vitest";
import { typeOf, usesConventionalCommits, withType } from "./conventional";

describe("usesConventionalCommits", () => {
  it("is true when most recent summaries have a type", () => {
    expect(usesConventionalCommits(["feat: a", "fix(ui): b", "Merge branch 'x'", "chore!: c", "Tweak d"])).toBe(true);
  });

  it("is false for plain summaries, and with too few to tell", () => {
    expect(usesConventionalCommits(["Add a", "Fix b", "feat: c", "Tidy d"])).toBe(false);
    expect(usesConventionalCommits(["feat: a", "fix: b"])).toBe(false);
  });

  it("doesn't count prefixes that aren't commit types", () => {
    expect(usesConventionalCommits(["wip: a", "note: b", "todo: c"])).toBe(false);
  });
});

describe("typeOf and withType", () => {
  it("reads the type", () => {
    expect(typeOf("fix(api)!: handle nulls")).toBe("fix");
    expect(typeOf("Handle nulls")).toBe("");
  });

  it("adds, changes and removes the type, keeping the scope", () => {
    expect(withType("handle nulls", "fix")).toBe("fix: handle nulls");
    expect(withType("fix(api)!: handle nulls", "feat")).toBe("feat(api)!: handle nulls");
    expect(withType("fix: handle nulls", "")).toBe("handle nulls");
    expect(withType("", "docs")).toBe("docs: ");
  });
});
