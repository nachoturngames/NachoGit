import { Channel, invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { open, save } from "@tauri-apps/plugin-dialog";
import { error as writeLogError } from "@tauri-apps/plugin-log";
import type {
  Account,
  Blame,
  BusyTerminal,
  CheckedOutPull,
  CheckoutTarget,
  CiJobs,
  CiStates,
  CloneAmount,
  CloneProgress,
  CommitDetails,
  Comparison,
  ConflictFile,
  ConflictSide,
  DiffSource,
  DiffTarget,
  Editor,
  Engine,
  EngineProject,
  FileDiff,
  FileHistory,
  FolderSurvey,
  FileLock,
  ForgeKind,
  GitLabHost,
  HunkPick,
  IgnoreWhat,
  Issues,
  ImageVersions,
  Integration,
  Identity,
  CommitTemplate,
  LfsInfo,
  LostCommits,
  NewPull,
  NewRepo,
  MissingMeta,
  NewWorktree,
  OperationKind,
  PatchResult,
  OperationStep,
  MergedPull,
  MergeMethod,
  PullDetails,
  PullDraft,
  PullVerdict,
  PullMode,
  PullRequest,
  PullRequests,
  RebasePlan,
  RefList,
  RepoChange,
  RepoSnapshot,
  ResetMode,
  SearchKind,
  SignInPrompt,
  SignInResult,
  SubmoduleInfo,
  SuggestedCommand,
  TerminalExit,
  TerminalOptions,
  TodoItem,
  TrackedFiles,
  Signature,
  UndoStep,
  UnityInfo,
  Verdict,
  UpdatedBranch,
  WorkingStatus,
  WorktreeInfo,
} from "./types";

export function openRepo(path: string): Promise<RepoSnapshot> {
  return invoke("open_repo", { path });
}

/** Just the refs, stashes and remotes, to see whether anything moved. */
export function listRefs(path: string): Promise<RefList> {
  return invoke("list_refs", { path });
}

let nextWatchId = 1;

/**
 * Calls `onChange` whenever anything changes the repository at `path`, this app included, and
 * `onReady` once it's watching. Returns a function that stops. If it can't watch, it says so in
 * the log.
 */
export function watchRepo(path: string, onChange: (change: RepoChange) => void, onReady: () => void): () => void {
  const id = nextWatchId++;
  let stopped = false;
  const channel = new Channel<RepoChange>();
  channel.onmessage = (change) => {
    if (!stopped) onChange(change);
  };
  const started = invoke("watch_repo", { id, path, onChange: channel }).then(
    () => {
      if (!stopped) onReady();
    },
    (e) => logError(`Couldn't watch ${path} for changes: ${e}`),
  );
  return () => {
    stopped = true;
    // Not before it has started, or there'd be nothing to stop yet.
    void started.then(() => invoke("unwatch_repo", { id })).catch((e) => logError(`Couldn't stop watching: ${e}`));
  };
}

/** The root of the repository `path` is in, as `openRepo` reports it. */
export function repoRoot(path: string): Promise<string> {
  return invoke("repo_root", { path });
}

export function commitDetails(path: string, id: string): Promise<CommitDetails> {
  return invoke("commit_details", { path, id });
}

/** The repository path passed on the command line, if any. */
export function launchPath(): Promise<string | null> {
  return invoke("launch_path");
}

/** Shows a folder picker. Resolves to null if the user cancels. */
export async function pickRepoFolder(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false, title: "Open a Git repository" });
  return typeof picked === "string" ? picked : null;
}

/** Shows a folder picker for the folder repositories are kept in. Resolves to null if the user cancels. */
export async function pickParentFolder(): Promise<string | null> {
  const picked = await open({ directory: true, multiple: false, title: "Choose the folder your repositories are in" });
  return typeof picked === "string" ? picked : null;
}

/** Shows a folder picker for where to start a repository. Resolves to null if the user cancels. */
export async function pickNewRepoFolder(): Promise<string | null> {
  const picked = await open({
    directory: true,
    multiple: false,
    canCreateDirectories: true,
    title: "Choose a folder for the new repository",
  });
  return typeof picked === "string" ? picked : null;
}

/** What making the folder at `path` a repository would come to. Rejects if it can't be one; see ALREADY_REPO. */
export function checkNewRepo(path: string): Promise<NewRepo> {
  return invoke("check_new_repo", { path });
}

/** Makes the folder at `path` a repository with no commits. Files in it stay as they are. */
export function createRepo(path: string): Promise<void> {
  return invoke("create_repo", { path });
}

