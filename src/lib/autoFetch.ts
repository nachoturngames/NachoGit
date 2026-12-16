import { useSyncExternalStore } from "react";

/** How often to fetch in the background, in minutes; 0 for never. */
export const AUTO_FETCH_CHOICES: { minutes: number; label: string }[] = [
  { minutes: 1, label: "Every minute" },
  { minutes: 2, label: "Every 2 minutes" },
  { minutes: 5, label: "Every 5 minutes" },
  { minutes: 15, label: "Every 15 minutes" },
  { minutes: 0, label: "Never" },
];

const DEFAULT_MINUTES = 2;
const KEY = "nachogit.autoFetch";

function saved(): number {
  try {
    const value = localStorage.getItem(KEY);
    if (value !== null && AUTO_FETCH_CHOICES.some((c) => String(c.minutes) === value)) return Number(value);
  } catch {
    // Storage blocked: use the default.
  }
  return DEFAULT_MINUTES;
}

// One value for every tab, so a change in one applies to all.
let current: number | null = null;
const listeners = new Set<() => void>();

export function autoFetchMinutes(): number {
  return (current ??= saved());
}

export function setAutoFetchMinutes(minutes: number) {
  current = minutes;
  try {
    localStorage.setItem(KEY, String(minutes));
  } catch {
    // Not remembered; fine.
  }
  listeners.forEach((listener) => listener());
}

export function useAutoFetchMinutes(): number {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, autoFetchMinutes);
}

const MINUTE = 60_000;
/** Coming back to the window fetches if the last time was longer ago than this. */
const STALE = MINUTE;
/** The longest wait between tries while fetching fails, unless the interval is longer. */
const MAX_BACKOFF = 30 * MINUTE;

/**
 * Whether it's time to fetch, `since` ms after the last try (null if there
 * was none). Each failure in a row doubles the wait, so a remote that can't
 * be reached isn't hammered; `returning` to the window tries sooner.
 */
export function fetchDue(since: number | null, minutes: number, failures: number, returning: boolean): boolean {
  if (minutes <= 0) return false;
  if (since === null) return true;
  const interval = minutes * MINUTE;
  if (returning && since >= Math.min(interval, STALE)) return true;
  return since >= Math.max(interval, Math.min(interval * 2 ** failures, MAX_BACKOFF));
}
