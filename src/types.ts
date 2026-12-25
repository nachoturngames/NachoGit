// Mirrors the structs in src-tauri/src/git/repo.rs and graph.rs.

export type RefKind = "local" | "remote" | "tag";

export interface RefInfo {
  name: string;
  short: string;
  kind: RefKind;
  target: string;
  /** For a local branch, the branch it pulls from, such as `origin/main`; null without one. */
  upstream?: string | null;
  /** For a remote branch, the branch it follows on its remote, as its fetch refspec maps it. */
  branch?: string | null;
}

export interface StashInfo {
  /** The commit it was made on. */
  base: string;
  name: string;
  id: string;
  message: string;
}

/** An editor installed on this computer. Mirrors src-tauri/src/git/files.rs. */
export interface Editor {
  id: string;
  name: string;
}

/** A commit nothing points to any more. Mirrors src-tauri/src/git/recover.rs. */
export interface LostCommit {
  id: string;
  summary: string;
  author: string;
  /** When it was made, in seconds since the epoch. */
  time: number;
  /** How many commits would come back with it, itself included. */
  count: number;
  /** It's a stash that was dropped. */
  stash: boolean;
  /** What git's reflog says moved HEAD off it, such as "reset: moving to HEAD~1", and when. */
  left: { action: string; time: number } | null;
}

export interface LostCommits {
  commits: LostCommit[];
  /** There are more than are listed. */
  truncated: boolean;
}

/** What to ignore, going by one file: itself, its extension, or its folder. */
export type IgnoreWhat = "file" | "extension" | "folder";

/** A remote, as the repository's config has it. Mirrors src-tauri/src/git/remotes.rs. */
export interface RemoteInfo {
  name: string;
  /** Where it fetches from; null when it has settings but no URL. */
  url: string | null;
  /** Where it pushes to, when that's set apart from `url`. */
  pushUrl: string | null;
}

/** Whether deleting a folder would lose anything: no, maybe or yes. */
export type FolderVerdict = "safe" | "check" | "work";

/** Mirrors `Folder` in src-tauri/src/git/folders.rs. */
export interface Folder {
  path: string;
  name: string;
  /** A broken one has a `.git` that git can't use; a plain one has none. */
  kind: "repository" | "worktree" | "broken" | "plain";
  /** For a worktree, the path of its repository's main folder. */
  main: string | null;
  /** The branch checked out; null when detached. */
  branch: string | null;
  /** The commit checked out; null before the first one. */
  head: string | null;
  changes: number;
  /** Commits no remote has, on any branch of a repository or on what a worktree has checked out. */
  unpushed: number;
  /** In seconds. */
  lastActivity: number | null;
  /** Means nothing for a plain folder. */
  verdict: FolderVerdict;
  /** Why, the most serious first. */
  reasons: string[];
}

export interface FolderSurvey {
  /** The folder looked in. */
  parent: string;
  folders: Folder[];
}

/** Mirrors `WorktreeInfo` in src-tauri/src/git/worktree.rs. */
export interface WorktreeInfo {
  /** Absolute path of the worktree's folder, as git records it. */
  path: string;
  /** The commit checked out there; null in a bare repository or before the first commit. */
  head: string | null;
  /** The branch checked out there; null when detached. */
  branch: string | null;
  /** The repository's original checkout, which can't be removed. */
  main: boolean;
  /** A bare repository's entry, which has no files checked out. */
  bare: boolean;
  /** Whether this is the worktree open in this tab. */
  current: boolean;
  /** The reason it was locked with, which may be empty; null when unlocked. */
  locked: string | null;
  /** Why git would prune it, usually that its folder is gone; null when it's fine. */
  prunable: string | null;
}

/** What the New worktree dialog asks git to make. */
export interface NewWorktree {
  /** The folder to make the worktree's folder in, and that folder's name. */
  parent: string;
  name: string;
  branch: string;
  /** Make `branch` as a new branch at `start` (HEAD when null), rather than check out an existing one. */
  create: boolean;
  start: string | null;
  /** Open the new worktree in a tab of its own. */
  open: boolean;
}

