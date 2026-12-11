const KEY = "nachogit.recentRepos";
const MAX = 8;

export function recentRepos(): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** Saves the list, best effort: full or blocked storage just means it isn't remembered. */
function save(list: string[]): string[] {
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
