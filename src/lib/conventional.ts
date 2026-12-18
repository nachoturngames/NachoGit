/** The commit types of Conventional Commits, as most projects that follow it use them. */
export const COMMIT_TYPES = [
  "feat",
  "fix",
  "docs",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "style",
  "revert",
] as const;

/** `type(scope)!: ` at the start of a summary. */
const PREFIX = /^([a-z]+)(\([^)]*\))?(!)?: ?/;

/** How many recent commits to look at, and the share of them that must follow it. */
const LOOK_AT = 30;
const SHARE = 0.5;

/** Whether most of a branch's recent commit summaries follow Conventional Commits. */
export function usesConventionalCommits(summaries: string[]): boolean {
  const recent = summaries.filter((s) => !s.startsWith("Merge ")).slice(0, LOOK_AT);
  if (recent.length < 3) return false;
  const following = recent.filter((s) => {
    const type = PREFIX.exec(s)?.[1];
    return type !== undefined && (COMMIT_TYPES as readonly string[]).includes(type);
  });
  return following.length >= SHARE * recent.length;
}

/** The type a summary starts with, or "" when it starts with none. */
export function typeOf(summary: string): string {
  return PREFIX.exec(summary)?.[1] ?? "";
}

/** The summary with its type changed to `type`, keeping any scope; "" takes the prefix off. */
export function withType(summary: string, type: string): string {
  const match = PREFIX.exec(summary);
  const rest = match ? summary.slice(match[0].length) : summary;
  if (!type) return rest;
  return `${type}${match?.[2] ?? ""}${match?.[3] ?? ""}: ${rest}`;
}
