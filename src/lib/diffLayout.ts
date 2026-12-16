import { useSyncExternalStore } from "react";
import type { DiffLine } from "../types";

/** How a diff shows old and new lines: one under the other, or next to each other. */
export type DiffLayout = "unified" | "split";

const KEY = "nachogit.diffLayout";

function saved(): DiffLayout {
  try {
    if (localStorage.getItem(KEY) === "split") return "split";
  } catch {
    // Storage blocked: use the default.
  }
  return "unified";
}

// One value for every tab, so a change in one applies to all.
let current: DiffLayout | null = null;
const listeners = new Set<() => void>();

export function diffLayout(): DiffLayout {
  return (current ??= saved());
}

export function setDiffLayout(layout: DiffLayout) {
  current = layout;
  try {
    localStorage.setItem(KEY, layout);
  } catch {
    // Not remembered; fine.
  }
  listeners.forEach((listener) => listener());
}

export function useDiffLayout(): DiffLayout {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, diffLayout);
}

/** A row of a side-by-side diff: the indexes of the hunk's lines on it, null for an empty side. */
export interface SplitRow {
  left: number | null;
  right: number | null;
}

/** Lays a hunk's lines out side by side, with removed lines next to the added ones that follow them. */
export function splitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  for (let i = 0; i < lines.length;) {
    if (lines[i].kind === "context") {
      rows.push({ left: i, right: i });
      i++;
      continue;
    }
    const run = (kind: string) => {
      const from = i;
      while (i < lines.length && lines[i].kind === kind) i++;
      return { from, count: i - from };
    };
    const del = run("del");
    const add = run("add");
    for (let r = 0; r < Math.max(del.count, add.count); r++) {
      rows.push({ left: r < del.count ? del.from + r : null, right: r < add.count ? add.from + r : null });
    }
  }
  return rows;
}

/**
 * The changed lines from line `a` to line `b` of a hunk, as a shift-click
 * picks them: what lies between them on screen. Side by side, that's one side
 * when both are on it, else both sides.
 */
export function linesBetween(lines: DiffLine[], a: number, b: number, layout: DiffLayout): number[] {
  const changed = (i: number | null): i is number => i !== null && lines[i].kind !== "context";
  if (layout === "unified") {
    const [from, to] = a < b ? [a, b] : [b, a];
    return lines.map((_, i) => i).filter((i) => i >= from && i <= to && changed(i));
  }
  const rows = splitRows(lines);
  const rowOf = (line: number) => rows.findIndex((r) => r.left === line || r.right === line);
  const [from, to] = [rowOf(a), rowOf(b)].sort((x, y) => x - y);
  const between = rows.slice(from, to + 1);
  const sides = new Set([lines[a].kind, lines[b].kind]);
  const picked = [
    ...(sides.has("del") ? between.map((r) => r.left) : []),
    ...(sides.has("add") ? between.map((r) => r.right) : []),
  ];
  return picked.filter(changed).sort((x, y) => x - y);
}
