import type { ThemeName } from "./theme";

/** Lane colors, chosen to stay distinct from each other on each theme's background. */
export const LANE_COLORS: Record<ThemeName, string[]> = {
  ember: ["#4fc3f7", "#f06292", "#aed581", "#ffb74d", "#ba68c8", "#4db6ac", "#e57373", "#fff176", "#7986cb", "#a1887f"],
  // Darker, to read on a light background and under white initials.
  daylight: [
    "#0277bd",
    "#c2185b",
    "#558b2f",
    "#e65100",
    "#7b1fa2",
    "#00796b",
    "#c62828",
    "#9e7700",
    "#3949ab",
    "#6d4c41",
  ],
};

export function laneColor(index: number, theme: ThemeName = "ember"): string {
  const colors = LANE_COLORS[theme];
  return colors[index % colors.length];
}

/** The graph's other colors, which the canvas can't take from CSS. */
export interface GraphColors {
  /** The working-changes node: the brand color (`--brand-fill` in App.css). */
  wip: string;
  /** Behind the working-changes ring (`--bg`). */
  background: string;
  /** The ring around HEAD's node, and around the selected one. */
  head: string;
  selected: string;
  /** Author initials on a node. */
  initials: string;
}

export const GRAPH_COLORS: Record<ThemeName, GraphColors> = {
  ember: { wip: "#f5b82e", background: "#1b1d21", head: "#ffffff", selected: "#8b909a", initials: "#16181c" },
  daylight: { wip: "#e8a317", background: "#fbfaf7", head: "#1f1d1a", selected: "#6b665d", initials: "#ffffff" },
};
