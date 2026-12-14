import { describe, expect, it } from "vitest";
import type { PlanCommit } from "../types";
import { changed, initialRows, meldTargets, moveRow, problems, toTodo, type TodoRow } from "./rebaseTodo";

const commit = (id: string): PlanCommit => ({ id, summary: id, message: `${id}\n\nbody`, author: "Ana", time: 0 });
// Oldest first, as the backend plans them.
const commits = ["a", "b", "c"].map(commit);

function rows(...actions: TodoRow["action"][]): TodoRow[] {
  return initialRows(commits).map((r, i) => ({ ...r, action: actions[i] ?? "pick" }));
}

describe("rebase todo", () => {
  it("lists newest first, and gives git oldest first", () => {
    const r = initialRows(commits);
    expect(r.map((x) => x.commit.id)).toEqual(["c", "b", "a"]);
    expect(toTodo(r)).toEqual([
      { id: "a", action: "pick", message: null },
      { id: "b", action: "pick", message: null },
      { id: "c", action: "pick", message: null },
    ]);
  });

  it("sends a reworded commit's new message, trimmed", () => {
    const r = rows("reword");
    r[0].message = "  New\n\n";
    expect(toTodo(r)[2]).toEqual({ id: "c", action: "reword", message: "New" });
  });

  it("melds into the nearest kept commit below, past dropped ones and other melds", () => {
    // c squash, b fixup, a pick: both meld into a. Shown newest first.
    expect(meldTargets(rows("squash", "fixup", "pick"))).toEqual([2, 2, null]);
    expect(meldTargets(rows("fixup", "drop", "pick"))).toEqual([2, null, null]);
  });

  it("flags a meld with nothing below it, and an empty new message", () => {
    expect(problems(rows("pick", "pick", "squash")).rows[2]).toMatch(/no kept commit below/);
    expect(problems(rows("pick", "fixup", "drop")).any).toBe(true);
    const r = rows("reword");
    r[0].message = " ";
    expect(problems(r).rows[0]).toMatch(/needs a message/);
    expect(problems(rows("squash", "pick", "drop")).any).toBe(false);
  });

  it("knows when nothing would change", () => {
    expect(changed(rows(), commits)).toBe(false);
    expect(changed(rows("drop"), commits)).toBe(true);
    expect(changed(moveRow(rows(), 0, 2), commits)).toBe(true);
    const r = rows("reword");
    expect(changed(r, commits)).toBe(false);
    r[0].message = "Other";
    expect(changed(r, commits)).toBe(true);
  });

  it("moves a row", () => {
    expect(moveRow([1, 2, 3], 0, 2)).toEqual([2, 3, 1]);
    expect(moveRow([1, 2, 3], 2, 0)).toEqual([3, 1, 2]);
    expect(moveRow([1, 2, 3], 0, 5)).toEqual([1, 2, 3]);
  });
});