/** Mirrors `SubmoduleInfo` in src-tauri/src/git/submodule.rs. */
export interface SubmoduleInfo {
  /** Path inside the repository, with `/` separators. */
  path: string;
  /** Its name in `.gitmodules`; null when `.gitmodules` doesn't list it. */
  name: string | null;
  url: string | null;
  /** The commit this repository records for it; null when it's only in `.gitmodules`. */
  recorded: string | null;
  /** The commit checked out inside it; null when it isn't set up. */
  checkedOut: string | null;
  state: SubmoduleState;
  /** Whether files inside it are changed or untracked. */
  changes: boolean;
}

export type SubmoduleState = "notSetUp" | "inStep" | "moved" | "conflicted";

/** Mirrors `LfsInfo` in src-tauri/src/git/lfs.rs. */
export interface LfsInfo {
  /** Patterns the top-level `.gitattributes` stores with Git LFS. */
  patterns: string[];
  state: LfsState;
}

/** Whether the repository uses Git LFS, and whether git-lfs is ready to handle it. */
export type LfsState = "unused" | "ready" | "notInstalled" | "notSetUp";

/** The large file an LFS pointer stands for. */
export interface LfsObject {
  oid: string;
  /** Size in bytes. */
  size: number;
}

/** The refs, stashes and remotes alone, as the snapshot has them. */
export interface RefList {
  refs: RefInfo[];
  stashes: StashInfo[];
  remotes?: RemoteInfo[];
}

/** What changed in a repository being watched. Mirrors `Change` in src-tauri/src/git/watch.rs. */
export interface RepoChange {
  /** Refs, stashes, worktrees, submodules or settings. */
  git: boolean;
  /** The index, files, or a merge or rebase in progress. */
  files: boolean;
}

/** Where git looks when searching commits: in whole messages, or in the code they added or removed. */
export type SearchKind = "message" | "code";

export interface CommitRow {
  id: string;
  summary: string;
  author: string;
  time: number;
  col: number;
  color: number;
  merge: boolean;
  /** Whether it's a stash put in beside the commits, rather than one of them. */
  stash?: boolean;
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
  remotes?: RemoteInfo[];
  /** Every worktree of the repository, the main one first. */
  worktrees: WorktreeInfo[];
  /** The repository's submodules, by path. Nested ones aren't listed. */
  submodules: SubmoduleInfo[];
  lfs: LfsInfo;
  /** Only the latest commits were cloned; `deepen` gets the rest. */
  shallow?: boolean;
  /** Which folders are checked out, when not all of them are. */
  sparse?: SparseInfo | null;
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
  /** The commit that has the change, when it's not the one asked about: a stash keeps new files apart. */
  commit?: string;
}

export interface CommitDetails {
  id: string;
  parents: string[];
  author: Person;
  committer: Person;
  message: string;
  /** Whether it's signed, which isn't to say the signature is any good. */
  signed: boolean;
  /** Null when the first parent isn't available locally (shallow clone boundary). */
  files: FileChange[] | null;
}

/** A commit message template. Mirrors src-tauri/src/git/message.rs. */
export interface CommitTemplate {
  /** The lines a message starts with. */
  text: string;
  /** The comment lines, without their comment character. */
  hints: string;
}

/** The name and email new commits get. Mirrors src-tauri/src/git/identity.rs. */
export interface Identity {
  /** What applies here, from whichever of git's config files says so. */
  name: string | null;
  email: string | null;
  /** What this repository's own config says, which goes before the rest. */
  ownName: string | null;
  ownEmail: string | null;
}

export interface Signature {
  /** `unchecked`: the key isn't known here, or the program that checks it isn't set up. */
  state: "good" | "untrusted" | "expired" | "revoked" | "bad" | "refused" | "unchecked";
  signer: string | null;
  key: string | null;
}

// Mirrors src-tauri/src/git/status.rs and diff.rs.

export type ChangeKind =
  "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange" | "untracked" | "conflicted";

export interface StatusEntry {
  path: string;
  oldPath: string | null;
  status: ChangeKind;
}

