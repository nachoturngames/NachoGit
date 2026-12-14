import { describe, expect, it } from "vitest";
import type { SubmoduleInfo } from "../types";
import { outOfStep, submoduleFolder, submoduleStatus, submoduleTitle } from "./submodule";

const sub = (over: Partial<SubmoduleInfo> = {}): SubmoduleInfo => ({
  path: "vendor/lib",
  name: "lib",
  url: "https://example.com/lib.git",
  recorded: "aaaaaaa111",
  checkedOut: "aaaaaaa111",
  state: "inStep",
  changes: false,
  ...over,
});

describe("submodule helpers", () => {
  it("finds its folder with the repository's separators", () => {
    expect(submoduleFolder("/code/app", sub())).toBe("/code/app/vendor/lib");
    expect(submoduleFolder("C:\\code\\app", sub())).toBe("C:\\code\\app\\vendor\\lib");
  });

  it("sums up its state", () => {
    expect(submoduleStatus(sub())).toBe("aaaaaaa");
    expect(submoduleStatus(sub({ state: "notSetUp", checkedOut: null }))).toBe("not set up");
    expect(submoduleStatus(sub({ state: "moved", checkedOut: "b", changes: true }))).toBe("moved · changes");
    expect(submoduleStatus(sub({ state: "conflicted" }))).toBe("conflict");
  });

  it("explains where it's from and where it is", () => {
    const title = submoduleTitle(sub({ state: "moved", checkedOut: "bbbbbbb222" }));
    expect(title).toContain("From https://example.com/lib.git");
    expect(title).toContain("Recorded: aaaaaaa");
    expect(title).toContain("Checked out: bbbbbbb");
    expect(submoduleTitle(sub({ name: null, url: null }))).toContain("Not listed in .gitmodules");
    expect(submoduleTitle(sub({ url: null }))).toContain("No URL in .gitmodules");
  });

  it("lists the ones an update would change", () => {
    const subs = [
      sub({ path: "a" }),
      sub({ path: "b", state: "moved" }),
      sub({ path: "c", state: "notSetUp", checkedOut: null }),
      sub({ path: "d", state: "notSetUp", recorded: null, checkedOut: null }),
      sub({ path: "e", state: "conflicted" }),
    ];
    expect(outOfStep(subs).map((s) => s.path)).toEqual(["b", "c"]);
  });
});
