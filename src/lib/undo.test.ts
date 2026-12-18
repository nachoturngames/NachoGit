import { describe, expect, it } from "vitest";
import type { UndoStep } from "../types";
import {
  afterRedo,
  afterUndo,
  describeStep,
  EMPTY_HISTORY,
  HISTORY_LIMIT,
  historyTitle,
  nextStep,
  recordStep,
} from "./undo";

const id = (c: string) => c.repeat(40);

function commitStep(summary: string, amend = false): UndoStep {
  return { kind: "commit", branch: "main", before: id("a"), after: id("b"), amend, summary };
}

describe("undo history", () => {
  it("undoes, then redoes, the latest step", () => {
    const one = commitStep("one");
    const two = commitStep("two");
    let h = recordStep(recordStep(EMPTY_HISTORY, "/r", one), "/r", two);
    expect(nextStep(h, "/r", "undo")).toBe(two);
    expect(nextStep(h, "/r", "redo")).toBeNull();

    h = afterUndo(h, "/r", two);
    expect(nextStep(h, "/r", "undo")).toBe(one);
    expect(nextStep(h, "/r", "redo")).toBe(two);

    h = afterRedo(h, "/r", two);
    expect(h.undo).toEqual([one, two]);
    expect(h.redo).toEqual([]);
  });

  it("drops what could be redone when something new happens", () => {
    const one = commitStep("one");
    let h = afterUndo(recordStep(EMPTY_HISTORY, "/r", one), "/r", one);
    h = recordStep(h, "/r", commitStep("other"));
    expect(h.redo).toEqual([]);
    expect(h.undo).toHaveLength(1);
  });

  it("starts over in another repository", () => {
    const h = recordStep(recordStep(EMPTY_HISTORY, "/a", commitStep("in a")), "/b", commitStep("in b"));
    expect(h.undo).toHaveLength(1);
    expect(nextStep(h, "/a", "undo")).toBeNull();
    expect(nextStep(h, "/b", "undo")?.kind).toBe("commit");
  });

  it("ignores a finished undo that isn't the step on top", () => {
    const one = commitStep("one");
    const h = recordStep(recordStep(EMPTY_HISTORY, "/r", one), "/r", commitStep("two"));
    expect(afterUndo(h, "/r", one)).toBe(h);
    expect(afterRedo(h, "/r", one)).toBe(h);
    expect(afterUndo(h, "/elsewhere", h.undo[1])).toBe(h);
  });

  it(`keeps the last ${HISTORY_LIMIT} steps`, () => {
    let h = EMPTY_HISTORY;
    for (let i = 0; i < HISTORY_LIMIT + 5; i++) h = recordStep(h, "/r", commitStep(String(i)));
    expect(h.undo).toHaveLength(HISTORY_LIMIT);
    expect(h.undo[0]).toMatchObject({ summary: "5" });
  });
});

describe("describeStep", () => {
  const head = (branch: string | null, c = "c") => ({ branch, id: id(c) });

  it.each<[UndoStep, string]>([
    [commitStep("Fix the build"), "commit “Fix the build”"],
    [commitStep("Fix it", true), "amend “Fix it”"],
    [{ kind: "checkout", before: head("main"), after: head("topic") }, "checkout of topic"],
    [{ kind: "checkout", before: head("main"), after: head(null, "d") }, "checkout of ddddddd"],
    [{ kind: "createBranch", name: "x", id: id("c"), config: [], switchedFrom: null }, "creating branch x"],
    [
      { kind: "createBranch", name: "x", id: id("c"), config: [], switchedFrom: head("main") },
      "creating and checking out x",
    ],
    [{ kind: "deleteBranch", name: "old", id: id("c"), config: [] }, "deleting branch old"],
    [{ kind: "createTag", name: "v1", id: id("c") }, "creating tag v1"],
    [{ kind: "deleteTag", name: "v1", id: id("c") }, "deleting tag v1"],
    [{ kind: "renameBranch", old: "a", new: "b", id: id("c") }, "renaming a to b"],
    [{ kind: "moveHead", operation: "pull", branch: "main", before: id("a"), after: id("b") }, "pull into main"],
    [{ kind: "moveHead", operation: "rebase", branch: "topic", before: id("a"), after: id("b") }, "rebase of topic"],
    [{ kind: "moveHead", operation: "merge", branch: null, before: id("a"), after: id("b") }, "merge"],
    [
      { kind: "moveHead", operation: "patch", branch: "main", before: id("a"), after: id("b") },
      "patch applied to main",
    ],
  ])("%o reads as %s", (step, text) => {
    expect(describeStep(step)).toBe(text);
  });

  it("shortens a long subject", () => {
    const text = describeStep(commitStep("x".repeat(80)));
    expect(text).toBe(`commit “${"x".repeat(49)}…”`);
  });
});

describe("historyTitle", () => {
  it("names the step, or says there's nothing", () => {
    expect(historyTitle("undo", commitStep("Fix"))).toBe("Undo commit “Fix”");
    expect(historyTitle("redo", commitStep("Fix"))).toBe("Redo commit “Fix”");
    expect(historyTitle("undo", null)).toBe("Nothing to undo");
  });
});