export interface WorkingStatus {
  staged: StatusEntry[];
  unstaged: StatusEntry[];
  conflicted: StatusEntry[];
  /** The commit HEAD points at right now; null before the first commit. */
  headId: string | null;
  /** The branch checked out right now; null when HEAD is detached. */
  headBranch: string | null;
  /** The branch's upstream, e.g. `origin/main`; null when it has none. */
  upstream: string | null;
  /** The upstream has no such branch, as of the last fetch: it was deleted, or the remote is still empty. */
  upstreamGone?: boolean;
  /** The branch has no upstream, and there's no remote to push it to. */
  noRemote?: boolean;
  /** Commits the upstream doesn't have, as of the last fetch. */
  ahead: number;
  /** Upstream commits the branch doesn't have, as of the last fetch. */
  behind: number;
  /** A merge, rebase, cherry-pick or revert stopped halfway, usually on conflicts; null when there's none. */
  operation: RepoOperation | null;
  /** A search for the commit that broke something. */
  bisect?: Bisect | null;
}

// Mirrors src-tauri/src/git/unity.rs.

export interface UnityInfo {
  /** Where the projects are, from the top of the repository; empty for the top itself. */
  projects: string[];
  /** Whether scenes and prefabs are merged with Unity's own tool, or that isn't installed. */
  merging: "on" | "off" | "noTool";
}

/** Something staged in a Unity project without the `.meta` that belongs with it. */
export interface MissingMeta {
  /** The file or folder. */
  file: string;
  meta: string;
  /** Added with its `.meta` not staged, or not there at all; or deleted without it. */
  problem: "notStaged" | "notMade" | "leftBehind";
}

/** A game engine NachoGit helps with besides Unity. Mirrors src-tauri/src/git/engines.rs. */
export type Engine = "godot" | "unreal";

export interface EngineProject {
  engine: Engine;
  /** Where it is, from the top of the repository; empty for the top itself. */
  path: string;
  /** Folders the editor makes that git doesn't ignore yet. */
  unignored: string[];
  /** Kinds of file that should be stored with Git LFS, lockable, and aren't. */
  notInLfs: string[];
}

// Mirrors src-tauri/src/git/locks.rs.

/** A file locked with Git LFS, so only whoever holds the lock can push a change to it. */
export interface FileLock {
  id: string;
  path: string;
  owner: string | null;
  /** When it was taken, as in `2026-12-16T10:00:00Z`. */
  lockedAt: string | null;
  ours: boolean;
}

// Mirrors src-tauri/src/git/bisect.rs.

export interface BisectCommit {
  id: string;
  summary: string;
  author: string;
}

export interface Bisect {
  /** The branch or commit that was checked out before, to go back to. */
  start: string;
  /** The commit to try. */
  current: BisectCommit;
  /** Whether that's checked out, which it isn't with git's `--no-checkout`. */
  checkedOut: boolean;
  /** How many commits it can still be; null until git knows one that works and one that doesn't. */
  left: number | null;
  /** About how many more to try, this one included. */
  tries: number;
  /** The commit that broke it, once that's certain. */
  found: BisectCommit | null;
  /** The commits it can be when all that are left were skipped. */
  suspects: BisectCommit[];
  /** No commit can have broken it, going by what was said of them. */
  contradiction: boolean;
}

/** What trying a commit showed: it works, it's broken, or it can't be told. */
export type Verdict = "good" | "bad" | "skip";

// Mirrors src-tauri/src/git/merge.rs.

export type OperationKind = "merge" | "rebase" | "cherry-pick" | "revert";

/** An operation git stopped in the middle of, whoever started it. */
export interface RepoOperation {
  kind: OperationKind;
  /** A rebase's branch; null for the others, or a rebase of a detached HEAD. */
  branch: string | null;
  /** The commit message so far (first line), such as "Merge branch 'feature'"; for a rebase, of the commit it stopped on. */
  message: string | null;
  /** The commit being merged, replayed, copied or reverted; null for a rebase that stopped between commits. */
  commit?: string | null;
  /** The commit a rebase replays onto; null for the others. */
  onto?: string | null;
  /** A rebase's position: the commit it stopped on (from 1) and how many it replays. */
  step: number | null;
  total: number | null;
}

/** How a merge or rebase, or a step of one, ended. */
export type MergeOutcome =
  | { kind: "up-to-date" | "fast-forward" | "merged" | "rebased" | "picked" | "reverted" | "aborted" }
  | { kind: "conflicts"; files: string[] };

/** What a merge or rebase, or a step of one, did, and how to undo it if it moved a branch. */
export interface Integration {
  outcome: MergeOutcome;
  step: UndoStep | null;
}

/** What applying a patch did. Mirrors src-tauri/src/git/patch.rs. */
export type PatchApplied = "commits" | "changes" | "conflicts";

