import type { StatusEntry } from "../types";

export interface DiscardPrompt {
  title: string;
  message: string;
  confirmLabel: string;
}

const baseName = (path: string) => path.replace(/\/$/, "").split("/").pop() ?? path;

/** What to ask before discarding the unstaged changes of `entries`. */
export function discardPrompt(entries: StatusEntry[]): DiscardPrompt {
  const added = entries.filter((e) => e.status === "untracked").length;
  const changed = entries.length - added;
  const lost = "This can't be undone.";

  if (entries.length === 1) {
    const name = baseName(entries[0].path);
    return added === 1
      ? {
          title: `Delete ${name}?`,
          message: `${entries[0].path} is a new file Git isn't tracking, so it will be deleted. ${lost}`,
          confirmLabel: "Delete",
        }
      : {
          title: `Discard changes to ${name}?`,
          message: `Unstaged changes to ${entries[0].path} will be lost; staged changes stay. ${lost}`,
          confirmLabel: "Discard",
        };
  }

  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  const parts = [];
  if (changed > 0) parts.push(`Unstaged changes to ${files(changed)} will be lost; staged changes stay.`);
  if (added > 0) parts.push(`${files(added)} Git isn't tracking will be deleted.`);
  return {
    title: `Discard ${files(entries.length)}?`,
    message: `${parts.join(" ")} ${lost}`,
    confirmLabel: "Discard",
  };
}
