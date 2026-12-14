import type { PlanCommit, RebaseAction, TodoItem } from "../types";

/** A commit in the rebase editor, which lists them newest first, as the graph does. */
export interface TodoRow {
  commit: PlanCommit;
  action: RebaseAction;
  /** The new message while rewording; starts as the commit's own. */
  message: string;
}

export const ACTIONS: { action: RebaseAction; label: string; key: string; hint: string }[] = [
  { action: "pick", label: "Pick", key: "p", hint: "Keep the commit as it is" },
  { action: "reword", label: "Reword", key: "r", hint: "Keep the commit with a new message" },
  { action: "squash", label: "Squash", key: "s", hint: "Meld into the commit below, keeping both messages" },
  { action: "fixup", label: "Fixup", key: "f", hint: "Meld into the commit below, keeping only its message" },
  { action: "drop", label: "Drop", key: "d", hint: "Leave the commit out" },
];

/** Rows for a plan's commits (oldest first), newest first, all picked. */
export function initialRows(commits: PlanCommit[]): TodoRow[] {
  return [...commits].reverse().map((commit) => ({ commit, action: "pick", message: commit.message }));
}

/** The todo list for `rows`, oldest first, as git replays it. */
export function toTodo(rows: TodoRow[]): TodoItem[] {
  return [...rows].reverse().map((r) => ({
    id: r.commit.id,
    action: r.action,
    message: r.action === "reword" ? r.message.trim() : null,
  }));
}

const melds = (a: RebaseAction) => a === "squash" || a === "fixup";

/**
 * For each row, the index of the row it melds into: the nearest kept row
 * below it (older). Null for a row that doesn't meld, or has nothing below.
 */
export function meldTargets(rows: TodoRow[]): (number | null)[] {
  const out: (number | null)[] = rows.map(() => null);
  let below: number | null = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const { action } = rows[i];
    if (action === "drop") continue;
    if (melds(action)) out[i] = below === null ? null : below;
    // A squashed row is part of the commit below it, so rows above meld into that too.
    else below = i;
  }
  return out;
}

/** What's wrong with `rows`, row by row (null where nothing is), and in all. */
export function problems(rows: TodoRow[]): { rows: (string | null)[]; any: boolean } {
  const targets = meldTargets(rows);
  const out = rows.map((r, i) => {
    if (melds(r.action) && targets[i] === null) return "There's no kept commit below this one to meld it into.";
    if (r.action === "reword" && r.message.trim() === "") return "A reworded commit needs a message.";
    return null;
  });
  return { rows: out, any: out.some((p) => p !== null) };
}

/** Whether `rows` would change anything: an action other than pick, or a new order. */
export function changed(rows: TodoRow[], commits: PlanCommit[]): boolean {
  const n = commits.length;
  return rows.some(
    (r, i) =>
      r.commit.id !== commits[n - 1 - i].id ||
      r.action === "drop" ||
      melds(r.action) ||
      (r.action === "reword" && r.message.trim() !== r.commit.message.trim()),
  );
}

/** `rows` with the row at `from` moved to `to`. */
export function moveRow<T>(rows: T[], from: number, to: number): T[] {
  if (from === to || to < 0 || to >= rows.length) return rows;
  const next = [...rows];
  const [row] = next.splice(from, 1);
  next.splice(to, 0, row);
  return next;
}
