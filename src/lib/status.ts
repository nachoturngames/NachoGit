import type { WorkingStatus } from "../types";

/** Changed files by kind, for the WIP row: added (new or untracked), deleted, and the rest. */
export function changeKinds(s: WorkingStatus): { added: number; modified: number; deleted: number } {
  const kinds = new Map<string, string>();
  for (const e of [...s.unstaged, ...s.staged, ...s.conflicted]) {
    if (!kinds.has(e.path)) kinds.set(e.path, e.status);
  }
  let added = 0;
  let deleted = 0;
  for (const k of kinds.values()) {
    if (k === "added" || k === "untracked") added++;
    else if (k === "deleted") deleted++;
  }
  return { added, deleted, modified: kinds.size - added - deleted };
}

/** Number of distinct files with changes; a partly staged file counts once. */
export function changeCount(s: WorkingStatus | null): number {
  if (!s) return 0;
  return new Set([...s.staged, ...s.unstaged, ...s.conflicted].map((e) => e.path)).size;
}
