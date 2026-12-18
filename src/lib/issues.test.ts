import { describe, expect, it } from "vitest";
import type { Issue } from "../types";
import { closesLine, issueBranchName, issueOfBranch, mentionsIssue } from "./issues";

const issue = (number: number, title = "Crash on load"): Issue => ({
  kind: "github",
  project: "github.com/team/repo",
  number,
  title,
  url: `https://github.com/team/repo/issues/${number}`,
  author: "octo",
  mine: false,
  labels: [],
  updated: "2026-12-01T00:00:00Z",
});

describe("issueBranchName", () => {
  it("names a branch after the issue's number and title", () => {
    expect(issueBranchName(issue(12, "Crash on load (macOS 15)!"))).toBe("12-crash-on-load-macos-15");
    expect(issueBranchName(issue(3, "日本語"))).toBe("issue-3");
    expect(issueBranchName(issue(4, "a".repeat(60))).length).toBeLessThanOrEqual(43);
  });
});

describe("issueOfBranch", () => {
  const issues = [issue(12), issue(7)];

  it("finds the issue a branch was named after", () => {
    expect(issueOfBranch("12-crash-on-load", issues)?.number).toBe(12);
    expect(issueOfBranch("fix/7_docs", issues)?.number).toBe(7);
    expect(issueOfBranch("issue-12", issues)?.number).toBe(12);
  });

  it("ignores numbers that aren't open issues, or aren't at the start", () => {
    expect(issueOfBranch("2026-release", issues)).toBeNull();
    expect(issueOfBranch("v12-fix", issues)).toBeNull();
    expect(issueOfBranch(null, issues)).toBeNull();
  });

  it("gives none when the number is open in more than one project", () => {
    const upstream = { ...issue(12), project: "github.com/upstream/repo" };
    expect(issueOfBranch("12-crash", [issue(12), upstream])).toBeNull();
    expect(issueOfBranch("7-docs", [issue(12), upstream, issue(7)])?.number).toBe(7);
  });
});

describe("linking a commit to an issue", () => {
  it("closes it, unless the message already mentions it", () => {
    expect(closesLine(issue(12))).toBe("Closes #12");
    expect(mentionsIssue("Fix crash\n\nRefs #12", issue(12))).toBe(true);
    expect(mentionsIssue("Fix crash\n\nRefs #123", issue(12))).toBe(false);
    expect(mentionsIssue("Refs team/repo#12", issue(12))).toBe(true);
    expect(mentionsIssue("Refs team/other#12", issue(12))).toBe(false);
    expect(mentionsIssue("Refs team/other#12 and #12", issue(12))).toBe(true);
  });
});
