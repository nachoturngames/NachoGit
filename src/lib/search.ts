import type { CommitRow } from "../types";

/** Lowercased "summary\nauthor" of each commit, made once per list so that typing stays instant in large ones. */
const texts = new WeakMap<CommitRow[], string[]>();

function searchable(commits: CommitRow[]): string[] {
  let all = texts.get(commits);
  if (!all) {
    all = commits.map((c) => `${c.summary}\n${c.author}`.toLowerCase());
    texts.set(commits, all);
  }
  return all;
}

/**
 * Indexes of the commits whose summary or author contains `query`, ignoring
 * case, or whose id starts with it. A blank query matches nothing.
 */
export function findCommits(commits: CommitRow[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const all = searchable(commits);
  const found: number[] = [];
  for (let i = 0; i < commits.length; i++) {
    if (all[i].includes(q) || commits[i].id.startsWith(q)) found.push(i);
  }
  return found;
}

/**
 * The rows in `found` and those of the commits `ids`, in order and without
 * repeats. Ids that have no row are left out.
 */
export function mergeMatches(found: number[], ids: Iterable<string>, rowById: Map<string, number>): number[] {
  const rows = new Set(found);
  const before = rows.size;
  for (const id of ids) {
    const row = rowById.get(id);
    if (row !== undefined) rows.add(row);
  }
  return rows.size === before ? found : [...rows].sort((a, b) => a - b);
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
