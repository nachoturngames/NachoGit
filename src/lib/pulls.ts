import type { ForgeKind, MergeMethod, PullRequest, PullRequests, RefInfo, RepoSnapshot } from "../types";
import { remoteBranchName } from "./format";

/** What each forge calls them, and how it writes their numbers. */
export const PULL_WORDS: Record<ForgeKind, { one: string; title: string; sign: string; site: string }> = {
  github: { one: "pull request", title: "Pull requests", sign: "#", site: "GitHub" },
  gitlab: { one: "merge request", title: "Merge requests", sign: "!", site: "GitLab" },
};

export const MERGE_LABEL: Record<MergeMethod, string> = {
  merge: "Merge commit",
  squash: "Squash into one commit",
  rebase: "Rebase",
};

/** A description or comment as plain text: without the notes that templates hide in HTML comments. */
export function plainText(body: string): string {
  // Anyone can write one, so this mustn't get slow on thousands of notes that never end.
  let text = "";
  let at = 0;
  for (;;) {
    const start = body.indexOf("<!--", at);
    const end = start < 0 ? -1 : body.indexOf("-->", start + 4);
    if (end < 0) break;
    text += body.slice(at, start);
    at = end + 3;
  }
  return (text + body.slice(at))
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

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

/** Why there can't be a new pull request from the local branch `branch`, or undefined if there can. */
export function newPullBlocked(
  repo: Pick<RepoSnapshot, "headId" | "refs"> | null,
  pulls: PullRequests | null,
  branch: string | null,
  busy: boolean,
): string | undefined {
  if (!repo || !pulls?.kind) return "Sign in first";
  if (busy) return "Wait for the git operation in progress to finish";
  if (!branch || !repo.headId) return `Check out a branch to create a ${PULL_WORDS[pulls.kind].one}`;
  const open = pullsByRef(repo.refs, pulls.list).get(`refs/heads/${branch}`);
  return open ? `${branch} has ${pullNumber(open)} open already` : undefined;
}
