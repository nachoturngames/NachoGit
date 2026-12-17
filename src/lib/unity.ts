import { useCallback, useEffect, useState } from "react";
import { missingMetas, unityInfo } from "../api";
import type { MissingMeta, UnityInfo, WorkingStatus } from "../types";

const DISMISSED_KEY = "nachogit.unityMergeDismissed";

function dismissed(): string[] {
  try {
    const paths: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(paths) ? paths.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** What NachoGit does for a Unity project: how its scenes are merged, and what's staged without its `.meta`. */
export function useUnity(path: string | undefined, headId: string | null, status: WorkingStatus | null) {
  const [info, setInfo] = useState<{ path: string; now: UnityInfo | null } | null>(null);
  const [missing, setMissing] = useState<{ path: string; list: MissingMeta[] } | null>(null);
  const [hidden, setHidden] = useState(dismissed);

  const reload = useCallback(async (path: string) => {
    const now = await unityInfo(path).catch(() => null);
    setInfo({ path, now });
  }, []);
  // A project is known by a file git has, so one being added shows up once that's staged.
  const adding = status?.staged.some((e) => e.path.endsWith("ProjectSettings/ProjectVersion.txt")) ?? false;
  useEffect(() => {
    if (path) void reload(path);
  }, [path, headId, adding, reload]);

  // A late answer about another repository is left out.
  const here = info && info.path === path ? info.now : null;
  const projects = here?.projects;
  const staged = status?.staged;
  const unstaged = status?.unstaged;
  useEffect(() => {
    if (!path || !projects || !staged?.length) return;
    let current = true;
    missingMetas(path, projects)
      .then((list) => current && setMissing({ path, list }))
      .catch(() => current && setMissing(null));
    return () => {
      current = false;
    };
    // `unstaged` too: Unity may just have made one that was missing.
  }, [path, projects, staged, unstaged]);

  const dismiss = useCallback(() => {
    if (!path) return;
    const paths = [...dismissed().filter((p) => p !== path), path];
    setHidden(paths);
    try {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(paths));
    } catch {
      // Not remembered; it's offered again next time.
    }
  }, [path]);

  return {
    info: here,
    /** Whether to offer merging with Unity's tool. */
    offer: here?.merging === "off" && path !== undefined && !hidden.includes(path),
    dismiss,
    reload,
    missing: projects && staged?.length && missing && missing.path === path ? missing.list : NONE,
  };
}

const NONE: MissingMeta[] = [];

/** What's wrong, in a sentence or two, about files staged without their `.meta`. */
export function metaWarning(missing: MissingMeta[]): string {
  const name = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const left = missing.filter((m) => m.problem === "leftBehind");
  const added = missing.filter((m) => m.problem !== "leftBehind");
  const parts: string[] = [];
  if (added.length > 0) {
    const what = added.length === 1 ? `${name(added[0].file)} is` : `${added.length} files or folders are`;
    parts.push(`${what} staged without a .meta, so whatever uses ${added.length === 1 ? "it" : "them"} may lose it.`);
    if (added.some((m) => m.problem === "notMade")) parts.push("Open the project in Unity to have it made.");
  }
  if (left.length > 0)
    parts.push(
      left.length === 1
        ? `${name(left[0].file)} is deleted, but its .meta stays.`
        : `${left.length} files are deleted, but their .meta files stay.`,
    );
  return parts.join(" ");
}
