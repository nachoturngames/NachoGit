import { describe, expect, it } from "vitest";
import { formatSize, suggestedPattern, trackedBy } from "./lfs";

describe("lfs helpers", () => {
  it("formats sizes", () => {
    expect(formatSize(1)).toBe("1 byte");
    expect(formatSize(340)).toBe("340 bytes");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(12.3 * 1024 * 1024)).toBe("12 MB");
    expect(formatSize(5 * 1024 ** 3)).toBe("5.0 GB");
  });

  it("suggests a pattern by extension, or the path itself", () => {
    expect(suggestedPattern("art/cover.psd")).toBe("*.psd");
    expect(suggestedPattern("bin/tool")).toBe("bin/tool");
    expect(suggestedPattern(".env")).toBe(".env");
    expect(suggestedPattern("trailing.")).toBe("trailing.");
    expect(suggestedPattern("[draft]")).toBe("\\[draft\\]");
    expect(suggestedPattern("art/a.p?d")).toBe("art/a.p\\?d");
  });

  it("finds the pattern that already tracks a file", () => {
    expect(trackedBy(["*.psd", "bin/tool"], "art/cover.psd")).toBe("*.psd");
    expect(trackedBy(["*.psd", "bin/tool"], "bin/tool")).toBe("bin/tool");
    expect(trackedBy(["*.psd", "art/*.png"], "art/a.png")).toBeUndefined();
    expect(trackedBy(["*.psd"], "a.psdx")).toBeUndefined();
    // A pattern with glob characters isn't the file of that name.
    expect(trackedBy(["[draft]"], "[draft]")).toBeUndefined();
    expect(trackedBy(["\\[draft\\]"], "[draft]")).toBe("\\[draft\\]");
  });
});
