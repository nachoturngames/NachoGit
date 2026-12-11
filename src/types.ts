// Mirrors the structs in src-tauri/src/git/repo.rs and graph.rs.

export type RefKind = "local" | "remote" | "tag";

export interface RefInfo {
  name: string;
  short: string;
  kind: RefKind;
  target: string;
}

export interface StashInfo {
  name: string;
  id: string;
  message: string;
}

export interface CommitRow {
  id: string;
  summary: string;
  author: string;
  time: number;
  col: number;
  color: number;
  merge: boolean;
}

export interface GraphData {
  width: number;
  /** Flattened `[col, startRow, endRow, color, ...]`, sorted by startRow. */
  runs: number[];
  /** Flattened `[row, fromCol, toCol, color, ...]`, sorted by row. */
  bends: number[];
}

export interface RepoSnapshot {
  path: string;
  name: string;
  headBranch: string | null;
  headId: string | null;
  refs: RefInfo[];
  stashes: StashInfo[];
  commits: CommitRow[];
  graph: GraphData;
}

export interface Person {
  name: string;
  email: string;
  time: number;
}

export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "copied";

export interface FileChange {
  path: string;
  status: FileStatus;
  oldPath: string | null;
}

export interface CommitDetails {
  id: string;
  parents: string[];
  author: Person;
  committer: Person;
  message: string;
  /** Null when the first parent isn't available locally (shallow clone boundary). */
  files: FileChange[] | null;
}

// Mirrors src-tauri/src/git/status.rs and diff.rs.

export type ChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechange"
  | "untracked"
  | "conflicted";

export interface StatusEntry {
  path: string;
  oldPath: string | null;
  status: ChangeKind;
}

export interface WorkingStatus {
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  conflicted: StatusEntry[];
}

export type LineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: LineKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
  noNewline: boolean;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  binary: boolean;
  /** Whether single hunks and lines can be staged or unstaged. */
  lineOps: boolean;
  truncated: boolean;
  hunks: Hunk[];
}

/** Which diff of a working-tree file to show. */
export type DiffSource = "staged" | "unstaged" | "untracked";

export interface HunkPick {
  header: string;
  /** Indices into the hunk's lines; null takes the whole hunk. */
  lines: number[] | null;
}

/** What the diff view is showing. */
export type DiffTarget =
  | { kind: "working"; file: string; oldFile: string | null; source: DiffSource }
  | { kind: "commit"; id: string; file: string; oldFile: string | null };
