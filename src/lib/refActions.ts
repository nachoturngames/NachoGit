import type { RefInfo } from "../types";

/** A merge or rebase the user can pick from a menu. */
export type RefAction = {
  label: string;
  title?: string;
} & (
  | { op: "merge"; /** Full ref name. */ source: string; /** Local branch. */ into: string; noFf: boolean }
  | { op: "rebase"; /** Local branch. */ branch: string; /** Full ref name. */ onto: string }
);

/**
 * What dropping `source` on `target` offers: merging it into `target` when
 * that's a local branch, and rebasing it onto `target` when `source` is a
 * local branch. Empty for a ref dropped on itself, or when neither applies.
 */
export function dropActions(source: RefInfo, target: RefInfo, headBranch: string | null): RefAction[] {
  if (source.name === target.name) return [];
  const actions: RefAction[] = [];
  if (target.kind === "local") {
    const switches = target.short !== headBranch ? ` Checks out ${target.short} first.` : "";
    actions.push(
      {
        label: `Merge ${source.short} into ${target.short}`,
        title: `Fast-forwards when it can, otherwise makes a merge commit.${switches}`,
        op: "merge",
        source: source.name,
        into: target.short,
        noFf: false,
      },
      {
        label: `Merge ${source.short} into ${target.short} (no fast-forward)`,
        title: `Always makes a merge commit.${switches}`,
        op: "merge",
        source: source.name,
        into: target.short,
        noFf: true,
      },
    );
  }
  if (source.kind === "local") {
    actions.push({
      label: `Rebase ${source.short} onto ${target.short}`,
      title: `Replays ${source.short}'s own commits on top of ${target.short}, and checks out ${source.short}.`,
      op: "rebase",
      branch: source.short,
      onto: target.name,
    });
  }
  return actions;
}

/**
 * What a ref's right-click menu offers against the checked-out branch:
 * merging the ref into it, and rebasing it onto the ref. Empty for the
 * checked-out branch itself and when HEAD is detached.
 */
export function branchActions(ref: RefInfo, headBranch: string | null): RefAction[] {
  if (!headBranch || (ref.kind === "local" && ref.short === headBranch)) return [];
  const head: RefInfo = { name: `refs/heads/${headBranch}`, short: headBranch, kind: "local", target: "" };
  return [
    ...dropActions(ref, head, headBranch).filter((a) => a.op === "merge"),
    ...dropActions(head, ref, headBranch).filter((a) => a.op === "rebase"),
  ];
}