/** In the error when a folder that's to become a repository is one. Mirrors `check` in create.rs. */
export const ALREADY_REPO = "is already a repository";

/** Shows a folder picker for where to clone. Resolves to null if the user cancels. */
export async function pickCloneFolder(start: string | null): Promise<string | null> {
  const picked = await open({
    directory: true,
    multiple: false,
    title: "Choose where to clone",
    defaultPath: start ?? undefined,
  });
  return typeof picked === "string" ? picked : null;
}

/** Shows a folder picker for where to put a new worktree. Resolves to null if the user cancels. */
export async function pickWorktreeFolder(start: string | null): Promise<string | null> {
  const picked = await open({
    directory: true,
    multiple: false,
    title: "Choose where to put the worktree",
    defaultPath: start ?? undefined,
  });
  return typeof picked === "string" ? picked : null;
}

/** The user's home folder, or null if it can't be found. */
export function homeFolder(): Promise<string | null> {
  return homeDir().catch(() => null);
}

/** Rejects with the reason if `parent`/`name` can't be cloned into. */
export function checkCloneTarget(parent: string, name: string): Promise<void> {
  return invoke("check_clone_target", { parent, name });
}

let nextCloneId = 1;

/**
 * Clones `url` into a new folder `name` inside `parent`. `done` resolves to the
 * new repository's path; `cancel` stops the clone, and `done` then rejects.
 */
export function cloneRepo(
  url: string,
  parent: string,
  name: string,
  amount: CloneAmount,
  onProgress: (progress: CloneProgress) => void,
): { done: Promise<string>; cancel: () => void } {
  const id = nextCloneId++;
  // The backend sends a first message once it has the clone under `id`; a
  // cancel sent before that would find nothing to stop, so it waits.
  let registered = () => {};
  const ready = new Promise<void>((resolve) => (registered = resolve));
  const channel = new Channel<CloneProgress>();
  channel.onmessage = (progress) => {
    registered();
    onProgress(progress);
  };
  const done = invoke<string>("clone_repo", { id, url, parent, name, amount, onProgress: channel });
  const cancel = () =>
    void ready.then(() => invoke("cancel_clone", { id })).catch((e) => logError(`Couldn't cancel a clone: ${e}`));
  return { done, cancel };
}

/** Gets the commits a clone of only the latest ones left out. */
export function deepen(path: string): Promise<void> {
  return invoke("deepen", { path });
}

/** Adds a worktree as `job` says and resolves to its folder's path. */
export function addWorktree(path: string, job: Omit<NewWorktree, "open">): Promise<string> {
  const { parent, name, branch, create, start } = job;
  return invoke("add_worktree", { path, parent, name, branch, create, start });
}

/** Removes the linked worktree at `worktree`; `force` also throws away its uncommitted changes. */
export function removeWorktree(path: string, worktree: string, force: boolean): Promise<void> {
  return invoke("remove_worktree", { path, worktree, force });
}

export function lockWorktree(path: string, worktree: string, reason: string): Promise<void> {
  return invoke("lock_worktree", { path, worktree, reason });
}

export function unlockWorktree(path: string, worktree: string): Promise<void> {
  return invoke("unlock_worktree", { path, worktree });
}

/** Re-reads the worktree list, which another tab may have changed. */
export function listWorktrees(path: string): Promise<WorktreeInfo[]> {
  return invoke("list_worktrees", { path });
}

/**
 * What each folder in `parent` is and has going on. `filter` is part of a name, or with `*` for any
 * characters, a whole one; blank is every folder.
 */
export function surveyFolders(parent: string, filter: string): Promise<FolderSurvey> {
  return invoke("survey_folders", { parent, filter });
}

/** Forgets worktrees whose folders are gone. */
export function pruneWorktrees(path: string): Promise<void> {
  return invoke("prune_worktrees", { path });
}

/** Re-reads the submodules, which another tab may have moved. */
export function listSubmodules(path: string): Promise<SubmoduleInfo[]> {
  return invoke("list_submodules", { path });
}

/** Sets up the submodules at `paths` if needed and checks out the commit the repository records in each. */
export function updateSubmodules(path: string, paths: string[]): Promise<void> {
  return invoke("update_submodules", { path, paths });
}

/** Copies submodule URLs from `.gitmodules` into the repository's config. */
export function syncSubmodules(path: string): Promise<void> {
  return invoke("sync_submodules", { path });
}

/** Clones `url` into `folder` inside the repository and stages it as a submodule. */
export function addSubmodule(path: string, url: string, folder: string): Promise<void> {
  return invoke("add_submodule", { path, url, folder });
}