export interface PatchResult {
  applied: PatchApplied;
  step: UndoStep | null;
}

// Mirrors src-tauri/src/git/rebase.rs.

/** The commits an interactive rebase from `base` would replay. */
export interface RebasePlan {
  /** The branch checked out, which the rebase rewrites. */
  branch: string;
  /** The commit they're replayed onto, which stays as it is. */
  base: string;
  baseSummary: string;
  /** Oldest first, the order git replays them in. */
  commits: PlanCommit[];
}

export interface PlanCommit {
  id: string;
  summary: string;
  /** The whole message. */
  message: string;
  author: string;
  /** Author time, in seconds since the epoch. */
  time: number;
}

/** What to do with a commit: squash and fixup meld it into the one before; fixup drops its message. */
export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop";

/** One line of the todo list, oldest first. */
export interface TodoItem {
  id: string;
  action: RebaseAction;
  /** The new message, for "reword". */
  message: string | null;
}

/** What to do with a stopped operation. A merge can't skip. */
export type OperationStep = "continue" | "skip" | "abort";

// Mirrors src-tauri/src/git/conflict.rs.

/** A run of lines both sides agree on, one settled though they differ, or a conflict. */
export type ConflictRegion =
  | { kind: "common"; lines: string[] }
  /** `lines` is the result: a side's own when git merged it from there, or neither's when edited by hand. */
  | { kind: "merged"; lines: string[]; ours: string[]; theirs: string[] }
  | {
      kind: "conflict";
      ours: string[];
      /** The common ancestor's lines, when git wrote them (diff3 and zdiff3 styles). */
      base: string[] | null;
      theirs: string[];
      /** What git wrote after the markers, such as "HEAD" and "feature". */
      oursLabel: string;
      theirsLabel: string;
    };

/** A conflicted file, as the conflict editor shows it. */
export interface ConflictFile {
  path: string;
  /** Whether each side has the file; false for a side that deleted it. */
  inOurs: boolean;
  inTheirs: boolean;
  /** Whether the common ancestor has it; if so, a side without it deleted it. */
  inBase: boolean;
  /** The path is a submodule, which can't be resolved in the app. */
  submodule: boolean;
  /** The working file split at its conflict markers; null when it can't be edited in the app. */
  regions: ConflictRegion[] | null;
  /** Why `regions` is null. */
  reason: string | null;
  /** What to say about each side when one has to be taken whole. */
  versions: { ours: ConflictVersion; theirs: ConflictVersion } | null;
  /** Every line ends in CRLF. Where only some do, those lines keep their "\r". */
  crlf: boolean;
  /** The file ends with a line break. */
  finalNewline: boolean;
  /** When the file ends in a conflict: whether each side ends with a line break. */
  sideNewlines: { ours: boolean; theirs: boolean } | null;
  /** Identifies what the working path held as read; saving and taking a side check it hasn't changed since. */
  fingerprint: string;
}

/** One side's version of a file that can't be mixed line by line. */
export interface ConflictVersion {
  /** In bytes; null when this side doesn't have the file. */
  size: number | null;
  /** The last commit on this side that changed or deleted it. */
  changed: { summary: string; time: number } | null;
}

/** One side of a conflict. */
export type ConflictSide = "ours" | "theirs";

/** What to check out: a local branch, a remote branch (tracked locally), or a detached commit. */
export type CheckoutTarget =
  { kind: "local"; name: string } | { kind: "remote"; name: string } | { kind: "detached"; target: string };

// Mirrors src-tauri/src/git/update.rs.

/** How bringing a branch up to date with a remote one went. It only ever moves forward. */
export type BranchUpdate =
  | { kind: "updated" | "up-to-date" }
  /** Both sides have commits the other lacks, so it was left alone. */
  | { kind: "diverged"; upstream: string; ahead: number; behind: number }
  /** Git wouldn't move it, usually because of uncommitted changes. */
  | { kind: "blocked"; message: string }
  | { kind: "fetch-failed"; message: string }
  /** The local branch follows another remote branch than the one asked for. */
  | { kind: "other-upstream"; upstream: string };

export interface UpdatedBranch {
  /** The local branch's short name. */
  branch: string;
  update: BranchUpdate;
  step: UndoStep | null;
}

/** What a reset does with the changes: keep them staged, keep them unstaged, or drop them. */
export type ResetMode = "soft" | "mixed" | "hard";

