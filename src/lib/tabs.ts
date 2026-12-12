const KEY = "nachogit.openTabs";

/** The repositories open in tabs when NachoGit last ran, and which was on screen. */
export interface SavedTabs {
  paths: string[];
  active: number;
}

export function savedTabs(): SavedTabs {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (parsed && typeof parsed === "object" && "paths" in parsed && Array.isArray(parsed.paths)) {
      const paths = parsed.paths.filter((p): p is string => typeof p === "string");
      const active = "active" in parsed && typeof parsed.active === "number" ? parsed.active : 0;
      return { paths, active: Math.min(Math.max(0, active), Math.max(0, paths.length - 1)) };
    }
  } catch {
    // Unreadable: start fresh.
  }
  return { paths: [], active: 0 };
}

/** Saves the open tabs, best effort. */
export function saveTabs(tabs: SavedTabs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(tabs));
  } catch {
    // Not remembered; the next start opens the most recent repository.
  }
}