/** Stores files matching `pattern` with Git LFS from their next commit, adding it to `.gitattributes`. */
export function lfsTrack(path: string, pattern: string, lockable: boolean): Promise<void> {
  return invoke("lfs_track", { path, pattern, lockable });
}

/** What there is of Unity in the repository; null without a project. */
export function unityInfo(path: string): Promise<UnityInfo | null> {
  return invoke("unity_info", { path });
}

/** Merges scenes and prefabs with Unity's own tool, or stops doing so. Only changes this clone's settings. */
export function setUnityMerge(path: string, on: boolean): Promise<void> {
  return invoke("set_unity_merge", { path, on });
}

/** What's staged in the Unity `projects` without its `.meta`. */
export function missingMetas(path: string, projects: string[]): Promise<MissingMeta[]> {
  return invoke("missing_metas", { path, projects });
}

/** The Godot and Unreal projects in the repository, and what of setting them up is left. */
export function engineProjects(path: string): Promise<EngineProject[]> {
  return invoke("engine_projects", { path });
}

/** Ignores what the editor of the project at `project` makes, and stores Unreal's assets with LFS, lockable. */
export function setUpEngine(path: string, engine: Engine, project: string): Promise<void> {
  return invoke("set_up_engine", { path, engine, project });
}

/** What's staged in the Godot `projects` without its `.uid` or `.import`. */
export function missingCompanions(path: string, projects: string[]): Promise<MissingMeta[]> {
  return invoke("missing_companions", { path, projects });
}

/** The files locked on the remote, and by whom. */
export function listLocks(path: string): Promise<FileLock[]> {
  return invoke("list_locks", { path });
}

export function lockFile(path: string, file: string): Promise<void> {
  return invoke("lock_file", { path, file });
}

/** Gives back a lock; `force` also takes someone else's away. */
export function unlockFile(path: string, id: string, force: boolean): Promise<void> {
  return invoke("unlock_file", { path, id, force });
}

/** The files stored with Git LFS, which are the ones to lock. */
export function lockableFiles(path: string): Promise<string[]> {
  return invoke("lockable_files", { path });
}

/** Downloads the large files of the commit checked out, in place of their pointers. */
export function lfsPull(path: string): Promise<void> {
  return invoke("lfs_pull", { path });
}

/** Re-reads whether the repository uses Git LFS and git-lfs is ready, which can change outside the app. */
export function lfsInfo(path: string): Promise<LfsInfo> {
  return invoke("lfs_info", { path });
}

/** Runs `git lfs install`, then downloads the repository's large files. */
export function lfsSetUp(path: string): Promise<void> {
  return invoke("lfs_set_up", { path });
}

export function workingStatus(path: string): Promise<WorkingStatus> {
  return invoke("working_status", { path });
}

export function workingFileDiff(
  path: string,
  file: string,
  oldFile: string | null,
  source: DiffSource,
  ignoreSpace = false,
): Promise<FileDiff> {
  return invoke("working_file_diff", { path, file, oldFile, source, ignoreSpace });
}

export function commitFileDiff(
  path: string,
  id: string,
  file: string,
  oldFile: string | null,
  ignoreSpace = false,
): Promise<FileDiff> {
  return invoke("commit_file_diff", { path, id, file, oldFile, ignoreSpace });
}

/** A file's diff between any two commits. */
export function rangeFileDiff(
  path: string,
  from: string,
  to: string,
  file: string,
  oldFile: string | null,
  ignoreSpace = false,
): Promise<FileDiff> {
  return invoke("range_file_diff", { path, from, to, file, oldFile, ignoreSpace });
}

/**
 * What `head` has that `base` doesn't, each a ref, a commit or anything git takes for one. The
 * files are those changed since the two split, or with `direct` all that differ.
 */
export function compare(path: string, base: string, head: string, direct: boolean): Promise<Comparison> {
  return invoke("compare", { path, base, head, direct });
}

/** Both versions of the image `target` is a diff of. */
export function diffImages(path: string, target: DiffTarget): Promise<ImageVersions> {
  const source =
    target.kind === "commit"
      ? { kind: "commit", id: target.id }
      : target.kind === "range"
        ? { kind: "range", from: target.from, to: target.to }
        : { kind: "working", source: target.source };
  return invoke("diff_images", { path, file: target.file, oldFile: target.oldFile, source });
}

/** Both sides of an image in conflict, or resolved since: `old` is ours and `new` is theirs. */
export function conflictImages(path: string, file: string): Promise<ImageVersions> {
  return invoke("diff_images", { path, file, oldFile: null, source: { kind: "conflict" } });
}

