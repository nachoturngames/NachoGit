import { useCallback, useEffect, useRef, useState } from "react";
import { engineProjects, missingCompanions } from "../api";
import type { Engine, EngineProject, MissingMeta, WorkingStatus } from "../types";

const DISMISSED_KEY = "nachogit.engineSetupDismissed";

function dismissed(): string[] {
  try {
    const keys: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(keys) ? keys.filter((k) => typeof k === "string") : [];
  } catch {
    return [];
  }
}

export const ENGINE_NAMES: Record<Engine, string> = { godot: "Godot", unreal: "Unreal" };

/** Whether a project has setting up left to do. */
export function needsSetUp(p: EngineProject): boolean {
  return p.unignored.length > 0 || p.notInLfs.length > 0;
}

/** What setting a project up does, in a sentence. */
export function setUpSummary(p: EngineProject): string {
  const parts: string[] = [];
  if (p.unignored.length > 0) parts.push(`ignore ${list(p.unignored)}, which the editor makes`);
  if (p.notInLfs.length > 0) parts.push(`store ${list(p.notInLfs)} files with Git LFS, so they can be locked`);
  const where = p.path ? ` in ${p.path}` : "";
  return `This is ${p.engine === "unreal" ? "an" : "a"} ${ENGINE_NAMES[p.engine]} project${where}. NachoGit can ${parts.join(", and ")}.`;
}

function list(items: string[]): string {
  return items.length <= 2 ? items.join(" and ") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const NONE: MissingMeta[] = [];

/** Whether `status` has a change to what says how a project is set up: ignored folders, LFS, a project file. */
export function touchesEngineSettings(status: WorkingStatus | null): boolean {
  return Boolean(
    status?.unstaged.some((e) => /(^|\/)\.git(ignore|attributes)$/.test(e.path)) ||
    status?.staged.some((e) => /(^|\/)(\.git(ignore|attributes)|project\.godot|[^/]*\.uproject)$/.test(e.path)),
  );
}

/**
 * What NachoGit does for Godot and Unreal projects: setting them up, and what's staged without Godot's own files.
 * `settingsReads` counts the times the status was read while it had a change in `touchesEngineSettings`: another
 * edit to the same file reads as the same status, so the count is what shows it.
 */
export function useEngines(
  path: string | undefined,
  headId: string | null,
  status: WorkingStatus | null,
  settingsReads: number,
) {
  const [info, setInfo] = useState<{ path: string; list: EngineProject[] } | null>(null);
  // `staged`: the staged files it was worked out for.
  const [missing, setMissing] = useState<{ path: string; staged: string; list: MissingMeta[] } | null>(null);
  const [hidden, setHidden] = useState(dismissed);

  // Only the latest scan counts: an older one may finish after it.
  const latest = useRef(0);
  const reload = useCallback(async (path: string) => {
    const request = ++latest.current;
    const list = (await engineProjects(path).catch(() => null)) ?? [];
    if (request === latest.current) setInfo({ path, list });
  }, []);
  // Ignoring a folder or tracking a kind of file changes these. While one is
  // changed, each read of the status may follow another edit to it.
  const settingsSeen = touchesEngineSettings(status) ? settingsReads : null;
  useEffect(() => {
    if (path) void reload(path);
  }, [path, headId, settingsSeen, reload]);

  const projects = info && info.path === path ? info.list : [];
  const godot = projects.filter((p) => p.engine === "godot").map((p) => p.path);
  // As text, so the effect below runs when the list changes, not on every render.
  const godotKey = JSON.stringify(godot);
  const staged = status?.staged;
  const unstaged = status?.unstaged;
  const stagedKey = JSON.stringify((staged ?? []).map((e) => e.path));
  useEffect(() => {
    const folders: string[] = JSON.parse(godotKey);
    if (!path || folders.length === 0 || !staged?.length) return;
    let current = true;
    missingCompanions(path, folders)
      .then((list) => current && setMissing({ path, staged: stagedKey, list }))
      .catch(() => current && setMissing(null));
    return () => {
      current = false;
    };
    // `unstaged` too: the editor may just have made one.
  }, [path, godotKey, staged, stagedKey, unstaged]);

  const keyOf = (p: EngineProject) => `${path}\0${p.engine}\0${p.path}`;
  const offer = projects.find((p) => needsSetUp(p) && !hidden.includes(keyOf(p))) ?? null;

  const dismiss = (p: EngineProject) => {
    const keys = [...dismissed().filter((k) => k !== keyOf(p)), keyOf(p)];
    setHidden(keys);
    try {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(keys));
    } catch {
      // Not remembered; it's offered again next time.
    }
  };

  return {
    projects,
    /** A project to offer setting up, unless that was dismissed. */
    offer,
    dismiss,
    reload,
    // Not what was worked out for other staged files: it could offer to stage the wrong file.
    missing:
      godot.length > 0 && staged?.length && missing && missing.path === path && missing.staged === stagedKey
        ? missing.list
        : NONE,
  };
}
