import { describe, expect, it } from "vitest";
import { joinPath, repoNameFromUrl } from "./clone";

describe("repoNameFromUrl", () => {
  it.each([
    ["https://github.com/team/project.git", "project"],
    ["https://github.com/team/project", "project"],
    ["https://example.com/team/project/", "project"],
    ["git@github.com:team/project.git", "project"],
    ["host:project", "project"],
    ["ssh://git@host:2222/srv/project.git", "project"],
    ["/home/ana/code/project", "project"],
    ["/home/ana/code/project/.git", "project"],
    ["C:\\code\\project", "project"],
    ["  https://example.com/a/b.git  ", "b"],
    ["", ""],
    ["https://example.com/..", ""],
  ])("%s → %s", (url, name) => {
    expect(repoNameFromUrl(url)).toBe(name);
  });
});

describe("joinPath", () => {
  it("uses the parent's separator", () => {
    expect(joinPath("/Users/ana/code", "project")).toBe("/Users/ana/code/project");
    expect(joinPath("/Users/ana/code/", "project")).toBe("/Users/ana/code/project");
    expect(joinPath("C:\\code", "project")).toBe("C:\\code\\project");
    expect(joinPath("/", "project")).toBe("/project");
  });
});