/** The commits that changed `file`, newest first, following renames. */
export function fileHistory(path: string, file: string): Promise<FileHistory> {
  return invoke("file_history", { path, file });
}

/** Which commit last changed each line of `file`, in commit `rev` or, if null, in the working folder. */
export function blame(path: string, file: string, rev: string | null): Promise<Blame> {
  return invoke("blame", { path, file, rev });
}

/** The files git tracks, for the command palette to find one by name. */
export function trackedFiles(path: string): Promise<TrackedFiles> {
  return invoke("tracked_files", { path });
}

export function stageFiles(path: string, files: string[]): Promise<void> {
  return invoke("stage_files", { path, files });
}

export function unstageFiles(path: string, files: string[]): Promise<void> {
  return invoke("unstage_files", { path, files });
}

export function stageAll(path: string): Promise<void> {
  return invoke("stage_all", { path });
}

export function unstageAll(path: string): Promise<void> {
  return invoke("unstage_all", { path });
}

/** Stages picks from the unstaged diff (`from: "unstaged"`) or unstages them from the staged one. */
export function applyHunks(path: string, file: string, from: DiffSource, picks: HunkPick[]): Promise<void> {
  return invoke("apply_hunks", { path, file, from, picks });
}

/** Throws away unstaged changes to whole files. Untracked files are deleted; staged changes stay. */
export function discardFiles(path: string, files: string[]): Promise<void> {
  return invoke("discard_files", { path, files });
}

/** Throws away picked hunks or lines of a file's unstaged changes. */
export function discardHunks(path: string, file: string, picks: HunkPick[]): Promise<void> {
  return invoke("discard_hunks", { path, file, picks });
}

/** Stashes all changes, and untracked files if asked. An empty message lets git write one. */
export function stashPush(path: string, message: string, includeUntracked: boolean): Promise<void> {
  return invoke("stash_push", { path, message, includeUntracked });
}

/** Stashes the changes to these files alone, new files included. */
export function stashFiles(path: string, files: string[], message: string): Promise<void> {
  return invoke("stash_files", { path, files, message });
}

/**
 * Commits nothing points to any more, as far as the reflogs know, or with `deep` out of
 * everything git still has, which can take minutes.
 */
export function lostCommits(path: string, deep: boolean): { done: Promise<LostCommits>; cancel: () => void } {
  const id = nextSearchId++;
  const done = invoke<LostCommits>("lost_commits", { id, path, deep });
  const cancel = () => void invoke("cancel_search", { id }).catch((e) => logError(`Couldn't stop a search: ${e}`));
  return { done, cancel };
}

/** Puts a dropped stash back in the list. */
export function restoreStash(path: string, id: string): Promise<void> {
  return invoke("restore_stash", { path, id });
}

/** The editors installed on this computer, best guess first. */
export function listEditors(): Promise<Editor[]> {
  return invoke("list_editors");
}

/** Opens the working copy of a file in an editor from `listEditors`, or the system's text editor when null. */
export function openInEditor(path: string, file: string, editor: string | null): Promise<void> {
  return invoke("open_in_editor", { path, file, editor });
}

/** Shows the working copy of a file in Finder, Explorer or the file manager. */
export function revealFile(path: string, file: string): Promise<void> {
  return invoke("reveal_file", { path, file });
}

/** Adds an untracked file, or others like it, to `.gitignore`. */
export function ignoreFile(path: string, file: string, what: IgnoreWhat): Promise<void> {
  return invoke("ignore_file", { path, file, what });
}

/** Applies a stash, and with `pop` drops it too. Fails if `name` no longer holds `id`. */
export function stashApply(path: string, name: string, id: string, pop: boolean): Promise<void> {
  return invoke("stash_apply", { path, name, id, pop });
}

/** Deletes a stash. Fails if `name` no longer holds `id`. */
export function stashDrop(path: string, name: string, id: string): Promise<void> {
  return invoke("stash_drop", { path, name, id });
}

/**
 * Commits what's staged. An amend fails unless HEAD is still `expectedHead`.
 * This and the other changes below resolve to how to undo them, or null.
 */
export function commit(
  path: string,
  message: string,
  amend: boolean,
  expectedHead: string | null,
): Promise<UndoStep | null> {
  return invoke("commit", { path, message, amend, expectedHead });
}

/**
 * Melds what's staged into an earlier commit on `branch`, the one checked out. If a later commit
 * is in the way, it's refused and nothing changes.
 */
export function fixupCommit(path: string, id: string, branch: string): Promise<UndoStep | null> {
  return invoke("fixup_commit", { path, id, branch });
}

