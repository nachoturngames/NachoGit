import { describe, expect, it } from "vitest";
import type { WorkingStatus } from "../types";
import { syncStep, upstreamLine } from "./sync";

const status = (over: Partial<WorkingStatus> = {}): WorkingStatus => ({
  staged: [],
  unstaged: [],
  conflicted: [],
  headId: "abc",
  headBranch: "topic",
  upstream: "origin/topic",
  ahead: 0,
  behind: 0,
  operation: null,
  ...over,
});

describe("syncStep", () => {
  it.each([
    [status({ ahead: 2, behind: 3 }), "sync"],
    [status({ behind: 3 }), "pull"],
    [status({ ahead: 2 }), "push"],
    [status(), "fetch"],
    [status({ upstream: null }), "publish"],
    [status({ upstreamGone: true }), "publish"],
    [status({ upstreamGone: true, headId: null }), "fetch"],
    [status({ upstream: null, headId: null }), "fetch"],
    [status({ upstream: null, headBranch: null }), "fetch"],
    [null, "fetch"],
  ])("%#: %s", (s, kind) => {
    expect(syncStep(s).kind).toBe(kind);
  });
});

describe("upstreamLine", () => {
  const ago = Date.now() - 4 * 60_000;

  it("names just the remote when the branch has the same name there", () => {
    expect(upstreamLine(status(), ago, null)).toBe("origin · fetched 4 minutes ago");
  });

  it("names the whole upstream when it's another branch", () => {
    expect(upstreamLine(status({ upstream: "origin/main" }), ago, null)).toBe("origin/main · fetched 4 minutes ago");
    expect(upstreamLine(status({ upstream: "team/a/b", headBranch: "a/b" }), ago, null)).toMatch(/^team ·/);
  });

  it("says when there's been no fetch, or the last one failed", () => {
    expect(upstreamLine(status(), null, null)).toBe("origin · not fetched yet");
    expect(upstreamLine(status(), ago, "no network")).toBe("origin · couldn't fetch");
  });

  it("has nothing to say without a branch, and little without an upstream", () => {
    expect(upstreamLine(null, ago, null)).toBeNull();
    expect(upstreamLine(status({ headBranch: null }), ago, null)).toBeNull();
    expect(upstreamLine(status({ upstream: null }), ago, null)).toBe("no upstream yet");
    expect(upstreamLine(status({ upstream: null, noRemote: true }), ago, null)).toBe("no remote");
  });

  it("says when the branch is gone from the remote", () => {
    expect(upstreamLine(status({ upstreamGone: true }), ago, null)).toBe("origin · not on the remote");
  });
});
