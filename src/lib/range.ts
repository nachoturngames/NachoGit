import type { Comparison, DiffTarget, FileChange } from "../types";

/** What `file` is like on both sides of a comparison. */
export function rangeTarget(result: Comparison, file: FileChange): DiffTarget {
  return {
    kind: "range",
    from: result.from,
    to: result.to,
    file: file.path,
    // A copy's source may have changed too, and that isn't this file's change.
    oldFile: file.status === "renamed" ? file.oldPath : null,
  };
}

/** The file that's open, as it is in a newer answer to the same comparison; null if it's no longer part of it. */
export function followRange(open: DiffTarget | null, result: Comparison): DiffTarget | null {
  if (open?.kind !== "range" || (open.from === result.from && open.to === result.to)) return open;
  const file = result.files.find((f) => f.path === open.file);
  return file ? rangeTarget(result, file) : null;
}