/** How a pull combines fetched commits with local ones. "default" follows the user's git config. */
export type PullMode = "default" | "ff-only" | "merge" | "rebase";

export type LineKind = "context" | "add" | "del";

export interface DiffLine {
  kind: LineKind;
  text: string;
  oldNo: number | null;
  newNo: number | null;
  noNewline: boolean;
}

export interface Hunk {
  /** Fingerprint of the hunk's content; identifies it when staging. */
  id: string;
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
  /** Unresolved merge conflict; hunks come from git's combined diff. */
  conflict: boolean;
  /** File mode change, which hunk and line staging leave out. */
  modeChange: { old: string; new: string } | null;
  /** Set when the path is a submodule: the commits it moved between (null for added or removed). */
  submodule: { old: string | null; new: string | null; dirty: boolean } | null;
  /** Set when either side is a Git LFS pointer: the large file on each side (null where it isn't one). */
  lfs: { old: LfsObject | null; new: LfsObject | null } | null;
  hunks: Hunk[];
}

/** Which diff of a working-tree file to show. */
export type DiffSource = "staged" | "unstaged" | "untracked";

export interface HunkPick {
  /** The `Hunk.id` the selection was made on. */
  id: string;
  /** Indices into the hunk's lines; null takes the whole hunk. */
  lines: number[] | null;
}

/** A commit that changed a file, and what the file was called in it. */
export interface HistoryEntry {
  id: string;
  summary: string;
  author: string;
  email: string;
  /** Author time, in seconds since the epoch. */
  time: number;
  /** The file's path in this commit. */
  path: string;
  /** Its path before, when this commit renamed or copied it. */
  oldPath: string | null;
  status: FileStatus;
}

/** The commits that changed a file, newest first, following renames. */
export interface FileHistory {
  entries: HistoryEntry[];
  /** More commits changed the file than are listed. */
  truncated: boolean;
}

export interface BlameCommit {
  id: string;
  summary: string;
  author: string;
  email: string;
  time: number;
  /** Lines changed in the working folder and not committed yet. */
  uncommitted: boolean;
}

/** Which commit last changed each line of a file. */
export interface Blame {
  commits: BlameCommit[];
  /** The file's lines in order, each naming its commit by index. */
  lines: { commit: number; text: string }[];
  /** The file has more lines than are shown. */
  truncated: boolean;
}

/** A file's history or blame, open in place of the commit graph. */
export interface FileView {
  /** The file as it's named in the working folder. */
  file: string;
  /** Its name in HEAD, when it differs, as for a staged rename: history is looked up by it. */
  historyFile?: string | null;
  mode: "history" | "blame";
  /** The commit to blame the file in; null for the working folder. */
  rev: string | null;
  /** The file's name in `rev`, when it had another then. */
  revFile?: string | null;
}

/** The files git tracks, for finding one by name. */
export interface TrackedFiles {
  files: string[];
  /** The repository tracks more files than are listed. */
  truncated: boolean;
}

/** One side of a comparison: what to give git, and what to call it. */
export interface CompareSide {
  rev: string;
  label: string;
}

/** A comparison to show: what `head` has that `base` doesn't. */
export interface CompareSpec {
  base: CompareSide;
  head: CompareSide;
  /** Compares the files of the two as they are, rather than what `head` changed since they split. */
  direct: boolean;
}

export interface ComparedCommit {
  id: string;
  summary: string;
  author: string;
  /** Author time, in seconds since the epoch. */
  time: number;
}

/** Mirrors src-tauri/src/git/compare.rs. */
export interface Comparison {
  /** The commits whose files are compared: where the two split (or the base itself), and the head. */
  from: string;
  to: string;
  /** The two have no commit in common. */
  unrelated: boolean;
  /** Not every commit is in this clone, so `unrelated` and the counts may be wrong. */
  shallow: boolean;
  /** Commits only `head` has, newest first; the latest of them when there are many. */
  commits: ComparedCommit[];
  ahead: number;
  behind: number;
  files: FileChange[];
}

/** What the diff view is showing. */
export type DiffTarget =
  /** One commit against another, which needn't be its parent. */
  | { kind: "range"; from: string; to: string; file: string; oldFile: string | null }
  | {
      kind: "working";
      file: string;
      oldFile: string | null;
      source: DiffSource;
      /** How the file changed, if known: new and renamed files have no history under their name yet. */
      status?: ChangeKind;
    }
  | { kind: "commit"; id: string; file: string; oldFile: string | null };