/** Starts looking for the commit that broke something, between `good`, which works, and `bad`. */
export function startBisect(path: string, good: string, bad: string): Promise<void> {
  return invoke("start_bisect", { path, good, bad });
}

/** Says whether a commit works, the one checked out unless `id` is given. */
export function markBisect(path: string, verdict: Verdict, id: string | null = null): Promise<void> {
  return invoke("mark_bisect", { path, verdict, id });
}

/** Ends the search, and checks out what was checked out before it. */
export function stopBisect(path: string): Promise<void> {
  return invoke("stop_bisect", { path });
}

/** Who commits in this repository are made as. */
export function readIdentity(path: string): Promise<Identity> {
  return invoke("identity", { path });
}

/** The commit message template `commit.template` names, if any. */
export function commitTemplate(path: string): Promise<CommitTemplate | null> {
  return invoke("commit_template", { path });
}

/** Sets it for this repository alone. An empty name or email goes back to what's set for all of them. */
export function setIdentity(path: string, name: string, email: string): Promise<void> {
  return invoke("set_identity", { path, name, email });
}

/** Checks a signed commit's signature. */
export function commitSignature(path: string, id: string): Promise<Signature> {
  return invoke("commit_signature", { path, id });
}

/** Creates a branch at `start` (HEAD when null), checking it out if asked. */
export function createBranch(
  path: string,
  name: string,
  start: string | null,
  checkout: boolean,
): Promise<UndoStep | null> {
  return invoke("create_branch", { path, name, start, checkout });
}

export function renameBranch(path: string, old: string, name: string): Promise<UndoStep | null> {
  return invoke("rename_branch", { path, old, new: name });
}

/** Deletes a local branch. Without `force`, git refuses if it has unmerged commits. */
export function deleteBranch(path: string, name: string, force: boolean): Promise<UndoStep | null> {
  return invoke("delete_branch", { path, name, force });
}

/**
 * Checks out the local branch for the remote branch `name` (`origin/dev`), making it if needed, and
 * moves it forward to what the remote has now. Rejects only if the checkout fails.
 */
export function checkoutRemote(path: string, name: string): Promise<UpdatedBranch> {
  return invoke("checkout_remote", { path, name });
}

/** Moves a local branch that isn't checked out forward to its upstream, fetched first. */
export function pullBranch(path: string, name: string): Promise<UpdatedBranch> {
  return invoke("pull_branch", { path, name });
}

export function createTag(path: string, name: string, id: string): Promise<UndoStep | null> {
  return invoke("create_tag", { path, name, id });
}

/** Deletes a tag here, leaving any copy on a remote. */
export function deleteTag(path: string, name: string): Promise<UndoStep | null> {
  return invoke("delete_tag", { path, name });
}

/** Pushes one tag. Git refuses if the remote has another tag of that name. */
export function pushTag(path: string, remote: string, name: string): Promise<void> {
  return invoke("push_tag", { path, remote, name });
}

/** Deletes a tag on `remote`. Fails if it has no such tag. */
export function deleteRemoteTag(path: string, remote: string, name: string): Promise<void> {
  return invoke("delete_remote_tag", { path, remote, name });
}

/** Adds a remote without fetching from it. */
export function addRemote(path: string, name: string, url: string): Promise<void> {
  return invoke("add_remote", { path, name, url });
}

export function renameRemote(path: string, old: string, name: string): Promise<void> {
  return invoke("rename_remote", { path, old, new: name });
}

export function setRemoteUrl(path: string, name: string, url: string): Promise<void> {
  return invoke("set_remote_url", { path, name, url });
}

/** Removes a remote with its remote branches. Local branches that tracked it stay, without an upstream. */
export function removeRemote(path: string, name: string): Promise<void> {
  return invoke("remove_remote", { path, name });
}

/** Copies the commit `id` onto `branch`, which must be the one checked out (null: a detached HEAD). */
export function cherryPick(path: string, id: string, branch: string | null): Promise<Integration> {
  return invoke("cherry_pick", { path, id, branch });
}

/** Checks out only `folders`, each with everything in it, and the files at the top of the repository. */
export function setSparse(path: string, folders: string[]): Promise<void> {
  return invoke("set_sparse", { path, folders });
}

/** Checks every file out again. */
export function disableSparse(path: string): Promise<void> {
  return invoke("disable_sparse", { path });
}

/** The folders right inside `parent` ("" for the top) in the commit checked out. */
export function sparseFolders(path: string, parent: string): Promise<string[]> {
  return invoke("sparse_folders", { path, parent });
}

