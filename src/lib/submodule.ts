import type { SubmoduleInfo } from "../types";
import { joinPath } from "./clone";
import { shortId } from "./format";

/** A submodule's folder on disk, inside the repository at `root`. */
export function submoduleFolder(root: string, sub: SubmoduleInfo): string {
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  return joinPath(root, sub.path.split("/").join(sep));
}

/** A short note on a submodule's state, for its sidebar row. */
export function submoduleStatus(sub: SubmoduleInfo): string {
  const state =
    sub.state === "notSetUp"
      ? "not set up"
      : sub.state === "conflicted"
        ? "conflict"
        : sub.state === "moved"
          ? "moved"
          : sub.checkedOut
            ? shortId(sub.checkedOut)
            : "";
  return sub.changes ? `${state} · changes` : state;
}

/** A submodule's tooltip: where it comes from and which commits it's at. */
export function submoduleTitle(sub: SubmoduleInfo): string {
  const lines = [sub.path];
  if (sub.name === null) lines.push("Not listed in .gitmodules");
  else if (sub.url) lines.push(`From ${sub.url}`);
  else lines.push("No URL in .gitmodules");
  if (sub.recorded) lines.push(`Recorded: ${shortId(sub.recorded)}`);
  if (sub.checkedOut && sub.checkedOut !== sub.recorded) lines.push(`Checked out: ${shortId(sub.checkedOut)}`);
  if (sub.state === "notSetUp") lines.push("Not set up here yet");
  if (sub.state === "conflicted") lines.push("Two commits are recorded for it; check out the one you want inside it");
  if (sub.changes) lines.push("Has changed or untracked files inside");
  lines.push("Click to open, set up or update it");
  return lines.join("\n");
}

/** Submodules that "Update all" would change: not set up, or at another commit than recorded. */
export function outOfStep(subs: SubmoduleInfo[]): SubmoduleInfo[] {
  return subs.filter((s) => (s.state === "notSetUp" || s.state === "moved") && s.recorded !== null);
}
