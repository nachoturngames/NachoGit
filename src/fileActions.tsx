import { ignoreFile, openInEditor, revealFile, stashFiles } from "./api";
import type { MenuItem } from "./components/ContextMenu";
import { IS_MAC, IS_WINDOWS } from "./lib/platform";
import type { ActionHost } from "./remoteActions";
import type { Editor, IgnoreWhat, StatusEntry } from "./types";

const FILE_MANAGER = IS_MAC ? "Finder" : IS_WINDOWS ? "Explorer" : "the file manager";

/** Opening a file outside NachoGit. `missing` is why there's no file to open, if there isn't. */
export function outsideItems(
  path: string,
  file: string,
  editor: Editor | null,
  missing: string | undefined,
  onError: (e: unknown) => void,
  /** Asks before opening it, such as when someone else has it locked. */
  confirm: (open: () => void) => void = (open) => open(),
): MenuItem[] {
  return [
    {
      label: `Open in ${editor?.name ?? "a text editor"}`,
      disabled: missing !== undefined,
      title: missing,
      onSelect: () => confirm(() => void openInEditor(path, file, editor?.id ?? null).catch(onError)),
    },
    {
      label: `Show in ${FILE_MANAGER}`,
      disabled: missing !== undefined,
      title: missing,
      onSelect: () => void revealFile(path, file).catch(onError),
    },
    {
      label: "Copy path",
      onSelect: () => void navigator.clipboard.writeText(file).catch(onError),
    },
  ];
}

/** The ways to have git ignore an untracked file: alone, or with others like it. */
export function ignoreChoices(file: string): { what: IgnoreWhat; label: string }[] {
  // A repository inside this one shows as its folder, with a slash at the end.
  const path = file.replace(/\/$/, "");
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const choices: { what: IgnoreWhat; label: string }[] = [
    { what: "file", label: path === file ? "This file" : "This folder" },
  ];
  if (path === file && dot > 0 && dot < name.length - 1)
    choices.push({ what: "extension", label: `All ${name.slice(dot)} files` });
  if (slash > 0) choices.push({ what: "folder", label: `Everything in ${path.slice(0, slash)}/` });
  return choices;
}

/** Setting a changed file of the working folder aside: stashing it, or ignoring it. */
export function changedFileItems(host: ActionHost, entry: StatusEntry): MenuItem[] {
  const { repo, idle } = host;
  const name = entry.path.slice(entry.path.lastIndexOf("/", entry.path.length - 2) + 1);
  const cantStash = !repo.headId
    ? "Make a first commit before stashing"
    : entry.status === "conflicted"
      ? "Resolve its conflicts first"
      : undefined;
  const items: MenuItem[] = [
    {
      label: "Stash this file…",
      disabled: !idle || cantStash !== undefined,
      title: cantStash,
      onSelect: () =>
        host.openDialog({
          title: `Stash ${name}`,
          message: "Saves this file's staged and unstaged changes, then puts it back as it was in the last commit.",
          input: { value: "", placeholder: "Message (optional)", optional: true },
          confirmLabel: "Stash",
          onConfirm: (message) =>
            host.change("Stashing…", (path) =>
              // Both names of a renamed file, or half the rename would stay.
              stashFiles(
                path,
                entry.status === "renamed" && entry.oldPath ? [entry.oldPath, entry.path] : [entry.path],
                message,
              ),
            ),
        }),
    },
  ];
  if (entry.status === "untracked")
    items.push({
      label: "Ignore",
      disabled: !idle,
      items: ignoreChoices(entry.path).map(({ what, label }) => ({
        label,
        onSelect: () =>
          void host.run("Updating .gitignore…", (path) => ignoreFile(path, entry.path, what), "Added to .gitignore."),
      })),
    });
  return items;
}
