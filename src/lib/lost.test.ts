import { describe, expect, it } from "vitest";
import { whyLost } from "./lost";

describe("whyLost", () => {
  it("says what moved HEAD off the commit", () => {
    const why = (action: string) => whyLost({ stash: false, left: { action, time: 0 } });
    expect(why("reset: moving to HEAD~1")).toBe("Left behind by a reset");
    expect(why("commit (amend): Fix it")).toBe("Amended");
    expect(why("rebase (start): checkout main")).toBe("Replaced by a rebase");
    expect(why("checkout: moving from a to b")).toBe("Last checked out");
    expect(why("NachoGit: undo commit")).toBe("Undone");
    expect(why("merge dev: Fast-forward")).toBe("Left behind");
  });

  it("only knows when others were made", () => {
    expect(whyLost({ stash: false, left: null })).toBe("Made");
    expect(whyLost({ stash: true, left: null })).toBe("Stash made");
  });
});
