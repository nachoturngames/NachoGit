import type { WorkingStatus } from "../types";

/** Number of distinct files with changes; a partly staged file counts once. */
export function changeCount(s: WorkingStatus | null): number {
  if (!s) return 0;
  return new Set([...s.staged, ...s.unstaged, ...s.conflicted].map((e) => e.path)).size;
}
