import { deleteRemoteTag, deleteTag, pushTag, removeRemote, renameRemote, setRemoteUrl } from "./api";
import type { MenuItem } from "./components/ContextMenu";
import type { DialogSpec } from "./components/Dialog";
import { RemoveRemoteMessage } from "./components/RemoveRemoteMessage";
import { withoutSecrets } from "./lib/remotes";
import type { RefInfo, RemoteInfo, RepoSnapshot, UndoStep } from "./types";

/** What the menus of tags and remotes need from the tab they're in. */
export interface ActionHost {
  repo: RepoSnapshot;
  /** Whether a git operation may start. */
  idle: boolean;
  openDialog: (spec: DialogSpec) => void;
  /** Makes a change from a dialog and reloads. Resolves with the error to show in it, if any. */
  change: (label: string, op: (path: string) => Promise<UndoStep | null | void>) => Promise<string | void>;
  /**
   * Runs something that takes a while outside any dialog, and says `done` once it has worked.
   * Returns why it can't start, if it can't.
   */
  run: (label: string, op: (path: string) => Promise<void>, done: string) => string | void;
}

/** Pushing a tag, and deleting it here or on a remote. */
export function tagItems(host: ActionHost, tag: RefInfo): MenuItem[] {
  const { repo, idle } = host;
  const name = tag.short;
  const remotes = (repo.remotes ?? []).map((r) => r.name);
  const push = (remote: string) =>
    host.run(`Pushing ${name}…`, (path) => pushTag(path, remote, name), `Pushed the tag ${name} to ${remote}.`);

  const items: MenuItem[] = [];
  if (remotes.length === 0)
    items.push({ label: "Push", disabled: true, title: "This repository has no remotes", onSelect: () => {} });
  else if (remotes.length === 1)
    items.push({ label: `Push to ${remotes[0]}`, disabled: !idle, onSelect: () => void push(remotes[0]) });
  else
    items.push({
      label: "Push to",
      disabled: !idle,
      items: remotes.map((r) => ({ label: r, onSelect: () => void push(r) })),
    });

  items.push("separator", {
    label: "Delete…",
    danger: true,
    disabled: !idle,
    onSelect: () =>
      host.openDialog({
        title: `Delete tag ${name}?`,
        message:
          "Deletes the tag in this repository. Undo can bring it back." +
          (remotes.length > 0
            ? " If a remote has it too, the next fetch brings it back, unless you also delete it there."
            : ""),
        confirmLabel: "Delete",
        danger: true,
        onConfirm: () => host.change("Deleting tag…", (path) => deleteTag(path, name)),
      }),
  });

  const deleteOn = (remote: string) =>
    host.openDialog({
      title: `Delete tag ${name} on ${remote}?`,
      message: "Deletes the tag on the remote, for everyone who uses it. The tag here stays, so you can push it again.",
      confirmLabel: `Delete on ${remote}`,
      danger: true,
      onConfirm: () =>
        host.run(
          `Deleting ${name} on ${remote}…`,
          (path) => deleteRemoteTag(path, remote, name),
          `Deleted the tag ${name} on ${remote}.`,
        ),
    });
  if (remotes.length === 1)
    items.push({
      label: `Delete on ${remotes[0]}…`,
      danger: true,
      disabled: !idle,
      onSelect: () => deleteOn(remotes[0]),
    });
  else if (remotes.length > 1)
    items.push({
      label: "Delete on",
      disabled: !idle,
      items: remotes.map((r) => ({ label: `${r}…`, danger: true, onSelect: () => deleteOn(r) })),
    });
  return items;
}

/** Renaming a remote, changing its URL, and removing it. */
export function remoteItems(host: ActionHost, remote: RemoteInfo): MenuItem[] {
  const { repo, idle } = host;
  const { name } = remote;
  return [
    {
      label: "Rename…",
      disabled: !idle,
      onSelect: () =>
        host.openDialog({
          title: `Rename ${name}`,
          message: "Its remote branches are renamed with it. Nothing changes on the remote itself.",
          input: { value: name },
          confirmLabel: "Rename",
          onConfirm: (next) =>
            next.trim() === name
              ? undefined
              : host.change("Renaming remote…", (path) => renameRemote(path, name, next.trim())),
        }),
    },
    {
      label: "Change URL…",
      disabled: !idle,
      onSelect: () =>
        host.openDialog({
          title: `Change the URL of ${name}`,
          message: remote.pushUrl ? (
            <>
              Changes where it fetches from. It pushes to a URL of its own,{" "}
              <code>{withoutSecrets(remote.pushUrl)}</code>, which stays.
            </>
          ) : undefined,
          input: { value: remote.url ?? "", placeholder: "https://github.com/owner/project.git" },
          confirmLabel: "Change",
          onConfirm: (url) =>
            url.trim() === remote.url
              ? undefined
              : host.change("Changing remote…", (path) => setRemoteUrl(path, name, url.trim())),
        }),
    },
    "separator",
    {
      label: "Remove…",
      danger: true,
      disabled: !idle,
      onSelect: () =>
        host.openDialog({
          title: `Remove remote ${name}?`,
          message: <RemoveRemoteMessage repo={repo} remote={remote} />,
          confirmLabel: "Remove",
          danger: true,
          onConfirm: () => host.change("Removing remote…", (path) => removeRemote(path, name)),
        }),
    },
  ];
}
