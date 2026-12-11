const KEY = "nachogit.recentRepos";
const MAX = 8;

/**
 * The list as last saved. Kept in memory so that when storage writes fail,
 * each change still builds on the previous one instead of on stale storage.
 */
let current: string[] | null = null;

export function recentRepos(): string[] {
  if (current) return current;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    current = Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    current = [];
  }
  return current;
}

/** Saves the list, best effort: full or blocked storage just means it isn't remembered. */
function save(list: string[]): string[] {
  current = list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Keep the in-memory list; it just won't survive a restart.
  }
  return list;
}

/** Moves `path` to the front of the recent list. */
export function rememberRepo(path: string): string[] {
  return save([path, ...recentRepos().filter((p) => p !== path)].slice(0, MAX));
}

export function forgetRepo(path: string): string[] {
  return save(recentRepos().filter((p) => p !== path));
}
