import type { Folder, FolderVerdict } from "../types";

const KEY = "nachogit.folders";

/** Where the Folders tab looks: in which folder, and for which names. */
export interface FoldersPlace {
  parent: string | null;
  filter: string;
}

export function savedPlace(): FoldersPlace {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (parsed && typeof parsed === "object") {
      const { parent, filter } = parsed as Record<string, unknown>;
      return {
        parent: typeof parent === "string" ? parent : null,
        filter: typeof filter === "string" ? filter : "",
      };
    }
  } catch {
    // Unreadable: ask again.
  }
  return { parent: null, filter: "" };
}

/** Saves it, best effort. */
export function savePlace(place: FoldersPlace): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(place));
  } catch {
    // Not remembered; it's asked for again next time.
  }
}

export const VERDICTS: Record<FolderVerdict, string> = {
  safe: "Safe to delete",
  check: "Check first",
  work: "Has work",
};

export interface FolderRow {
  folder: Folder;
  /** Whether it's shown under the repository it's a worktree of. */
  nested: boolean;
}

/** The folders in the order they're shown, each repository's worktrees after it, and those that aren't repositories apart. */
export function arrange(folders: Folder[]): { rows: FolderRow[]; plain: Folder[] } {
  const listed = new Set(folders.filter((f) => f.kind === "repository").map((f) => f.path));
  const under = (f: Folder) => (f.main !== null && listed.has(f.main) ? f.main : null);
  const rows = folders
    .filter((f) => f.kind !== "plain" && under(f) === null)
    .flatMap((folder) => [
      { folder, nested: false },
      ...folders.filter((f) => under(f) === folder.path).map((f) => ({ folder: f, nested: true })),
    ]);
  return { rows, plain: folders.filter((f) => f.kind === "plain") };
}

/** The repositories to fetch to bring every folder up to date: worktrees share their repository's. */
export function toFetch(folders: Folder[]): string[] {
  const paths = folders.flatMap((f) =>
    f.kind === "repository" ? f.path : f.kind === "worktree" ? (f.main ?? []) : [],
  );
  return [...new Set(paths)];
}

/** Runs `work` on every item, `limit` at a time. `work` handles its own errors. */
export async function eachOf<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  const worker = async () => {
    for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
