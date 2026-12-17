import { describe, expect, it } from "vitest";
import { plainText, startOf } from "./markup";

describe("plainText", () => {
  it("takes out Markdown's markup", () => {
    expect(plainText("<!-- note -->## What's new\r\n\r\n\n\n- **Faster** `a_b`, see [the docs](https://a.b/c)")).toBe(
      "What's new\n\n- Faster a_b, see the docs",
    );
    expect(plainText("> [!WARNING]\n> ## Limit reached")).toBe("> Warning\n> Limit reached");
    expect(plainText("| File | Why |\n|:--|---|\n| **a** <br> b | c |")).toBe("File · Why\n\na   b · c");
  });

  it("takes out HTML's, and keeps what's in it", () => {
    expect(
      plainText("<details>\n<summary><strong>More</strong></summary>\n<ul><li>one</li><li>two</li></ul></details>"),
    ).toBe("More\n\n- one\n- two");
    expect(plainText("a &lt;b&gt; &amp;lt;")).toBe("a <b> &lt;");
  });

  it("says where a picture is, unless it's only there for looks", () => {
    expect(plainText('<img width="9" alt="Image" src="x">')).toBe("(image)");
    expect(plainText("[![Passing](a.svg)](b) ![](c)")).toBe("(image: Passing)");
    expect(plainText('<img src="x" alt="">ok')).toBe("ok");
  });

  it("leaves code, and what only looks like markup", () => {
    expect(plainText("```html\n<b>**x**</b>\n```\n`<br>` and **`y`**")).toBe("<b>**x**</b>\n<br> and y");
    expect(plainText("if a < b and c > d, 2 ** 3, __init__, #12")).toBe("if a < b and c > d, 2 ** 3, __init__, #12");
  });

  it("isn't slow on markup that never ends", () => {
    const before = performance.now();
    for (const s of ["<", "<a ", "[", "[a](", "**", "`", "```\n", "<!--", "![", " "])
      plainText(`x${s.repeat(50_000)}x`);
    expect(performance.now() - before).toBeLessThan(2000);
  });
});

describe("startOf", () => {
  it("cuts a long text at the end of a line or a word", () => {
    expect(startOf("1\n2\n3\n4\n5\n6", 2)).toBe("1\n2…");
    expect(startOf("One.\n\nTwo\nthree\nfour\nfive\nsix", 2)).toBe("One…");
    expect(startOf("word ".repeat(100), 1)).toMatch(/^(word ){10,11}word…$/);
  });

  it("leaves a text that's short, or only just too long", () => {
    expect(startOf("1\n2", 2)).toBeNull();
    expect(startOf("1\n2\n3", 2)).toBeNull();
  });
});
