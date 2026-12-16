import type { LostCommit } from "../types";

/** How a commit came to be lost, going by what moved HEAD off it. Goes before when that was. */
export function whyLost({ left, stash }: Pick<LostCommit, "left" | "stash">): string {
  if (stash) return "Stash made";
  if (!left) return "Made";
  // As in "commit (amend): message", "rebase (start): checkout main" or NachoGit's own "NachoGit: undo commit".
  const action = left.action;
  if (/^NachoGit: undo/.test(action)) return "Undone";
  if (/^commit \(amend\)/.test(action)) return "Amended";
  if (/^reset/.test(action)) return "Left behind by a reset";
  if (/^rebase|^pull .*(-r|--rebase)/.test(action)) return "Replaced by a rebase";
  if (/^checkout|^NachoGit: (undo|redo)/.test(action)) return "Last checked out";
  return "Left behind";
}
