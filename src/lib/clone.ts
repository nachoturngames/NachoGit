/**
 * The folder name git would pick for a clone of `url`: its last part, without
 * a trailing `.git`. Empty if there's nothing to go on yet.
 */
export function repoNameFromUrl(url: string): string {
  let rest = url.trim().replace(/[/\\]+$/, "");
  // A path to a repository's .git folder clones as the folder above it.
  rest = rest.replace(/[/\\]\.git$/, "");
  const last = rest.split(/[/\\:]/).pop() ?? "";
  return last.replace(/\.git$/, "").replace(/^\.+$/, "");
}

/** `parent` and `name` joined with the separator `parent` already uses. */
export function joinPath(parent: string, name: string): string {
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  return parent.endsWith(sep) ? parent + name : parent + sep + name;
}

const FOLDER_KEY = "nachogit.cloneFolder";

/** The folder the last clone went into, if remembered. */
export function lastCloneFolder(): string | null {
  try {
    return localStorage.getItem(FOLDER_KEY);
  } catch {
    return null;
  }
}

export function rememberCloneFolder(folder: string): void {
  try {
    localStorage.setItem(FOLDER_KEY, folder);
  } catch {
    // Not remembered; the next clone starts from the home folder.
  }
}