/** Asks where to save a patch, then saves commit `id` there. Resolves to the file, or null if the user cancels. */
export async function exportPatch(path: string, id: string, name: string): Promise<string | null> {
  const dest = await save({
    title: "Save commit as patch",
    defaultPath: name,
    filters: [{ name: "Patch", extensions: ["patch", "diff"] }],
  });
  if (!dest) return null;
  await invoke("export_patch", { path, id, dest });
  return dest;
}

/** Shows a file picker for a patch to apply. Resolves to null if the user cancels. */
export async function pickPatchFile(): Promise<string | null> {
  const picked = await open({
    multiple: false,
    title: "Apply a patch",
    filters: [{ name: "Patch", extensions: ["patch", "diff", "eml", "mbox"] }],
  });
  return typeof picked === "string" ? picked : null;
}

/** Applies the patch at `file`: as commits when it has them, else as staged changes. */
export function applyPatch(path: string, file: string): Promise<PatchResult> {
  return invoke("apply_patch", { path, file });
}

/** Commits the opposite of the commit `id` to `branch`, which must be the one checked out. */
export function revertCommit(path: string, id: string, branch: string | null): Promise<Integration> {
  return invoke("revert_commit", { path, id, branch });
}

/** Moves `branch`, which must be the one checked out, to the commit `id`. */
export function resetBranch(
  path: string,
  id: string,
  mode: ResetMode,
  branch: string | null,
): Promise<UndoStep | null> {
  return invoke("reset_branch", { path, id, mode, branch });
}

export function checkout(path: string, target: CheckoutTarget): Promise<UndoStep | null> {
  return invoke("checkout", { path, target });
}

/**
 * Merges `source` (a full ref name or commit id) into the local branch `into`, checking `into` out
 * first. Fast-forwards when it can, unless `noFf`. Refuses with uncommitted changes to tracked files.
 */
export function mergeBranch(path: string, source: string, into: string, noFf: boolean): Promise<Integration> {
  return invoke("merge_branch", { path, source, into, noFf });
}

/** Rebases the local branch `branch` onto `onto` (a full ref name or commit id), leaving `branch` checked out. */
export function rebaseBranch(path: string, branch: string, onto: string): Promise<Integration> {
  return invoke("rebase_branch", { path, branch, onto });
}

/** The commits after `base` on the branch checked out, for editing them. Refuses a range with a merge in it. */
export function rebasePlan(path: string, base: string): Promise<RebasePlan> {
  return invoke("rebase_plan", { path, base });
}

/**
 * Rebases `branch` onto `base` as `todo` (every planned commit, oldest first) says. Refuses if
 * `branch` is no longer checked out.
 */
export function rebaseInteractive(path: string, branch: string, base: string, todo: TodoItem[]): Promise<Integration> {
  return invoke("rebase_interactive", { path, branch, base, todo });
}

/**
 * Continues (staging the files that were in conflict, once they have no conflict markers), skips
 * the stopped commit of, or aborts the operation in progress, which must be a `kind`.
 */
export function resolveOperation(path: string, kind: OperationKind, step: OperationStep): Promise<Integration> {
  return invoke("resolve_operation", { path, kind, step });
}

/** Reads a file in conflict, or one resolved since, for the conflict resolver. */
export function conflictFile(path: string, file: string): Promise<ConflictFile> {
  return invoke("conflict_file", { path, file });
}

/**
 * Saves a conflicted file's resolved text, line breaks and all, and stages
 * it. Fails if the file changed since it was read with `fingerprint`. Gives
 * the new fingerprint, for saving it again.
 */
export function resolveConflict(path: string, file: string, text: string, fingerprint: string): Promise<string> {
  return invoke("resolve_conflict", { path, file, text, fingerprint });
}

/** Resolves a conflicted file by taking one side's whole version, and stages it. Gives the new fingerprint. */
export function takeConflictSide(path: string, file: string, side: ConflictSide, fingerprint: string): Promise<string> {
  return invoke("take_conflict_side", { path, file, side, fingerprint });
}

/**
 * Reverses `step`. Fails with a message starting with STALE_UNDO if the
 * repository has moved on since, and with UNDO_LOCAL_CHANGES if undoing a pull
 * would overwrite uncommitted changes; `force` discards them.
 */
export function undoStep(path: string, step: UndoStep, force = false): Promise<void> {
  return invoke("undo", { path, step, force });
}

/** Makes an undone `step` again. Fails as `undoStep` does. */
export function redoStep(path: string, step: UndoStep, force = false): Promise<void> {
  return invoke("redo", { path, step, force });
}

