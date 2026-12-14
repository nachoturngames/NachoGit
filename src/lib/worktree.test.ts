import { describe, expect, it } from "vitest";
import type { RefInfo, WorktreeInfo } from "../types";
import {
  cantOpen,
  cantRemove,
  folderName,
  parentFolder,
  planBranch,
  suggestedFolder,
  worktreeCheckout,
  worktreeWithBranch,
} from "./worktree";

const wt = (over: Partial<WorktreeInfo> = {}): WorktreeInfo => ({
  path: "/code/app-topic",
  head: "1234567890abcdef",
  branch: "topic",
  main: false,
  bare: false,
  current: false,
  locked: null,
  prunable: null,
  ...over,
});

const local = (short: string): RefInfo => ({ name: `refs/heads/${short}`, short, kind: "local", target: "c1" });

describe("paths", () => {
  it("finds a folder's name and parent on any platform", () => {
    expect(folderName("/code/app/")).toBe("app");
    expect(folderName("C:\\code\\app")).toBe("app");
    expect(parentFolder("/code/app")).toBe("/code");
    expect(parentFolder("/code/app/")).toBe("/code");
    expect(parentFolder("/app")).toBe("/");
    expect(parentFolder("C:\\code\\app")).toBe("C:\\code");
    expect(parentFolder("C:\\app")).toBe("C:\\");
    expect(parentFolder("C:/app")).toBe("C:/");
    expect(parentFolder("app")).toBe("app");
  });

  it("suggests a folder name from the branch", () => {
    expect(suggestedFolder("app", "feature/login")).toBe("app-feature-login");
    expect(suggestedFolder("app", " fix: crash? ")).toBe("app-fix-crash");
    expect(suggestedFolder("app", "")).toBe("app-worktree");
    expect(suggestedFolder("app", "..")).toBe("app-worktree");
  });
});

describe("planBranch", () => {
  const refs = [local("main"), local("topic"), local("free")];
  const worktrees = [wt({ path: "/code/app", branch: "main", main: true, current: true }), wt()];

  it("tells a new branch from an existing one, and one that's checked out", () => {
    expect(planBranch(refs, worktrees, "  ")).toEqual({ kind: "empty" });
    expect(planBranch(refs, worktrees, "brand-new")).toEqual({ kind: "new" });
    expect(planBranch(refs, worktrees, "free")).toEqual({ kind: "existing" });
    expect(planBranch(refs, worktrees, "topic")).toEqual({ kind: "taken", where: worktrees[1] });
    // The branch checked out here can't go in another worktree either.
    expect(planBranch(refs, worktrees, "main")).toEqual({ kind: "taken", where: worktrees[0] });
  });

  it("finds the other worktree a branch is checked out in", () => {
    expect(worktreeWithBranch(worktrees, "topic")).toBe(worktrees[1]);
    expect(worktreeWithBranch(worktrees, "main")).toBeUndefined();
  });
});

describe("worktree rows", () => {
  it("says what's checked out", () => {
    expect(worktreeCheckout(wt())).toBe("topic");
    expect(worktreeCheckout(wt({ branch: null }))).toBe("1234567");
    expect(worktreeCheckout(wt({ branch: null, head: null }))).toBe("no commits");
    expect(worktreeCheckout(wt({ bare: true, branch: null, head: null }))).toBe("bare");
  });

  it("says why one can't be opened or removed", () => {
    expect(cantOpen(wt())).toBeNull();
    expect(cantOpen(wt({ current: true }))).toMatch(/this tab/);
    expect(cantOpen(wt({ prunable: "gone" }))).toMatch(/missing/);
    expect(cantOpen(wt({ bare: true }))).toMatch(/bare/);
    expect(cantRemove(wt())).toBeNull();
    expect(cantRemove(wt({ main: true }))).toMatch(/main worktree/);
    expect(cantRemove(wt({ current: true }))).toMatch(/another worktree/);
    expect(cantRemove(wt({ locked: "" }))).toMatch(/Unlock/);
  });
});
