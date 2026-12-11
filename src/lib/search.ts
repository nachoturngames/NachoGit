import type { CommitRow } from "../types";

/**
 * Indexes of the commits whose summary or author contains `query`, ignoring
 * case, or whose id starts with it. A blank query matches nothing.
 */
export function findCommits(commits: CommitRow[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const found: number[] = [];
  commits.forEach((c, i) => {
    if (c.summary.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.id.startsWith(q)) {
      found.push(i);
    }
  });
  return found;
}

/**
 * The match to select after stepping `direction` from `current` (-1 for none
 * yet) among `count` matches, wrapping at either end. -1 when there are none.
 */
export function stepMatch(current: number, direction: 1 | -1, count: number): number {
  if (count === 0) return -1;
  if (current < 0) return direction > 0 ? 0 : count - 1;
  return (current + direction + count) % count;
}