/** The start of the error when undo or redo finds the repository moved on. Mirrors STALE in undo.rs. */
export const STALE_UNDO = "The repository has changed since";

/** The start of the error when undo or redo would overwrite uncommitted changes. Mirrors LOCAL_CHANGES in undo.rs. */
export const UNDO_LOCAL_CHANGES = "Uncommitted changes are in the way";

/** Fetches all remotes, pruning deleted remote branches. */
export function fetchAll(path: string): Promise<void> {
  return invoke("fetch", { path });
}

let nextFetchId = 1;

/**
 * Fetches all remotes without ever asking for credentials: what it can't do quietly fails. After
 * `cancel`, `done` rejects as soon as git has stopped, unless the fetch had finished.
 */
export function fetchInBackground(path: string): { done: Promise<void>; cancel: () => void } {
  const id = nextFetchId++;
  const done = invoke<void>("fetch_in_background", { id, path });
  const cancel = () => void invoke("cancel_fetch", { id }).catch((e) => logError(`Couldn't stop a fetch: ${e}`));
  return { done, cancel };
}

let nextSearchId = 1;

/**
 * Searches every commit the graph shows for `query`, calling `onFound` with the ids of those that match
 * as git finds them. `cancel` stops it, and `done` then resolves.
 */
export function searchCommits(
  path: string,
  query: string,
  kind: SearchKind,
  onFound: (ids: string[]) => void,
): { done: Promise<void>; cancel: () => void } {
  const id = nextSearchId++;
  const channel = new Channel<string[]>();
  channel.onmessage = onFound;
  const done = invoke<void>("search_commits", { id, path, query, kind, onFound: channel });
  const cancel = () => void invoke("cancel_search", { id }).catch((e) => logError(`Couldn't stop a search: ${e}`));
  return { done, cancel };
}

/** Pulls into the branch checked out. Given a `branch`, fails if that's no longer the one. */
export function pull(path: string, mode: PullMode, branch: string | null = null): Promise<UndoStep | null> {
  return invoke("pull", { path, mode, branch });
}

/**
 * Pushes local branch `branch`, or the current one when null, setting its upstream if it has none.
 * `force` replaces the remote branch unless it has commits this repository hasn't fetched or, with git 2.30 or
 * newer, ones that were never part of this branch.
 */
export function push(path: string, force: boolean, branch: string | null): Promise<void> {
  return invoke("push", { path, force, branch });
}

let nextTerminalId = 1;

/**
 * Starts a shell, or a command in one. `onOutput` gets what it prints, and `onExit` how it ended
 * once all of that has come. `started` rejects if it couldn't be started.
 */
export function startTerminal(
  options: TerminalOptions,
  onOutput: (data: Uint8Array) => void,
  onExit: (exit: TerminalExit) => void,
): { id: number; started: Promise<void> } {
  const id = nextTerminalId++;
  const channel = new Channel<ArrayBuffer | TerminalExit>();
  channel.onmessage = (message) => {
    if (message instanceof ArrayBuffer) onOutput(new Uint8Array(message));
    else onExit(message);
  };
  return { id, started: invoke("start_terminal", { id, options, onEvent: channel }) };
}

/** Types `data` into a terminal. */
export function writeTerminal(id: number, data: string): Promise<void> {
  return invoke("write_terminal", { id, data });
}

export function resizeTerminal(id: number, cols: number, rows: number): Promise<void> {
  return invoke("resize_terminal", { id, cols, rows });
}

/** Says that many more bytes of a terminal's output are on screen. It waits for this when far ahead. */
export function terminalTakenIn(id: number, bytes: number): Promise<void> {
  return invoke("terminal_taken_in", { id, bytes });
}

/**
 * Ends everything started in a terminal. Resolves once it's all gone. `now` doesn't give it time to
 * clean up first.
 */
export function stopTerminal(id: number, now: boolean): Promise<void> {
  return invoke("stop_terminal", { id, now });
}

/** The terminals that stopping would interrupt, in every tab. */
export function busyTerminals(): Promise<BusyTerminal[]> {
  return invoke("busy_terminals");
}

/** Commands to offer for the project at `path`, such as its package.json scripts. Runs nothing. */
export function suggestCommands(path: string): Promise<SuggestedCommand[]> {
  return invoke("suggest_commands", { path });
}

/** How CI went on the commits `ids`. Having no one to ask, or no connection, isn't an error. */
export function ciStates(path: string, ids: string[]): Promise<CiStates> {
  return invoke("ci_states", { path, ids });
}

