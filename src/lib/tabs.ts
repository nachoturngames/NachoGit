const KEY = "nachogit.openTabs";

/** The repositories open in tabs when NachoGit last ran, and which tab was on screen, counting the Folders tab. */
export interface SavedTabs {
  paths: string[];
  active: number;
  /** Where the Folders tab was among them, if it was open. */
  folders?: number;
}

export function savedTabs(): SavedTabs {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (parsed && typeof parsed === "object" && "paths" in parsed && Array.isArray(parsed.paths)) {
      const paths = parsed.paths.filter((p): p is string => typeof p === "string");
      const active = "active" in parsed && typeof parsed.active === "number" ? parsed.active : 0;
      const within = (n: number, last: number) => Math.min(Math.max(0, n), Math.max(0, last));
      if ("folders" in parsed && typeof parsed.folders === "number")
        return { paths, active: within(active, paths.length), folders: within(parsed.folders, paths.length) };
      return { paths, active: within(active, paths.length - 1) };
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
