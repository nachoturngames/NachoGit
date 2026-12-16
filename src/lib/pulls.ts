import type { ForgeKind, PullRequest, RefInfo } from "../types";
import { remoteBranchName } from "./format";

/** What each forge calls them, and how it writes their numbers. */
export const PULL_WORDS: Record<ForgeKind, { one: string; title: string; sign: string; site: string }> = {
  github: { one: "pull request", title: "Pull requests", sign: "#", site: "GitHub" },
  gitlab: { one: "merge request", title: "Merge requests", sign: "!", site: "GitLab" },
};

/** "#12" on GitHub, "!12" on GitLab. */
export function pullNumber({ kind, number }: Pick<PullRequest, "kind" | "number">): string {
  return PULL_WORDS[kind].sign + number;
}

/**
 * The open pull request of each branch that has one, by full ref name. A
 * remote branch has one if it's the branch to merge; a local one, if it
 * follows such a branch.
 */
export function pullsByRef(refs: RefInfo[], pulls: PullRequest[]): Map<string, PullRequest> {
  const found = new Map<string, PullRequest>();
  const byShort = new Map<string, PullRequest>();
  for (const ref of refs) {
    if (ref.kind !== "remote") continue;
    const branch = remoteBranchName(ref);
    for (const pull of pulls) {
      if (pull.branch !== branch || pull.remote === null || !ref.short.startsWith(`${pull.remote}/`)) continue;
      found.set(ref.name, pull);
      byShort.set(ref.short, pull);
      break;
    }
  }
  for (const ref of refs) {
    const pull = ref.kind === "local" && ref.upstream ? byShort.get(ref.upstream) : undefined;
    if (pull) found.set(ref.name, pull);
  }
  return found;
}
