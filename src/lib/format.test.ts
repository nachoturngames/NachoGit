import { describe, expect, it } from "vitest";
import { initials, relativeTime, shortId, shortTime } from "./format";

it("says when in short", () => {
  const narrow = new Intl.RelativeTimeFormat(undefined, { style: "narrow" });
  expect(shortTime(0, 18 * 3600)).toBe(narrow.format(-18, "hour"));
  expect(shortTime(0, 30)).toBe(relativeTime(0, 30));
});

describe("relativeTime", () => {
  const now = 1_700_000_000;
  const expected = (n: number, unit: Intl.RelativeTimeFormatUnit) =>
    new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(n, unit);

  it("says now for under a minute either way", () => {
    expect(relativeTime(now - 30, now)).toBe(expected(0, "second"));
    expect(relativeTime(now + 59, now)).toBe(expected(0, "second"));
  });

  it("picks the largest whole unit", () => {
    expect(relativeTime(now - 60, now)).toBe(expected(-1, "minute"));
    expect(relativeTime(now - 3 * 3600, now)).toBe(expected(-3, "hour"));
    expect(relativeTime(now - 2 * 86400, now)).toBe(expected(-2, "day"));
    expect(relativeTime(now - 14 * 86400, now)).toBe(expected(-2, "week"));
    expect(relativeTime(now - 60 * 86400, now)).toBe(expected(-2, "month"));
    expect(relativeTime(now - 800 * 86400, now)).toBe(expected(-2, "year"));
  });

  it("rounds to the nearest unit", () => {
    expect(relativeTime(now - 100 * 60, now)).toBe(expected(-2, "hour"));
  });

  it("handles times in the future, such as a skewed clock", () => {
    expect(relativeTime(now + 2 * 3600, now)).toBe(expected(2, "hour"));
  });
});

describe("shortId", () => {
  it("keeps the first seven characters", () => {
    expect(shortId("0123456789abcdef")).toBe("0123456");
    expect(shortId("abc")).toBe("abc");
  });
});

describe("initials", () => {
  it("takes the first letters of the first and last words", () => {
    expect(initials("Ana Lopez")).toBe("AL");
    expect(initials("ana maría lópez garcía")).toBe("AG");
  });

  it("takes one letter from a single name", () => {
    expect(initials("  linus ")).toBe("L");
  });

  it("falls back to ? for an empty name", () => {
    expect(initials("")).toBe("?");
    expect(initials("   ")).toBe("?");
  });
});
