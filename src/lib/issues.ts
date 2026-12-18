import type { Issue } from "../types";

/** A branch name for working on an issue, such as "12-crash-on-load". */
export function issueBranchName(issue: Pick<Issue, "number" | "title">): string {
  const slug = issue.title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug ? `${issue.number}-${slug}` : `issue-${issue.number}`;
}

/**
 * The issue a branch is for, going by a number at the start of its name
 * ("12-crash", "fix/12-crash", "issue-12"), if it's one of `issues`. The
 * name doesn't say which project, so a number open in more than one (a fork
 * and the project it came from) gives none.
 */
export function issueOfBranch(branch: string | null, issues: Issue[]): Issue | null {
  if (!branch) return null;
  const name = branch.slice(branch.lastIndexOf("/") + 1);
  const match = /^(?:issue-)?(\d+)(?:[-_]|$)/i.exec(name);
  if (!match) return null;
  const number = Number(match[1]);
  const found = issues.filter((i) => i.number === number);
  return found.length === 1 ? found[0] : null;
}

/** The line that closes an issue once its commit is merged, on GitHub and GitLab. */
export function closesLine(issue: Pick<Issue, "number">): string {
  return `Closes #${issue.number}`;
}

/**
 * Whether a commit message already mentions the issue: as "#12", or as
 * "team/repo#12" with its own project's path.
 */
export function mentionsIssue(message: string, issue: Pick<Issue, "number" | "project">): boolean {
  // The project is the host, then its path there.
  const path = issue.project.slice(issue.project.indexOf("/") + 1).toLowerCase();
  for (const [, project, number] of message.matchAll(/([\w.-]+(?:\/[\w.-]+)+)?#(\d+)/g)) {
    if (Number(number) === issue.number && (!project || project.toLowerCase() === path)) return true;
  }
  return false;
}

/** The issue's tooltip: its number and title, labels, and who opened it. */
export function issueTitle(issue: Issue): string {
  const about = [
    issue.mine ? "Assigned to you" : null,
    issue.labels.length > 0 ? issue.labels.join(", ") : null,
    issue.author ? `opened by ${issue.author}` : null,
  ].filter(Boolean);
  return [`#${issue.number} ${issue.title}`, about.join(" · ")].filter(Boolean).join("\n");
}
