import { describe, expect, it } from "vitest";
import type { StatusEntry } from "../types";
import { discardPrompt } from "./discard";

const entry = (path: string, status: StatusEntry["status"]): StatusEntry => ({ path, oldPath: null, status });

describe("discardPrompt", () => {
  it("asks to delete a single new file", () => {
    const p = discardPrompt([entry("src/new.ts", "untracked")]);
    expect(p.title).toBe("Delete new.ts?");
    expect(p.confirmLabel).toBe("Delete");
    expect(p.message).toContain("src/new.ts is a new file");
  });

  it("asks to discard changes to a single tracked file", () => {
    const p = discardPrompt([entry("src/app.ts", "modified")]);
    expect(p.title).toBe("Discard changes to app.ts?");
    expect(p.confirmLabel).toBe("Discard");
    expect(p.message).toContain("staged changes stay");
  });

  it("counts changed and new files separately", () => {
    const p = discardPrompt([entry("a", "modified"), entry("b", "deleted"), entry("c", "untracked")]);
    expect(p.title).toBe("Discard 3 files?");
    expect(p.message).toBe(
      "Unstaged changes to 2 files will be lost; staged changes stay. 1 file Git isn't tracking will be deleted. " +
        "This can't be undone.",
    );
  });

  it("leaves out the part that doesn't apply", () => {
    expect(discardPrompt([entry("a", "untracked"), entry("b", "untracked")]).message).toBe(
      "2 files Git isn't tracking will be deleted. This can't be undone.",
    );
  });
});
