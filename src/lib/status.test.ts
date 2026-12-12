import { describe, expect, it } from "vitest";
import type { ChangeKind, StatusEntry, WorkingStatus } from "../types";
import { changeCount, changeKinds } from "./status";

const entry = (path: string, status: ChangeKind): StatusEntry => ({ path, oldPath: null, status });

function working(parts: Partial<Pick<WorkingStatus, "staged" | "unstaged" | "conflicted">>): WorkingStatus {
  return {
    staged: [],
    unstaged: [],
    conflicted: [],
    headId: "abc",
    headBranch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: null,
    ...parts,
  };
}

describe("changeKinds", () => {
  it("is all zeros for a clean tree", () => {
    expect(changeKinds(working({}))).toEqual({ added: 0, modified: 0, deleted: 0 });
  });

  it("counts untracked and staged new files as added", () => {
    const s = working({ staged: [entry("a", "added")], unstaged: [entry("b", "untracked")] });
    expect(changeKinds(s)).toEqual({ added: 2, modified: 0, deleted: 0 });
  });

  it("keeps a staged new file added after it's edited again", () => {
    const s = working({ staged: [entry("a", "added")], unstaged: [entry("a", "modified")] });
    expect(changeKinds(s)).toEqual({ added: 1, modified: 0, deleted: 0 });
  });

  it("counts a staged new file that was then deleted from disk as added, not deleted", () => {
    const s = working({ staged: [entry("a", "added")], unstaged: [entry("a", "deleted")] });
    expect(changeKinds(s)).toEqual({ added: 1, modified: 0, deleted: 0 });
  });

  it("counts deletions staged or not", () => {
    const s = working({ staged: [entry("a", "deleted")], unstaged: [entry("b", "deleted")] });
    expect(changeKinds(s)).toEqual({ added: 0, modified: 0, deleted: 2 });
  });

  it("treats a staged deletion re-created on disk as a change, not a deletion", () => {
    const s = working({ staged: [entry("a", "deleted")], unstaged: [entry("a", "untracked")] });
    expect(changeKinds(s)).toEqual({ added: 0, modified: 1, deleted: 0 });
  });

  it("counts a modified file deleted from disk as deleted", () => {
    const s = working({ staged: [entry("a", "modified")], unstaged: [entry("a", "deleted")] });
    expect(changeKinds(s)).toEqual({ added: 0, modified: 0, deleted: 1 });
  });

  it("counts conflicts and renames as modified", () => {
    const s = working({
      staged: [entry("r", "renamed"), entry("c", "modified")],
      conflicted: [entry("c", "conflicted"), entry("x", "conflicted")],
    });
    expect(changeKinds(s)).toEqual({ added: 0, modified: 3, deleted: 0 });
  });
});

describe("changeCount", () => {
  it("is 0 without a status", () => {
    expect(changeCount(null)).toBe(0);
  });

  it("counts a partly staged file once", () => {
    const s = working({
      staged: [entry("a", "modified"), entry("b", "added")],
      unstaged: [entry("a", "modified"), entry("c", "untracked")],
      conflicted: [entry("d", "conflicted")],
    });
    expect(changeCount(s)).toBe(4);
  });
});
