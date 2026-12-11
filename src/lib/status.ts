import type { WorkingStatus } from "../types";

/**
 * Changed files by kind, for the WIP row, each compared with HEAD: added (new
 * or untracked), deleted, and the rest. A partly staged file is classified by
 * both its staged and unstaged change, so a new file edited after staging is
 * still new.
 */
export function changeKinds(s: WorkingStatus): { added: number; modified: number; deleted: number } {
  const staged = new Map(s.staged.map((e) => [e.path, e.status]));
  const unstaged = new Map(s.unstaged.map((e) => [e.path, e.status]));
  const conflicted = new Set(s.conflicted.map((e) => e.path));
  let added = 0;
  let deleted = 0;
  let modified = 0;
  for (const path of new Set([...staged.keys(), ...unstaged.keys(), ...conflicted])) {
    const index = staged.get(path);
    const work = unstaged.get(path);
    if (conflicted.has(path)) modified++;
    // Not in HEAD: new, whatever happened to it after staging.
    else if (index === "added" || (index === undefined && work === "untracked")) added++;
    // In HEAD and gone from the working tree (a re-created file is a change).
    else if (work === "deleted" || (index === "deleted" && work !== "untracked")) deleted++;
    else modified++;
  }
  return { added, deleted, modified };
}

/** Number of distinct files with changes; a partly staged file counts once. */
export function changeCount(s: WorkingStatus | null): number {
  if (!s) return 0;
  return new Set([...s.staged, ...s.unstaged, ...s.conflicted].map((e) => e.path)).size;
}
