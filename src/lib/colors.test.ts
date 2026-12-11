import { describe, expect, it } from "vitest";
import { LANE_COLORS, laneColor } from "./colors";

describe("laneColor", () => {
  it("cycles through the palette", () => {
    expect(laneColor(0)).toBe(LANE_COLORS[0]);
    expect(laneColor(LANE_COLORS.length)).toBe(LANE_COLORS[0]);
    expect(laneColor(LANE_COLORS.length + 3)).toBe(LANE_COLORS[3]);
  });
});
