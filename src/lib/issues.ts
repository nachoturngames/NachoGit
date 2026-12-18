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
 * ("12-crash", "fix/12-crash", "issue-12"), if it's one of `issues`.
 */
export function issueOfBranch(branch: string | null, issues: Issue[]): Issue | null {
  if (!branch) return null;
  const name = branch.slice(branch.lastIndexOf("/") + 1);
  const match = /^(?:issue-)?(\d+)(?:[-_]|$)/i.exec(name);
  if (!match) return null;
  const number = Number(match[1]);
  return issues.find((i) => i.number === number) ?? null;
}

/** The line that closes an issue once its commit is merged, on GitHub and GitLab. */
export function closesLine(issue: Pick<Issue, "number">): string {
  return `Closes #${issue.number}`;
}

/** Whether a commit message already mentions the issue. */
export function mentionsIssue(message: string, issue: Pick<Issue, "number">): boolean {
  return new RegExp(`#${issue.number}(?!\\d)`).test(message);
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
