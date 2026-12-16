import { describe, expect, it } from "vitest";
import type { RefInfo, RemoteInfo, RepoSnapshot } from "../types";
import { branchesByRemote, goesWithRemote, withoutSecrets } from "./remotes";

const remote = (name: string): RemoteInfo => ({ name, url: `https://example.com/${name}.git`, pushUrl: null });
const ref = (kind: RefInfo["kind"], short: string, upstream: string | null = null): RefInfo => ({
  name: short,
  short,
  kind,
  target: "c1",
  upstream,
});

describe("branchesByRemote", () => {
  it("groups branches by remote, including ones with slashes, none, or no remote any more", () => {
    const refs = [
      ref("local", "main"),
      ref("remote", "team/up/topic/a"),
      ref("remote", "team/main"),
      ref("remote", "gone/main"),
    ];
    const groups = branchesByRemote(refs, [remote("team"), remote("team/up"), remote("empty")]);
    expect(groups.map(([name, list]) => [name, list.map((r) => r.short)])).toEqual([
      ["empty", []],
      ["gone", ["gone/main"]],
      ["team", ["team/main"]],
      ["team/up", ["team/up/topic/a"]],
    ]);
  });
});

describe("goesWithRemote", () => {
  it("counts its branches and names the local ones that track it", () => {
    const repo = {
      remotes: [remote("origin"), remote("origin2")],
      refs: [
        ref("remote", "origin/main"),
        ref("remote", "origin2/main"),
        ref("local", "main", "origin/main"),
        ref("local", "other", "origin2/main"),
        ref("local", "mine"),
      ],
    } as RepoSnapshot;
    expect(goesWithRemote(repo, "origin")).toEqual({ branches: 1, tracking: ["main"] });
  });
});

describe("withoutSecrets", () => {
  it.each([
    ["https://me:token@example.com/a.git", "https://***@example.com/a.git"],
    ["https://token@example.com/a.git", "https://***@example.com/a.git"],
    ["ssh://git@example.com/a.git", "ssh://git@example.com/a.git"],
    ["git@example.com:a.git", "git@example.com:a.git"],
    ["https://example.com/a@b.git", "https://example.com/a@b.git"],
  ])("shows %s as %s", (url, shown) => expect(withoutSecrets(url)).toBe(shown));
});
