import { describe, expect, it } from "vitest";
import { draftMessage, EMPTY_DRAFT, withoutAmend } from "./draft";

describe("draftMessage", () => {
  it("joins the summary and description with a blank line", () => {
    expect(draftMessage({ ...EMPTY_DRAFT, summary: " Fix it ", description: "\nBecause.\n" })).toBe(
      "Fix it\n\nBecause.",
    );
  });

  it("is just the summary without a description", () => {
    expect(draftMessage({ ...EMPTY_DRAFT, summary: "Fix it" })).toBe("Fix it");
  });
});

describe("withoutAmend", () => {
  it("drops a prefilled message the user hasn't edited", () => {
    const d = { summary: "Old", description: "Body", amend: true, amendSource: "Old\n\nBody\n" };
    expect(withoutAmend(d)).toBe(EMPTY_DRAFT);
  });

  it("keeps a message the user edited", () => {
    const d = { summary: "New", description: "Body", amend: true, amendSource: "Old\n\nBody" };
    expect(withoutAmend(d)).toEqual({ summary: "New", description: "Body", amend: false, amendSource: null });
  });

  it("keeps a message typed before amend was turned on", () => {
    const d = { summary: "Mine", description: "", amend: true, amendSource: null };
    expect(withoutAmend(d)).toEqual({ summary: "Mine", description: "", amend: false, amendSource: null });
  });
});
