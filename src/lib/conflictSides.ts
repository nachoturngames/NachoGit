import type { ConflictSide, RefInfo, RepoOperation } from "../types";
import { shortId } from "./format";

// What the two sides of a conflict are called. Git's "ours" and "theirs" swap
// meaning in a rebase, so the resolver names the branches and commits instead.

export interface SideName {
  name: string;
  /** What it is in the operation, to show after the name. */
  role: string;
  /** `name` is a commit's message, which needs quotes in a sentence. */
  quoted?: boolean;
}

export type SideNames = Record<ConflictSide, SideName>;

/** How a side's name reads inside a sentence. */
export const inSentence = ({ name, quoted }: SideName): string => (quoted ? `“${name}”` : name);

/** The branch at `commit`, if there's one to name it by. */
function branchAt(refs: RefInfo[], commit: string | null | undefined, preferred?: string): string | undefined {
  const there = refs.filter((r) => r.target === commit && (r.kind === "local" || r.kind === "remote"));
  const found =
    there.find((r) => r.short === preferred) ??
    there.find((r) => r.kind === "remote" && preferred !== undefined && r.short.endsWith(`/${preferred}`)) ??
    there.find((r) => r.kind === "local") ??
    there[0];
  return found?.short;
}

/** The branch git's own merge message names: "Merge branch 'x' of url", "Merge remote-tracking branch 'origin/x'". */
function mergedBranch(message: string | null): string | undefined {
  return /^Merge (?:remote-tracking )?branch '([^']+)'/.exec(message ?? "")?.[1];
}

/**
 * Names both sides. `headBranch` is the branch checked out, and `label` what
 * git wrote after a conflict's closing marker, which is all there is to go on
 * outside an operation (such as applying a stash).
 */
export function sideNames(
  op: RepoOperation | null,
  headBranch: string | null,
  refs: RefInfo[],
  label?: string,
): SideNames {
  const current = { name: headBranch ?? "Current commit", role: headBranch ? "the branch you're on" : "checked out" };
  const commit = op?.commit ?? null;
  const id = commit ? shortId(commit) : "";
  switch (op?.kind) {
    case "merge": {
      const said = mergedBranch(op.message);
      // A pull names the branch as the remote calls it, which may be what the local one is called too.
      const name = branchAt(refs, commit, said) ?? said;
      return { ours: current, theirs: { name: name ?? (id || "Incoming"), role: "being merged in" } };
    }
    case "rebase":
      return {
        ours: {
          name: branchAt(refs, op.onto) ?? (op.onto ? shortId(op.onto) : "The new base"),
          role: "what you're rebasing onto",
        },
        theirs: {
          name: op.message ?? (id || "Your commit"),
          role: `your commit being replayed${op.message && id ? `, ${id}` : ""}`,
          quoted: op.message !== null,
        },
      };
    case "cherry-pick":
      return {
        ours: current,
        theirs: {
          name: op.message ?? (id || "The commit"),
          role: `the commit being copied${op.message && id ? `, ${id}` : ""}`,
          quoted: op.message !== null,
        },
      };
    case "revert": {
      const reverted = /^Revert "(.*)"$/.exec(op.message ?? "")?.[1];
      return {
        ours: current,
        theirs: {
          name: id ? `Before ${id}` : "Before the commit",
          role: reverted ? `how it was before “${reverted}”` : "how it was before that commit",
        },
      };
    }
    default:
      return {
        ours: { ...current, role: "what you had" },
        theirs: { name: label || "Incoming changes", role: "being applied" },
      };
  }
}

/** The stopped operation as a title. Parts in `code` are branches and commits. */
export function resolverTitle(op: RepoOperation | null, sides: SideNames): { text: string; code?: boolean }[] {
  const name = (side: ConflictSide) => ({ text: sides[side].name, code: true });
  const id = { text: op?.commit ? shortId(op.commit) : "a commit", code: true };
  switch (op?.kind) {
    case "merge":
      return [{ text: "Merging " }, name("theirs"), { text: " into " }, name("ours")];
    case "rebase":
      return [
        { text: "Rebasing " },
        ...(op.branch ? [{ text: op.branch, code: true }, { text: " " }] : []),
        { text: "onto " },
        name("ours"),
        ...(op.step !== null && op.total !== null ? [{ text: ` · commit ${op.step} of ${op.total}` }] : []),
      ];
    case "cherry-pick":
      return [{ text: "Cherry-picking " }, id, { text: " onto " }, name("ours")];
    case "revert":
      return [{ text: "Reverting " }, id, { text: " on " }, name("ours")];
    default:
      return [{ text: "Resolving conflicts in " }, name("ours")];
  }
}

/** What carrying on does once every conflict is settled. */
export function finishLabel(op: RepoOperation): string {
  switch (op.kind) {
    case "merge":
      return "Commit merge";
    case "rebase":
      return "Continue rebase";
    case "cherry-pick":
      return "Commit cherry-pick";
    case "revert":
      return "Commit revert";
  }
}
