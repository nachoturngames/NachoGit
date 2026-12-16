import { relativeTime } from "./format";
import type { WorkingStatus } from "../types";

/** What the toolbar's sync button does now: the one step that brings the branch and its upstream together. */
export interface SyncStep {
  kind: "sync" | "pull" | "push" | "publish" | "fetch";
  /** Commits to pull. */
  behind: number;
  /** Commits to push. */
  ahead: number;
}

/** Fetching is the fallback: always safe, and all there is to do when up to date or on no branch. */
export function syncStep(status: WorkingStatus | null): SyncStep {
  const { ahead = 0, behind = 0 } = status ?? {};
  const step = (kind: SyncStep["kind"]) => ({ kind, ahead, behind });
  // A branch without a commit has nothing to publish yet.
  if (!status?.headBranch || !status.headId) return step("fetch");
  if (!status.upstream || status.upstreamGone) return step("publish");
  if (ahead > 0 && behind > 0) return step("sync");
  if (behind > 0) return step("pull");
  if (ahead > 0) return step("push");
  return step("fetch");
}

/** The line under the branch's name: what it follows, and how fresh the counts are. Null when there's nothing to say. */
export function upstreamLine(
  status: WorkingStatus | null,
  lastFetch: number | null,
  fetchProblem: string | null,
): string | null {
  if (!status?.headBranch) return null;
  const { upstream, headBranch } = status;
  if (!upstream) return status.noRemote ? "no remote" : "no upstream yet";
  // The remote alone will do when the branch has the same name there.
  const same = upstream.endsWith(`/${headBranch}`);
  const follows = same ? upstream.slice(0, -headBranch.length - 1) : upstream;
  if (status.upstreamGone) return `${follows} · not on the remote`;
  if (fetchProblem) return `${follows} · couldn't fetch`;
  return `${follows} · ${lastFetch === null ? "not fetched yet" : `fetched ${relativeTime(lastFetch / 1000)}`}`;
}
