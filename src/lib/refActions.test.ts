import { describe, expect, it } from "vitest";
import type { RefInfo } from "../types";
import { branchActions, dropActions } from "./refActions";

const local = (short: string): RefInfo => ({ name: `refs/heads/${short}`, short, kind: "local", target: "c1" });
const remote = (short: string): RefInfo => ({ name: `refs/remotes/${short}`, short, kind: "remote", target: "c2" });
const tag = (short: string): RefInfo => ({ name: `refs/tags/${short}`, short, kind: "tag", target: "c3" });

const labels = (actions: { label: string }[]) => actions.map((a) => a.label);

describe("dropActions", () => {
  it("offers merging into a local branch and rebasing a local branch", () => {
    const actions = dropActions(local("feature"), local("main"), "main");
    expect(labels(actions)).toEqual([
      "Merge feature into main",
      "Merge feature into main (no fast-forward)",
      "Rebase feature onto main",
    ]);
    expect(actions[0]).toMatchObject({ op: "merge", source: "refs/heads/feature", into: "main", noFf: false });
    expect(actions[1]).toMatchObject({ op: "merge", noFf: true });
    expect(actions[2]).toMatchObject({ op: "rebase", branch: "feature", onto: "refs/heads/main" });
  });

  it("says when merging checks out the target first", () => {
    expect(dropActions(local("feature"), local("main"), "main")[0].title).not.toMatch(/Checks out/);
    expect(dropActions(local("feature"), local("main"), "feature")[0].title).toMatch(/Checks out main first/);
  });

  it("only merges a remote branch or tag, and only rebases onto one", () => {
    expect(labels(dropActions(remote("origin/main"), local("main"), "main"))).toEqual([
      "Merge origin/main into main",
      "Merge origin/main into main (no fast-forward)",
    ]);
    expect(labels(dropActions(local("feature"), tag("v1"), null))).toEqual(["Rebase feature onto v1"]);
    expect(dropActions(tag("v1"), remote("origin/main"), "main")).toEqual([]);
  });

  it("offers nothing for a ref dropped on itself", () => {
    expect(dropActions(local("main"), local("main"), "main")).toEqual([]);
  });
});

describe("branchActions", () => {
  it("merges the ref into the checked-out branch and rebases that branch onto it", () => {
    const actions = branchActions(remote("origin/main"), "feature");
    expect(labels(actions)).toEqual([
      "Merge origin/main into feature",
      "Merge origin/main into feature (no fast-forward)",
      "Rebase feature onto origin/main",
    ]);
    expect(actions[2]).toMatchObject({ op: "rebase", branch: "feature", onto: "refs/remotes/origin/main" });
  });

  it("offers nothing on the checked-out branch or with a detached HEAD", () => {
    expect(branchActions(local("main"), "main")).toEqual([]);
    expect(branchActions(local("main"), null)).toEqual([]);
  });
});