/** What making a folder a repository would come to. Mirrors src-tauri/src/git/create.rs. */
export interface NewRepo {
  /** The branch it starts on. */
  branch: string;
  hasFiles: boolean;
  /** The repository the folder is inside, if it is. */
  inside: string | null;
}

/** One side of an image's diff. `size` is in bytes, of the large file when it's stored with Git LFS. */
export type ImageVersion = { size: number } & (
  { state: "ready"; /** In base64. */ data: string } | { state: "tooLarge" } | { state: "notDownloaded" }
);

/** An image before and after a change; null where there was none. */
export interface ImageVersions {
  old: ImageVersion | null;
  new: ImageVersion | null;
}

/** What git last reported while cloning. */
export interface CloneProgress {
  /** Git's progress line, such as "Receiving objects:  45% (450/1000)". */
  text: string;
  percent: number | null;
}

/** A repository to clone: `url` into a new folder `name` inside `parent`. */
export interface CloneJob {
  url: string;
  parent: string;
  name: string;
  /** How much of it to get; everything if not given. */
  amount?: CloneAmount;
}

/**
 * Everything; every commit but an older version of a file only when something needs it; or the
 * latest commits alone. Mirrors src-tauri/src/git/clone.rs.
 */
export type CloneAmount = "everything" | "filesWhenNeeded" | "latest" | "someFolders";

/** Which folders a sparse checkout has. Mirrors src-tauri/src/git/sparse.rs. */
export interface SparseInfo {
  /** Set up by folder: the files at the top, and each folder listed with everything in it. */
  cone: boolean;
  /** In cone mode, the folders checked out; none means only the files at the top. */
  folders: string[];
  /** Otherwise, the patterns that say what's checked out. */
  patterns: string[];
}

/** What a tab is asked to show: a repository to open, one to clone and open, or every folder in another. */
export type TabTarget =
  | { kind: "open"; path: string }
  | { kind: "clone"; job: CloneJob }
  | { kind: "folders" }
  /** An empty tab that starts by asking what to create or clone. */
  | { kind: "ask"; about: "create" | "clone" };

// Mirrors src-tauri/src/git/undo.rs.

/** Where HEAD points: a branch (`id` null if it has no commits), or a commit when `branch` is null. */
export interface HeadState {
  branch: string | null;
  id: string | null;
}

/** A `branch.<name>.<key>` setting, kept so a deleted branch comes back with its upstream. */
export interface BranchConfigEntry {
  key: string;
  value: string;
}

/** A change NachoGit made that can be undone, as the command that made it returned it. */
export type UndoStep =
  | { kind: "commit"; branch: string | null; before: string | null; after: string; amend: boolean; summary: string }
  | { kind: "checkout"; before: HeadState; after: HeadState }
  | {
      kind: "createBranch";
      name: string;
      id: string;
      config: BranchConfigEntry[];
      /** Where HEAD was, if the new branch was checked out too. */
      switchedFrom: HeadState | null;
    }
  | { kind: "deleteBranch"; name: string; id: string; config: BranchConfigEntry[] }
  | { kind: "renameBranch"; old: string; new: string; id: string }
  | {
      kind: "moveHead";
      /** What moved the branch: "pull", "merge", "rebase", "cherry-pick", "revert". */
      operation: string;
      branch: string | null;
      before: string;
      after: string;
      /** Where HEAD was, if a merge or rebase checked `branch` out first. Undo switches back. */
      switchedFrom?: HeadState | null;
    }
  /** A branch that wasn't checked out moved. */
  | { kind: "moveBranch"; operation: string; name: string; before: string; after: string }
  | {
      kind: "reset";
      mode: ResetMode;
      branch: string | null;
      before: string;
      after: string;
      /** The tree that was staged, if a mixed reset unstaged changes. */
      index?: string | null;
    }
  | { kind: "createTag"; name: string; id: string }
  | { kind: "deleteTag"; name: string; id: string };

/** What to start in a terminal. Mirrors `Options` in src-tauri/src/terminal/mod.rs. */
export interface TerminalOptions {
  /** What to call it when asking whether to stop it. */
  name: string;
  cwd: string;
  /** The command to run, or null for a shell to type in. */
  command: string | null;
  cols: number;
  rows: number;
}

