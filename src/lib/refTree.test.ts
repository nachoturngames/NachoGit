import { describe, expect, it } from "vitest";
import type { RefInfo } from "../types";
import { buildTree, folderKeys } from "./refTree";

const ref = (short: string): RefInfo => ({ name: `refs/heads/${short}`, short, kind: "local", target: "abc" });

describe("buildTree", () => {
  it("nests by slash and counts every branch below a folder", () => {
    const tree = buildTree([ref("a/b/c"), ref("a/d"), ref("e")], (r) => r.short);
    expect(tree.count).toBe(3);
    expect(tree.leaves.map((l) => l.label)).toEqual(["e"]);
    const a = tree.folders.get("a");
    expect(a?.count).toBe(2);
    expect(a?.leaves.map((l) => l.label)).toEqual(["d"]);
    expect(a?.folders.get("b")?.leaves.map((l) => l.label)).toEqual(["c"]);
  });
});

describe("folderKeys", () => {
  it("names every folder above a branch", () => {
    expect([...folderKeys("local", "a/b/c")]).toEqual(["local/a", "local/a/b"]);
    expect([...folderKeys("local", "main")]).toEqual([]);
    expect([...folderKeys("local", null)]).toEqual([]);
  });
});
