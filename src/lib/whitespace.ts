import { useSyncExternalStore } from "react";

const KEY = "nachogit.ignoreWhitespace";

function saved(): boolean {
  try {
    return localStorage.getItem(KEY) === "yes";
  } catch {
    // Storage blocked: use the default.
    return false;
  }
}

// One value for every tab, so a change in one applies to all.
let current: boolean | null = null;
const listeners = new Set<() => void>();

/** Whether diffs leave out changes in whitespace alone. */
export function ignoresWhitespace(): boolean {
  return (current ??= saved());
}

export function setIgnoreWhitespace(ignore: boolean) {
  current = ignore;
  try {
    localStorage.setItem(KEY, ignore ? "yes" : "no");
  } catch {
    // Not remembered; fine.
  }
  listeners.forEach((listener) => listener());
}

export function useIgnoreWhitespace(): boolean {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, ignoresWhitespace);
}
