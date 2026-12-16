import { describe, expect, it } from "vitest";
import { HIGHLIGHTED_LANGUAGES } from "./highlighter";
import { KNOWN_LANGUAGES, languageOf } from "./languages";

describe("languageOf", () => {
  it("goes by the extension, ignoring case", () => {
    expect(languageOf("src/App.TSX")).toBe("typescript");
    expect(languageOf("Assets\\Player.cs")).toBe("csharp");
    expect(languageOf("a.min.js")).toBe("javascript");
  });

  it("knows some files by their whole name", () => {
    expect(languageOf("docker/Dockerfile")).toBe("dockerfile");
    expect(languageOf("CMakeLists.txt")).toBe("cmake");
    expect(languageOf(".gitconfig")).toBe("ini");
  });

  it("leaves other files plain", () => {
    for (const path of ["notes.txt", "LICENSE", ".rs", "a.rs/b", "a.constructor", ""]) {
      expect(languageOf(path)).toBeNull();
    }
  });

  it("only names languages there's a highlighter for", () => {
    expect(KNOWN_LANGUAGES.filter((l) => !HIGHLIGHTED_LANGUAGES.includes(l))).toEqual([]);
    expect(HIGHLIGHTED_LANGUAGES.filter((l) => !KNOWN_LANGUAGES.includes(l))).toEqual([]);
  });
});
