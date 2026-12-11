/** Lane colors, chosen to stay distinct from each other on the dark background. */
export const LANE_COLORS = [
  "#4fc3f7",
  "#f06292",
  "#aed581",
  "#ffb74d",
  "#ba68c8",
  "#4db6ac",
  "#e57373",
  "#fff176",
  "#7986cb",
  "#a1887f",
];

export function laneColor(index: number): string {
  return LANE_COLORS[index % LANE_COLORS.length];
}
