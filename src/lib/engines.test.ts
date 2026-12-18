import { describe, expect, it } from "vitest";
import type { EngineProject } from "../types";
import { needsSetUp, setUpSummary } from "./engines";

const project = (over: Partial<EngineProject>): EngineProject => ({
  engine: "godot",
  path: "",
  unignored: [],
  notInLfs: [],
  ...over,
});

describe("setting up a Godot or Unreal project", () => {
  it("is needed while something is left to ignore or store with LFS", () => {
    expect(needsSetUp(project({}))).toBe(false);
    expect(needsSetUp(project({ unignored: [".godot/"] }))).toBe(true);
    expect(needsSetUp(project({ notInLfs: ["*.umap"] }))).toBe(true);
  });

  it("says what it does", () => {
    expect(setUpSummary(project({ unignored: [".godot/"] }))).toBe(
      "This is a Godot project. NachoGit can ignore .godot/, which the editor makes.",
    );
    expect(
      setUpSummary(
        project({
          engine: "unreal",
          path: "Game",
          unignored: ["Binaries/", "Intermediate/", "Saved/"],
          notInLfs: ["*.uasset", "*.umap"],
        }),
      ),
    ).toBe(
      "This is an Unreal project in Game. NachoGit can ignore Binaries/, Intermediate/ and Saved/, which the editor " +
        "makes, and store *.uasset and *.umap files with Git LFS, so they can be locked.",
    );
  });
});
