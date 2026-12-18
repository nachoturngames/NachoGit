import type { SparseInfo } from "../types";

/** Whether `folder` is checked out because it, or a folder it's in, is picked. */
export function isCovered(folder: string, picked: ReadonlySet<string>): boolean {
  for (const p of picked) if (folder === p || folder.startsWith(`${p}/`)) return true;
  return false;
}

/** Whether some folder inside `folder` is picked, though `folder` itself isn't. */
export function hasPickedInside(folder: string, picked: ReadonlySet<string>): boolean {
  for (const p of picked) if (p.startsWith(`${folder}/`)) return true;
  return false;
}

/** Picks a folder, which takes in the ones inside it, or unpicks it. */
export function togglePicked(picked: ReadonlySet<string>, folder: string): Set<string> {
  const next = new Set(picked);
  if (next.has(folder)) {
    next.delete(folder);
    return next;
  }
  for (const p of picked) if (p.startsWith(`${folder}/`)) next.delete(p);
  next.add(folder);
  return next;
}

/** What's checked out, in a few words. */
export function sparseSummary(info: SparseInfo): string {
  if (!info.cone) return `Checked out by ${info.patterns.length} pattern${info.patterns.length === 1 ? "" : "s"}`;
  if (info.folders.length === 0) return "Only the files at the top";
  return `${info.folders.length} folder${info.folders.length === 1 ? "" : "s"} checked out`;
}

/** The last part of a folder's path. */
export function folderLabel(folder: string): string {
  return folder.slice(folder.lastIndexOf("/") + 1);
}
