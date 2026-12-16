import { describe, expect, it } from "vitest";
import type { RefInfo, RepoOperation } from "../types";
import { inSentence, resolverTitle, sideNames } from "./conflictSides";

const id = (c: string) => c.repeat(40);
const refs: RefInfo[] = [
  { name: "refs/remotes/origin/main", short: "origin/main", kind: "remote", target: id("b") },
  { name: "refs/heads/main", short: "main", kind: "local", target: id("a") },
  { name: "refs/heads/feature", short: "feature", kind: "local", target: id("c") },
];
const op = (o: Partial<RepoOperation>): RepoOperation => ({
  kind: "merge",
  branch: null,
  message: null,
  step: null,
  total: null,
  ...o,
});
const title = (o: RepoOperation | null, head: string | null = "main", label?: string) =>
  resolverTitle(o, sideNames(o, head, refs, label))
    .map((p) => p.text)
    .join("");

describe("naming the sides of a conflict", () => {
  it("names both branches of a merge", () => {
    const merge = op({ message: "Merge branch 'feature'", commit: id("c") });
    const sides = sideNames(merge, "main", refs);
    expect(sides.ours).toMatchObject({ name: "main", role: "the branch you're on" });
    expect(sides.theirs).toMatchObject({ name: "feature", role: "being merged in" });
    expect(title(merge)).toBe("Merging feature into main");
  });

  it("tells a pulled branch from the local one of the same name", () => {
    const pull = op({ message: "Merge branch 'main' of github.com:me/repo", commit: id("b") });
    expect(sideNames(pull, "main", refs).theirs.name).toBe("origin/main");
    // Nor is it another local branch that happens to be there.
    const backup: RefInfo = { name: "refs/heads/backup", short: "backup", kind: "local", target: id("b") };
    expect(sideNames(pull, "main", [backup, ...refs]).theirs.name).toBe("origin/main");
  });

  it("falls back to the message, then the commit", () => {
    expect(sideNames(op({ message: "Merge branch 'gone'", commit: id("d") }), "main", refs).theirs.name).toBe("gone");
    expect(sideNames(op({ message: "Mix it in", commit: id("d") }), "main", refs).theirs.name).toBe("ddddddd");
    expect(sideNames(op({}), null, refs).ours.name).toBe("Current commit");
  });

  it("calls a rebase's sides the branch below and your commit", () => {
    const rebase = op({
      kind: "rebase",
      branch: "feature",
      message: "Add a thing",
      commit: id("e"),
      onto: id("a"),
      step: 2,
      total: 4,
    });
    const sides = sideNames(rebase, null, refs);
    expect(sides.ours.name).toBe("main");
    expect(sides.theirs.role).toBe("your commit being replayed, eeeeeee");
    expect(inSentence(sides.theirs)).toBe("“Add a thing”");
    expect(title(rebase, null)).toBe("Rebasing feature onto main · commit 2 of 4");
  });

  it("says what a cherry-pick and a revert put against your branch", () => {
    const pick = op({ kind: "cherry-pick", message: "Add a thing", commit: id("e") });
    expect(sideNames(pick, "main", refs).theirs.role).toBe("the commit being copied, eeeeeee");
    expect(title(pick)).toBe("Cherry-picking eeeeeee onto main");
    const revert = op({ kind: "revert", message: 'Revert "Add "x" here"', commit: id("e") });
    expect(sideNames(revert, "main", refs).theirs).toMatchObject({
      name: "Before eeeeeee",
      role: 'how it was before “Add "x" here”',
    });
    expect(title(revert)).toBe("Reverting eeeeeee on main");
  });

  it("uses git's label when nothing is in progress, as after applying a stash", () => {
    expect(sideNames(null, "main", refs, "Stashed changes").theirs.name).toBe("Stashed changes");
    expect(title(null)).toBe("Resolving conflicts in main");
  });
});
