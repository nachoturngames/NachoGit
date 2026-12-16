import { describe, expect, it } from "vitest";
import { fetchDue } from "./autoFetch";

const MIN = 60_000;

describe("fetchDue", () => {
  it("fetches at once the first time, then at the interval", () => {
    expect(fetchDue(null, 2, 0, false)).toBe(true);
    expect(fetchDue(1.9 * MIN, 2, 0, false)).toBe(false);
    expect(fetchDue(2 * MIN, 2, 0, false)).toBe(true);
  });

  it("never fetches when off", () => {
    expect(fetchDue(null, 0, 0, true)).toBe(false);
    expect(fetchDue(1000 * MIN, 0, 0, true)).toBe(false);
  });

  it("waits longer after each failure, up to half an hour", () => {
    expect(fetchDue(3 * MIN, 2, 1, false)).toBe(false);
    expect(fetchDue(4 * MIN, 2, 1, false)).toBe(true);
    expect(fetchDue(29 * MIN, 2, 20, false)).toBe(false);
    expect(fetchDue(30 * MIN, 2, 20, false)).toBe(true);
  });

  it("fetches sooner on coming back to the window, but not on every switch", () => {
    expect(fetchDue(0.5 * MIN, 15, 0, true)).toBe(false);
    expect(fetchDue(1.5 * MIN, 15, 0, true)).toBe(true);
  });
});