export interface TerminalExit {
  code: number;
  /** What ended it, if that was a signal. */
  signal: string | null;
}

export interface BusyTerminal {
  id: number;
  name: string;
}

export interface SuggestedCommand {
  name: string;
  command: string;
}

/**
 * How CI went on a commit, all of it taken together. "none" if nothing ran, and "local" if the
 * commit isn't on a remote yet. Mirrors `CiState` in src-tauri/src/forge/mod.rs.
 */
export type CiState = "none" | "passed" | "pending" | "failed" | "local";

/** Mirrors `CiStates` in src-tauri/src/forge/mod.rs. */
export interface CiStates {
  /** Whether the repository is on GitHub or GitLab, with an account to ask there. */
  available: boolean;
  /** What would tell more about it, if an account is missing. */
  signIn: AccountPage | null;
  /** By commit id. */
  states: Record<string, CiState>;
  /** The commits not every remote has answered for. What `states` says about one, if anything, may change. */
  incomplete: string[];
  /** In how many seconds to ask about those again. */
  retryIn: number | null;
}

/** Where NachoGit has an account of its own. Mirrors `Kind` in src-tauri/src/forge/mod.rs. */
export type ForgeKind = "github" | "gitlab";

/** An account in the settings: the one on github.com or gitlab.com, or tokens for other GitLabs. Mirrors `Offer`. */
export type AccountPage = ForgeKind | "token";

/** Whose account github.com or gitlab.com is asked with. Mirrors `Account` in src-tauri/src/forge/mod.rs. */
export type Account =
  /** One signed in to from NachoGit, and the page to take its access back on. */
  | { kind: "own"; login: string | null; manageUrl: string }
  /** The one the `gh` or `glab` command-line tool is signed in to. */
  | { kind: "tool" }
  | { kind: "none" };

/** A self-hosted GitLab there's a token for. Mirrors `GitLabHost` in src-tauri/src/forge/tokens.rs. */
export interface GitLabHost {
  host: string;
  login: string | null;
  /** Whether it no longer accepts the token. */
  refused: boolean;
}

/** Where to approve a sign-in. Mirrors `Prompt` in src-tauri/src/forge/device.rs. */
export interface SignInPrompt {
  /** The code to type in there, if it takes one. */
  code: string | null;
  url: string;
}

/** Mirrors `SignIn` in src-tauri/src/forge/mod.rs. `kept` is whether it will last after NachoGit closes. */
export type SignInResult = { kind: "done"; kept: boolean } | { kind: "denied" | "expired" | "cancelled" };

/** Mirrors `CiJobs` in src-tauri/src/forge/mod.rs. */
export interface CiJobs {
  state: CiState;
  /** The ones that need a look first. */
  jobs: CiJob[];
  /** Whether there are more than are listed. */
  more: boolean;
  /** In how many seconds to ask again, when some couldn't be read. */
  retryIn: number | null;
}

export type JobState = "failed" | "warned" | "running" | "waiting" | "cancelled" | "passed" | "skipped";

/** One thing that ran on a commit. Mirrors `CiJob` in src-tauri/src/forge/mod.rs. */
export interface CiJob {
  name: string;
  /** Where it ran: the host and the project's path there. */
  project: string;
  /** The workflow, stage or app it's part of. */
  group: string | null;
  state: JobState;
  /** What it says about itself. */
  note: string | null;
  /** Its log, always a web address. */
  url: string | null;
  /** When it started and finished, in ISO 8601. */
  started: string | null;
  finished: string | null;
}

/** An open pull request, or a merge request on GitLab. Mirrors `PullRequest` in src-tauri/src/forge/pulls.rs. */
export interface PullRequest {
  kind: ForgeKind;
  /** Where it would be merged: the host and the project's path there. */
  project: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
  author: string | null;
  /** The branch it would merge, and the one it would go into. */
  branch: string;
  base: string;
  /** The newest commit on `branch`, once the forge knows. */
  head: string | null;
  /** The path of the project `branch` is in; null when that's gone or can't be seen. */
  source: string | null;
  /** Whether that's another project than the one it would be merged in. */
  fork: boolean;
  /** The remote that has `branch`, if one of this repository's does. */
  remote: string | null;
  /** In ISO 8601. */
  updated: string;
}

