import { useSyncExternalStore } from "react";
import type { RepoSnapshot } from "../types";

/** A command saved for a repository, such as `pnpm dev`. */
export interface RunCommand {
  id: string;
  name: string;
  command: string;
}

// In the app's own settings, by repository, so nothing is added to the repository.
const KEY = "nachogit.runCommands";

type Saved = Record<string, RunCommand[]>;
const NONE: RunCommand[] = [];

function isCommand(value: unknown): value is RunCommand {
  if (!value || typeof value !== "object") return false;
  const { id, name, command } = value as Record<string, unknown>;
  return typeof id === "string" && typeof name === "string" && typeof command === "string";
}

function read(): Saved {
  const all: Saved = {};
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (parsed && typeof parsed === "object") {
      for (const [repo, list] of Object.entries(parsed)) {
        if (Array.isArray(list)) all[repo] = list.filter(isCommand);
      }
    }
  } catch {
    // Unreadable: start without any.
  }
  return all;
}

// One list for every tab: a repository's worktrees show the same commands.
let current: Saved | null = null;
const listeners = new Set<() => void>();

export function runCommands(repo: string | null): RunCommand[] {
  current ??= read();
  return (repo && current[repo]) || NONE;
}

function save(repo: string, list: RunCommand[]) {
  current = { ...(current ?? read()), [repo]: list };
  if (list.length === 0) delete current[repo];
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // Kept for now; it just won't survive a restart.
  }
  listeners.forEach((listener) => listener());
}

/** Saves a command, in place of the one with its id if there is one. */
export function saveRunCommand(repo: string, command: RunCommand) {
  const list = runCommands(repo);
  const known = list.some((c) => c.id === command.id);
  save(repo, known ? list.map((c) => (c.id === command.id ? command : c)) : [...list, command]);
}

export function removeRunCommand(repo: string, id: string) {
  save(
    repo,
    runCommands(repo).filter((c) => c.id !== id),
  );
}

export function newCommandId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function useRunCommands(repo: string | null): RunCommand[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => runCommands(repo),
  );
}

/** What a repository's commands are saved under: its main checkout, which its worktrees share. */
export function commandsKey(repo: RepoSnapshot): string {
  return repo.worktrees.find((w) => w.main)?.path ?? repo.path;
}

/** For tests: forgets what was read, as a restart does. */
export function forgetRunCommands() {
  current = null;
}
