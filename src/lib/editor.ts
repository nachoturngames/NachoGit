import { useEffect, useSyncExternalStore } from "react";
import { listEditors, logError } from "../api";
import type { Editor } from "../types";

const KEY = "nachogit.editor";

function saved(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    // Storage blocked: go by what's installed.
    return null;
  }
}

/** The editors on this computer, and which one to open files in. */
export interface Editors {
  installed: Editor[];
  /** The one chosen, or the first installed; null for the system's text editor. */
  chosen: Editor | null;
}

// One value for every tab, so a change in one applies to all.
let current: Editors = { installed: [], chosen: null };
let asked = false;
const listeners = new Set<() => void>();

function update(next: Editors) {
  current = next;
  listeners.forEach((listener) => listener());
}

/** Looks for editors the first time it's called. */
function find() {
  if (asked) return;
  asked = true;
  listEditors().then(
    (installed) => {
      const id = saved();
      // One that has been uninstalled gives way to one that's there.
      update({ installed, chosen: installed.find((e) => e.id === id) ?? installed[0] ?? null });
    },
    (e) => {
      asked = false;
      logError(`Couldn't look for editors: ${e}`);
    },
  );
}

export function setEditor(id: string) {
  const chosen = current.installed.find((e) => e.id === id);
  if (!chosen) return;
  update({ ...current, chosen });
  try {
    localStorage.setItem(KEY, id);
  } catch {
    // Not remembered; fine.
  }
}

export function useEditors(): Editors {
  useEffect(find, []);
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}
