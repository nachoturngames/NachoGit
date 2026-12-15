import type { RepoOperation } from "../types";

/** What a stopped operation is, for the banner and status bar. */
export function operationTitle(op: RepoOperation): string {
  if (op.kind === "merge") return op.message ? `Merging: ${op.message}` : "Merging";
  if (op.kind === "cherry-pick") return op.message ? `Cherry-picking: ${op.message}` : "Cherry-picking";
  // Git's message for a revert is `Revert "the commit's own message"`.
  if (op.kind === "revert") {
    const reverted = /^Revert "(.*)"$/.exec(op.message ?? "")?.[1];
    return reverted ? `Reverting: ${reverted}` : "Reverting";
  }
  const what = op.branch ? `Rebasing ${op.branch}` : "Rebasing";
  return op.step !== null && op.total !== null ? `${what} (commit ${op.step} of ${op.total})` : what;
}