/** An open issue. Mirrors src-tauri/src/forge/issues.rs. */
export interface Issue {
  kind: ForgeKind;
  /** The project it's in: the host and the project's path there. */
  project: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  /** Whether it's assigned to the account asking. */
  mine: boolean;
  labels: string[];
  /** In ISO 8601. */
  updated: string;
}

export interface Issues {
  /** What the repository is on; null if there's no one to ask. */
  kind: ForgeKind | null;
  signIn: AccountPage | null;
  /** Those assigned to the account asking first, then the most recently updated. */
  list: Issue[];
  more: boolean;
  /** In how many seconds to ask again, when some couldn't be read. */
  retryIn: number | null;
}

/** Mirrors `PullRequests` in src-tauri/src/forge/pulls.rs. */
export interface PullRequests {
  /** What the repository is on; null if it's on neither, or there's no account to ask with. */
  kind: ForgeKind | null;
  signIn: AccountPage | null;
  /** The most recently updated first. */
  list: PullRequest[];
  /** Whether there are more than are listed. */
  more: boolean;
  /** In how many seconds to ask again, when some couldn't be read. */
  retryIn: number | null;
}

/** One pull request, as it is now. Mirrors `PullDetails` in src-tauri/src/forge/review.rs. */
export interface PullDetails {
  /** The branch it goes into now. */
  base: string;
  /** `merging` is GitLab doing it in the background. */
  state: "open" | "merging" | "merged" | "closed";
  body: string;
  /** The newest commit in it. */
  head: string;
  /** A commit of the branch it goes into, to compare with. */
  baseId: string;
  /** What people last said about merging it; not approved means they asked for changes. */
  reviews: { author: string | null; approved: boolean }[];
  /** The oldest first. */
  comments: { author: string | null; body: string; at: string }[];
  moreComments: boolean;
  /** Whether this account made it. */
  mine: boolean;
  canApprove: boolean;
  canRequestChanges: boolean;
  canMerge: boolean;
  readiness: { kind: "ready"; but: string | null } | { kind: "checking" } | { kind: "blocked"; why: string };
  /** The ways it may be merged, the usual first. */
  methods: MergeMethod[];
  /** Whether to delete its branch after, to start with; null if that can't be chosen. */
  deleteBranch: boolean | null;
}

export type MergeMethod = "merge" | "squash" | "rebase";

export type PullVerdict = "approve" | "requestChanges" | "comment";

/** How merging went. Mirrors `MergedPull` in src-tauri/src/forge/review.rs. */
export interface MergedPull {
  /** False when it was only accepted, to be merged in a moment. */
  done: boolean;
  /** Why its branch is still there, if it was to be deleted. */
  branchKept: string | null;
}

/** What to start a new pull request with. Mirrors `PullDraft` in src-tauri/src/forge/pulls.rs. */
export interface PullDraft {
  kind: ForgeKind;
  /** The local branch it's from. */
  branch: string;
  /** Where it can go, the usual first. */
  targets: PullTarget[];
  title: string;
  body: string;
  /** The remote the branch is pushed to first, if that has commits to get. */
  push: { remote: string; commits: number; isNew: boolean } | null;
}

/** A project a pull request can go to. Mirrors `Target` in src-tauri/src/forge/pulls.rs. */
export interface PullTarget {
  /** The host and the project's path there. */
  project: string;
  /** Some of the branches it could go into, and the usual one. */
  bases: string[];
  base: string;
  /** The branch it can't go into: the one it's from, in its own project. */
  from: string | null;
  /** Whether it can only be made in the browser. */
  browserOnly: boolean;
}

/** A pull request to make from the branch a `PullDraft` is for. Mirrors `NewPull` in src-tauri/src/forge/pulls.rs. */
export interface NewPull {
  /** The project of a `PullTarget`. */
  target: string;
  title: string;
  body: string;
  base: string;
  draft: boolean;
}

/** What checking out a pull request did. Mirrors `CheckedOut` in src-tauri/src/git/pull_request.rs. */
export interface CheckedOutPull extends UpdatedBranch {
  /** The remote branch it's from, as a full ref name; null when its repository is gone. */
  from: string | null;
  /** The remote added for it, when it's from a fork that had none. */
  added: string | null;
}
