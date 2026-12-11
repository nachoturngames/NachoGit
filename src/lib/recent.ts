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

/** Moves `path` to the front of the recent list. */
export function rememberRepo(path: string): string[] {
  const next = [path, ...recentRepos().filter((p) => p !== path)].slice(0, MAX);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}

export function forgetRepo(path: string): string[] {
  const next = recentRepos().filter((p) => p !== path);
  localStorage.setItem(KEY, JSON.stringify(next));
  return next;
}
