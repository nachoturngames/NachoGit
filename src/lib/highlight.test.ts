import { describe, expect, it } from "vitest";
import type { Hunk, LineKind } from "../types";
import { highlight, hunkTexts, lineKinds } from "./highlight";
import { highlightTexts, HIGHLIGHTED_LANGUAGES, kindsFromHtml } from "./highlighter";

describe("kindsFromHtml", () => {
  it("marks each character, counting an escaped one once", () => {
    const html = '<span class="hljs-keyword">if</span> a &lt; <span class="hljs-string">&quot;b&quot;</span>';
    expect(kindsFromHtml(html)).toBe("kk     sss");
  });

  it("keeps line breaks inside a token, and takes the innermost kind", () => {
    const html = '<span class="hljs-string">`a\n<span class="hljs-subst">x</span>`</span>';
    expect(kindsFromHtml(html)).toBe("ss\n s");
    expect(kindsFromHtml('<span class="hljs-title class_">A</span>')).toBe("t");
    expect(kindsFromHtml('<span class="hljs-comment"><span class="hljs-unheard-of">a</span></span>')).toBe("c");
  });
});

describe("highlightTexts", () => {
  it("gives a kind for every character, whatever the text", async () => {
    const texts = ['const a = "x"; // hi', "/* open\r\n<b> & 'c' 😀\tend", ""];
    const kinds = await highlightTexts("typescript", texts);
    expect(kinds[0]).toBe("kkkkk     sss  ccccc");
    expect(kinds.map((k) => k?.length)).toEqual(texts.map((t) => t.length));
    expect(kinds[1]?.split("\n")).toHaveLength(2);
  });

  it("loads every language it lists", async () => {
    for (const language of HIGHLIGHTED_LANGUAGES) {
      expect(await highlightTexts(language, ["a = 1"])).toHaveLength(1);
    }
  }, 20_000);
});

describe("highlight", () => {
  it("leaves the text plain where there are no workers", async () => {
    expect(await highlight("a.ts", ["let a", "b"])).toEqual([null, null]);
  });
});

describe("a hunk's two sides", () => {
  const hunk = (lines: [LineKind, string][]): Hunk => ({
    id: "h",
    header: "",
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    lines: lines.map(([kind, text]) => ({ kind, text, oldNo: null, newNo: null, noNewline: false })),
  });
  const h = hunk([
    ["context", "a"],
    ["del", "b"],
    ["add", "c"],
    ["context", "d"],
  ]);

  it("are the text before and after", () => {
    expect(hunkTexts(h)).toEqual(["a\nb\nd", "a\nc\nd"]);
  });

  it("come back together line by line, the new side counting for lines on both", () => {
    expect(lineKinds(h, "1\n2\n3", "4\n5\n6")).toEqual(["4", "2", "5", "6"]);
    expect(lineKinds(h, "1\n2\n3", null)).toEqual(["1", "2", undefined, "3"]);
    expect(lineKinds(h, null, null)).toEqual([undefined, undefined, undefined, undefined]);
  });
});
