import { useSyncExternalStore } from "react";

/** What the details of a commit show: its files, how CI went, or the rest there is to know. */
export type DetailsTab = "files" | "ci" | "info";

const KEY = "nachogit.detailsTab";

function saved(): DetailsTab {
  try {
    const tab = localStorage.getItem(KEY);
    if (tab === "ci" || tab === "info") return tab;
  } catch {
    // Storage blocked: use the default.
  }
  return "files";
}

// One value for every commit, so going through them compares the same thing.
let current: DetailsTab | null = null;
const listeners = new Set<() => void>();

export function detailsTab(): DetailsTab {
  return (current ??= saved());
}

export function setDetailsTab(tab: DetailsTab) {
  current = tab;
  try {
    localStorage.setItem(KEY, tab);
  } catch {
    // Not remembered; fine.
  }
  listeners.forEach((listener) => listener());
}

export function useDetailsTab(): DetailsTab {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, detailsTab);
}
