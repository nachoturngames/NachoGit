import { beforeEach, describe, expect, it } from "vitest";
import type { Folder } from "../types";
import { arrange, eachOf, savedPlace, savePlace, toFetch } from "./folders";

const folder = (name: string, rest: Partial<Folder> = {}): Folder => ({
  path: `/code/${name}`,
  name,
  kind: "repository",
  main: null,
  branch: "main",
  head: "a".repeat(40),
  changes: 0,
  unpushed: 0,
  lastActivity: null,
  verdict: "safe",
  reasons: [],
  ...rest,
});

beforeEach(() => localStorage.clear());

describe("saved place", () => {
  it("round-trips, and starts empty when nothing or nonsense was saved", () => {
    expect(savedPlace()).toEqual({ parent: null, filter: "" });
    savePlace({ parent: "/code", filter: "app*" });
    expect(savedPlace()).toEqual({ parent: "/code", filter: "app*" });
    localStorage.setItem("nachogit.folders", JSON.stringify({ parent: 3 }));
    expect(savedPlace()).toEqual({ parent: null, filter: "" });
    localStorage.setItem("nachogit.folders", "{not json");
    expect(savedPlace()).toEqual({ parent: null, filter: "" });
  });
});

const folders = [
  folder("a-tree", { kind: "worktree", main: "/code/repo" }),
  folder("lone-tree", { kind: "worktree", main: "/elsewhere/other" }),
  folder("notes", { kind: "plain" }),
  folder("other-tree", { kind: "worktree", main: "/elsewhere/other" }),
  folder("repo"),
  folder("torn", { kind: "broken" }),
];

describe("arrange", () => {
  it("puts worktrees under their repository when it's listed, and plain folders apart", () => {
    const { rows, plain } = arrange(folders);
    expect(rows.map((r) => [r.folder.name, r.nested])).toEqual([
      ["lone-tree", false],
      ["other-tree", false],
      ["repo", false],
      ["a-tree", true],
      ["torn", false],
    ]);
    expect(plain.map((f) => f.name)).toEqual(["notes"]);
  });
});

describe("toFetch", () => {
  it("fetches each repository once, whether or not it's listed itself", () => {
    expect(toFetch(folders)).toEqual(["/code/repo", "/elsewhere/other"]);
  });
});

describe("eachOf", () => {
  it("does everything, no more than so many at once", async () => {
    let going = 0;
    let most = 0;
    const done: number[] = [];
    await eachOf([1, 2, 3, 4, 5], 2, async (n) => {
      most = Math.max(most, ++going);
      await Promise.resolve();
      going--;
      done.push(n);
    });
    expect(done.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });
});
