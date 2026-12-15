import type { ConflictFile, ConflictRegion, OperationKind } from "../types";

export type Conflict = Extract<ConflictRegion, { kind: "conflict" }>;

/** A ready-made resolution of one conflict. */
export type Pick = "ours" | "theirs" | "both" | "both-reversed";

/** The lines a pick gives for `conflict`. */
export function picked(conflict: Conflict, pick: Pick): string[] {
  switch (pick) {
    case "ours":
      return conflict.ours;
    case "theirs":
      return conflict.theirs;
    case "both":
      return [...conflict.ours, ...conflict.theirs];
    case "both-reversed":
      return [...conflict.theirs, ...conflict.ours];
  }
}

/** Which pick, if any, gave `lines`. Ours and theirs win over both when a side is empty. */
export function pickOf(conflict: Conflict, lines: string[] | null): Pick | null {
  if (!lines) return null;
  const order: Pick[] = ["ours", "theirs", "both", "both-reversed"];
  return order.find((p) => same(picked(conflict, p), lines)) ?? null;
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/** The conflicts in a file's regions, in order. */
export function conflictsOf(regions: ConflictRegion[]): Conflict[] {
  return regions.filter((r): r is Conflict => r.kind === "conflict");
}

/** Textarea text for resolved lines. An empty textarea is no lines at all. */
export function linesToText(lines: string[]): string {
  return lines.join("\n");
}

export function textToLines(text: string): string[] {
  return text === "" ? [] : text.split("\n");
}

/**
 * The whole file with each conflict replaced by its resolution, in the order
 * the conflicts come; null while any is unresolved.
 */
export function compose(file: ConflictFile, resolutions: (string[] | null)[]): string | null {
  if (!file.regions) return null;
  const out: string[] = [];
  let n = 0;
  for (const region of file.regions) {
    // A loop, not push(...lines): a long run of lines would pass more
    // arguments than a call can take.
    const lines = region.kind === "common" ? region.lines : resolutions[n++];
    if (!lines) return null;
    for (const line of lines) out.push(line);
  }
  return out.join("\n") + (file.finalNewline && out.length > 0 ? "\n" : "");
}

/** What "ours" and "theirs" mean in the operation that stopped. */
export function sideHelp(kind: OperationKind | null): string {
  switch (kind) {
    case "rebase":
      return "In a rebase, ours is the branch you're rebasing onto and theirs is your commit being replayed.";
    case "cherry-pick":
      return "Ours is the branch you're on; theirs is the commit being copied onto it.";
    case "revert":
      return "Ours is the branch you're on; theirs is how it was before the commit being reverted.";
    default:
      return "Ours is the branch you're on; theirs is the branch being merged in.";
  }
}
