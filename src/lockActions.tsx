import { lockFile, unlockFile } from "./api";
import type { MenuItem } from "./components/ContextMenu";
import type { ActionHost } from "./remoteActions";
import type { FileLock } from "./types";

/** Who holds a lock, as part of a sentence. */
export function holder(lock: FileLock): string {
  return lock.ours ? "you" : (lock.owner ?? "someone else");
}

/** Whoever else holds a lock, to start a sentence with. */
export function otherHolder(lock: FileLock): string {
  return lock.owner ?? "Someone else";
}

/** Locking `file`, or giving its lock back. `reload` reads the locks again. */
export function lockItems(
  host: ActionHost,
  file: string,
  lock: FileLock | undefined,
  reload: () => Promise<void>,
): MenuItem[] {
  const change = (op: (path: string) => Promise<void>) => async (path: string) => {
    try {
      await op(path);
    } finally {
      await reload();
    }
  };
  if (!lock)
    return [
      {
        label: "Lock this file",
        title: "Keeps everyone else from pushing changes to it until you unlock it",
        disabled: !host.idle,
        onSelect: () =>
          void host.run(
            "Locking…",
            change((path) => lockFile(path, file)),
            `Locked ${file}. Unlock it once your changes are pushed.`,
          ),
      },
    ];
  const unlock = (force: boolean) => change((path) => unlockFile(path, lock.id, force));
  const unlocked = `Unlocked ${file}.`;
  if (lock.ours)
    return [
      {
        label: "Unlock this file",
        disabled: !host.idle,
        onSelect: () => void host.run("Unlocking…", unlock(false), unlocked),
      },
    ];
  return [
    {
      label: `Unlock although ${holder(lock)} has it…`,
      danger: true,
      disabled: !host.idle,
      onSelect: () =>
        host.openDialog({
          title: `Take the lock from ${holder(lock)}?`,
          message: `${lock.owner ?? "They"} may still be changing ${file}, and one of you would lose work. Ask first if you can. Some remotes only let an admin do this.`,
          confirmLabel: "Unlock",
          danger: true,
          onConfirm: () => host.run("Unlocking…", unlock(true), unlocked),
        }),
    },
  ];
}
