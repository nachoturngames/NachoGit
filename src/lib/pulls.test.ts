import { describe, expect, it } from "vitest";
import type { PullRequest, PullRequests, RefInfo } from "../types";
import { newPullBlocked, pullNumber, pullsByRef } from "./pulls";

const pull = (rest: Partial<PullRequest> = {}): PullRequest => ({
  kind: "github",
  project: "github.com/team/repo",
  number: 12,
  title: "Fix it",
  url: "https://github.com/team/repo/pull/12",
  draft: false,
  author: null,
  branch: "fix/it",
  base: "main",
  head: null,
  source: "team/repo",
  fork: false,
  remote: "origin",
  updated: "",
  ...rest,
});
const refs: RefInfo[] = [
  { name: "refs/heads/mine", short: "mine", kind: "local", target: "a", upstream: "origin/fix/it" },
  // Has the name, but follows something else.
  { name: "refs/heads/fix/it", short: "fix/it", kind: "local", target: "a", upstream: "fork/fix/it" },
  { name: "refs/remotes/origin/fix/it", short: "origin/fix/it", kind: "remote", target: "a", branch: "fix/it" },
  { name: "refs/remotes/fork/fix/it", short: "fork/fix/it", kind: "remote", target: "a", branch: "fix/it" },
];
const answer = (list: PullRequest[]): PullRequests => ({
  kind: "github",
  signIn: null,
  list,
  more: false,
  retryIn: null,
});

describe("pullsByRef", () => {
  it("finds the remote branch and the local ones that follow it", () => {
    expect([...pullsByRef(refs, [pull()]).keys()]).toEqual(["refs/remotes/origin/fix/it", "refs/heads/mine"]);
    expect(pullsByRef(refs, [pull({ remote: null })]).size).toBe(0);
  });
});

describe("newPullBlocked", () => {
  it("says what's in the way", () => {
    const repo = { headId: "a", refs };
    const why = (branch: string | null, busy = false) => newPullBlocked(repo, answer([pull()]), branch, busy);
    expect(why("fix/it")).toBeUndefined();
    expect(why("mine")).toBe("mine has #12 open already");
    expect(why(null)).toBe("Check out a branch to create a pull request");
    expect(why("fix/it", true)).toMatch(/^Wait/);
    expect(newPullBlocked(repo, null, "fix/it", false)).toBe("Sign in first");
  });
});

it("writes numbers as each forge does", () => {
  expect(pullNumber(pull())).toBe("#12");
  expect(pullNumber(pull({ kind: "gitlab" }))).toBe("!12");
});
