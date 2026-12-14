import { describe, expect, it } from "vitest";
import { LANE_COLORS, laneColor } from "./colors";

describe("laneColor", () => {
  it("cycles through the palette", () => {
    const ember = LANE_COLORS.ember;
    expect(laneColor(0)).toBe(ember[0]);
    expect(laneColor(ember.length)).toBe(ember[0]);
    expect(laneColor(ember.length + 3)).toBe(ember[3]);
  });

  it("has a palette of its own for each theme", () => {
    expect(LANE_COLORS.daylight).toHaveLength(LANE_COLORS.ember.length);
    expect(laneColor(1, "daylight")).toBe(LANE_COLORS.daylight[1]);
  });
});
