import type { RepoOperation } from "../types";

/** What a stopped merge or rebase is, for the banner and status bar. */
export function operationTitle(op: RepoOperation): string {
  if (op.kind === "merge") return op.message ? `Merging: ${op.message}` : "Merging";
  const what = op.branch ? `Rebasing ${op.branch}` : "Rebasing";
  return op.step !== null && op.total !== null ? `${what} (commit ${op.step} of ${op.total})` : what;
}
