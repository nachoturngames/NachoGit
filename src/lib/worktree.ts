import type { RefInfo, WorktreeInfo } from "../types";
import { shortId } from "./format";

/** The last part of a path, ignoring a trailing separator. */
export function folderName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** The folder `path` is in, or `path` itself if it has no parent to name. */
export function parentFolder(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (cut < 0) return path;
  // Keep the root's separator: "/" rather than "", "C:\" rather than "C:".
  return cut === 0 || trimmed[cut - 1] === ":" ? trimmed.slice(0, cut + 1) : trimmed.slice(0, cut);
}

/**
 * A folder name for a worktree of `repoName` on `branch`, such as
 * `nachogit-feature-login`: characters that can't be in a folder name, and
 * the slashes of branch folders, become dashes.
 */
export function suggestedFolder(repoName: string, branch: string): string {
  const part = branch
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return part ? `${repoName}-${part}` : `${repoName}-worktree`;
}

/** The worktree other than this tab's that has local branch `branch` checked out, if any. */
export function worktreeWithBranch(worktrees: WorktreeInfo[], branch: string): WorktreeInfo | undefined {
  return worktrees.find((w) => !w.current && w.branch === branch);
}

/** What the New worktree dialog will do with the branch name typed. */
export type BranchPlan =
  | { kind: "empty" }
  | { kind: "existing" }
  | { kind: "new" }
  /** A local branch that's already checked out somewhere, which git won't check out twice. */
  | { kind: "taken"; where: WorktreeInfo };

export function planBranch(refs: RefInfo[], worktrees: WorktreeInfo[], name: string): BranchPlan {
  const branch = name.trim();
  if (!branch) return { kind: "empty" };
  if (!refs.some((r) => r.kind === "local" && r.short === branch)) return { kind: "new" };
  const where = worktrees.find((w) => w.branch === branch);
  return where ? { kind: "taken", where } : { kind: "existing" };
}

/** What a worktree has checked out, for its sidebar row: a branch, a commit, or nothing. */
export function worktreeCheckout(w: WorktreeInfo): string {
  if (w.bare) return "bare";
  if (w.branch) return w.branch;
  return w.head ? shortId(w.head) : "no commits";
}

/** Why a worktree can't be opened in a tab, or null if it can. */
export function cantOpen(w: WorktreeInfo): string | null {
  if (w.current) return "It's open in this tab";
  if (w.bare) return "A bare repository has no files checked out";
  if (w.prunable) return "Its folder is missing";
  return null;
}

/** Why a worktree can't be removed, or null if it can. */
export function cantRemove(w: WorktreeInfo): string | null {
  if (w.main) return "The main worktree can't be removed";
  if (w.current) return "Open another worktree to remove this one";
  if (w.locked !== null) return "Unlock it first";
  return null;
}