/** What ran on the commit `id`, or on the newest one of `pull`, or null when there's no one to ask. */
export function ciJobs(path: string, id: string, pull: PullRequest | null = null): Promise<CiJobs | null> {
  return invoke("ci_jobs", { path, id, pull });
}

/** The open issues of the repository's project on GitHub or GitLab. */
export function issues(path: string): Promise<Issues> {
  return invoke("issues", { path });
}

/** The open pull requests of the repository's projects on GitHub and GitLab. */
export function pullRequests(path: string): Promise<PullRequests> {
  return invoke("pull_requests", { path });
}

/** What a pull request is like now. */
export function pullDetails(path: string, pull: PullRequest): Promise<PullDetails> {
  return invoke("pull_details", { path, pull });
}

/** Gets the commits of a pull request, if they aren't here yet. It makes no branch for them. */
export function fetchPull(path: string, pull: PullRequest, base: string, head: string): Promise<void> {
  return invoke("fetch_pull", { path, pull, base, head });
}

/** Approves a pull request whose newest commit is `head` and that goes into `base`, asks for changes, or comments on it. */
export function reviewPull(
  path: string,
  pull: PullRequest,
  review: { head: string; base: string; verdict: PullVerdict; body: string },
): Promise<void> {
  return invoke("review_pull", { path, pull, review });
}

/** Merges a pull request, as long as its newest commit is still `head` and it still goes into `base`. */
export function mergePull(
  path: string,
  pull: PullRequest,
  merge: { head: string; base: string; method: MergeMethod; deleteBranch: boolean },
): Promise<MergedPull> {
  return invoke("merge_pull", { path, pull, merge });
}

/** What to start a pull request from `branch` with. Rejects with the reason if there can't be one. */
export function pullDraft(path: string, branch: string): Promise<PullDraft> {
  return invoke("pull_draft", { path, branch });
}

/** Pushes `branch` if it has to be, then makes a pull request from it. */
export function createPull(path: string, branch: string, pull: NewPull): Promise<PullRequest> {
  return invoke("create_pull", { path, branch, pull });
}

/** Pushes `branch` if it has to be, and gives the page to make a pull request from it on. */
export function pullPage(path: string, branch: string, target: string, base: string): Promise<string> {
  return invoke("pull_page", { path, branch, target, base });
}

/** Checks out a pull request's branch, fetched first. One from a fork gets a remote for that. */
export function checkoutPull(path: string, pull: PullRequest): Promise<CheckedOutPull> {
  return invoke("checkout_pull", { path, pull });
}

/** Whose account github.com or gitlab.com is asked with. */
export function forgeAccount(kind: ForgeKind): Promise<Account> {
  return invoke("forge_account", { kind });
}

let nextSignInId = 1;

/**
 * Signs in to github.com or gitlab.com, calling `onPrompt` with where the user can approve it. `done` resolves
 * once they have, or it ended some other way, and `cancel` calls it off.
 */
export function signIn(
  kind: ForgeKind,
  onPrompt: (prompt: SignInPrompt) => void,
): {
  done: Promise<SignInResult>;
  cancel: () => void;
} {
  const id = nextSignInId++;
  const channel = new Channel<SignInPrompt>();
  channel.onmessage = onPrompt;
  const done = invoke<SignInResult>("sign_in", { id, kind, onPrompt: channel });
  const cancel = () => void invoke("cancel_sign_in", { id }).catch((e) => logError(`Couldn't stop a sign-in: ${e}`));
  return { done, cancel };
}

/** Signs out of the account signed in to from NachoGit. */
export function signOut(kind: ForgeKind): Promise<void> {
  return invoke("sign_out", { kind });
}

/** The self-hosted GitLabs there's a token for. */
export function gitlabHosts(): Promise<GitLabHost[]> {
  return invoke("gitlab_hosts");
}

/** Keeps `token` for the GitLab at `address`, if it works there. */
export function addGitLabHost(address: string, token: string): Promise<void> {
  return invoke("add_gitlab_host", { address, token });
}

export function removeGitLabHost(host: string): Promise<void> {
  return invoke("remove_gitlab_host", { host });
}

/** Opens the folder with NachoGit's log files, for attaching one to a bug report. */
export function openLogFolder(): Promise<void> {
  return invoke("open_log_folder");
}

/** Writes an error to NachoGit's log file (and the console). Never throws. */
export function logError(message: string): void {
  console.error(message);
  writeLogError(message).catch(() => {
    // Logging is best effort; the console has it.
  });
}

/** The start of the message a command returns when it hit a bug in NachoGit itself. */
export const INTERNAL_ERROR = "NachoGit hit an internal error";
