mod forge;
mod git;
mod terminal;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use forge::{
    Account, CiJobs, CiStates, Forge, GitLabHost, Issues, Kind as ForgeKind, MergePull, MergedPull,
    NewPull, NewReview, Prompt, PullDetails, PullDraft, PullRequest, PullRequests, SignIn,
};
use git::branch::CheckoutTarget;
use git::conflict::{ConflictFile, Side as ConflictSide};
use git::diff::{DiffSource, FileDiff, HunkPick};
use git::history::{Blame, FileHistory, TrackedFiles};
use git::merge::{OperationKind, Step as OperationStep};
use git::pull_request::CheckedOut;
use git::rebase::{RebasePlan, TodoItem};
use git::remote::PullMode;
use git::repo::{CommitDetails, RefList, RepoSnapshot};
use git::status::WorkingStatus;
use git::undo::{Integration, ResetMode, Step};
use git::update::Updated;
use git::watch::{Change, Watch};
use terminal::{Patience, Terminals};

/// Runs blocking git work off the async runtime and turns errors into
/// messages the frontend can show. A panic in the work becomes an error too,
/// so a bug in one command can't take the app down.
async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> anyhow::Result<T> + Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(work).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(e)) => {
            let message = format!("{e:#}");
            log::warn!("{message}");
            Err(message)
        }
        // The panic hook has already logged where it happened. Keep the start of
        // this message in step with INTERNAL_ERROR in src/api.ts.
        Err(_) => Err(
            "NachoGit hit an internal error and stopped this operation. \
             Please report it and attach NachoGit's log file."
                .to_owned(),
        ),
    }
}

#[tauri::command]
async fn open_repo(path: PathBuf) -> Result<RepoSnapshot, String> {
    blocking(move || git::repo::load(&path)).await
}

#[tauri::command]
async fn repo_root(path: PathBuf) -> Result<String, String> {
    blocking(move || git::repo::root(&path).map(|p| p.to_string_lossy().into_owned())).await
}

/// The refs, stashes and remotes alone, to see whether anything moved.
#[tauri::command]
async fn list_refs(path: PathBuf) -> Result<RefList, String> {
    blocking(move || git::repo::list_refs(&path)).await
}

#[tauri::command]
async fn commit_details(path: PathBuf, id: String) -> Result<CommitDetails, String> {
    blocking(move || git::repo::commit_details(&path, &id)).await
}

#[tauri::command]
async fn working_status(path: PathBuf) -> Result<WorkingStatus, String> {
    blocking(move || git::status::read(&path)).await
}

#[tauri::command]
async fn working_file_diff(
    path: PathBuf,
    file: String,
    old_file: Option<String>,
    source: DiffSource,
    ignore_space: bool,
) -> Result<FileDiff, String> {
    blocking(move || {
        git::diff::working_file_with(&path, &file, old_file.as_deref(), source, ignore_space)
    })
    .await
}

/// What `head` has that `base` doesn't: commits, and changed files.
#[tauri::command]
async fn compare(
    path: PathBuf,
    base: String,
    head: String,
    direct: bool,
) -> Result<git::compare::Comparison, String> {
    blocking(move || git::compare::compare(&path, &base, &head, direct)).await
}

/// Diff of one file between two commits.
#[tauri::command]
async fn range_file_diff(
    path: PathBuf,
    from: String,
    to: String,
    file: String,
    old_file: Option<String>,
    ignore_space: bool,
) -> Result<FileDiff, String> {
    blocking(move || {
        git::diff::range_file(&path, &from, &to, &file, old_file.as_deref(), ignore_space)
    })
    .await
}

#[tauri::command]
async fn commit_file_diff(
    path: PathBuf,
    id: String,
    file: String,
    old_file: Option<String>,
    ignore_space: bool,
) -> Result<FileDiff, String> {
    blocking(move || git::diff::commit_file(&path, &id, &file, old_file.as_deref(), ignore_space))
        .await
}

#[tauri::command]
async fn stage_files(path: PathBuf, files: Vec<String>) -> Result<(), String> {
    blocking(move || git::index::stage_paths(&path, &files)).await
}

#[tauri::command]
async fn unstage_files(path: PathBuf, files: Vec<String>) -> Result<(), String> {
    blocking(move || git::index::unstage_paths(&path, &files)).await
}

#[tauri::command]
async fn stage_all(path: PathBuf) -> Result<(), String> {
    blocking(move || git::index::stage_all(&path)).await
}

#[tauri::command]
async fn unstage_all(path: PathBuf) -> Result<(), String> {
    blocking(move || git::index::unstage_all(&path)).await
}

/// The versions of an image that a diff of it compares, or that are in conflict.
#[tauri::command]
async fn diff_images(
    path: PathBuf,
    file: String,
    old_file: Option<String>,
    source: git::images::Source,
) -> Result<git::images::Versions, String> {
    blocking(move || git::images::versions(&path, &file, old_file.as_deref(), &source)).await
}

/// Stages hunks or lines from the unstaged diff, or unstages them from the
/// staged diff, depending on `from`.
#[tauri::command]
async fn apply_hunks(
    path: PathBuf,
    file: String,
    from: DiffSource,
    picks: Vec<HunkPick>,
) -> Result<(), String> {
    blocking(move || git::diff::apply_picks(&path, &file, from, &picks)).await
}

/// Throws away unstaged changes to whole files; untracked files are deleted.
#[tauri::command]
async fn discard_files(path: PathBuf, files: Vec<String>) -> Result<(), String> {
    blocking(move || git::index::discard_paths(&path, &files)).await
}

/// Throws away picked hunks or lines of a file's unstaged changes.
#[tauri::command]
async fn discard_hunks(path: PathBuf, file: String, picks: Vec<HunkPick>) -> Result<(), String> {
    blocking(move || git::diff::discard_picks(&path, &file, &picks)).await
}

#[tauri::command]
async fn stash_push(path: PathBuf, message: String, include_untracked: bool) -> Result<(), String> {
    blocking(move || git::stash::push(&path, &message, include_untracked)).await
}

/// Stashes the changes to some files alone.
#[tauri::command]
async fn stash_files(path: PathBuf, files: Vec<String>, message: String) -> Result<(), String> {
    blocking(move || git::stash::push_files(&path, &files, &message)).await
}

/// Commits nothing points to any more, from the reflogs, or with `deep` from
/// every object there is.
#[tauri::command]
async fn lost_commits(
    searches: tauri::State<'_, Searches>,
    id: u64,
    path: PathBuf,
    deep: bool,
) -> Result<git::recover::Lost, String> {
    let stop = searches.0.flag(id);
    let result =
        blocking(move || git::recover::lost(&path, deep, &mut || !stop.load(Ordering::Relaxed)))
            .await;
    let mut running = searches.0.0.lock().unwrap_or_else(|e| e.into_inner());
    running.remove(&id);
    result
}

/// Puts a dropped stash back in the list.
#[tauri::command]
async fn restore_stash(path: PathBuf, id: String) -> Result<(), String> {
    blocking(move || git::recover::restore_stash(&path, &id)).await
}

/// The editors installed on this computer.
#[tauri::command]
async fn list_editors() -> Result<Vec<git::files::Editor>, String> {
    blocking(|| Ok(git::files::editors())).await
}

/// Opens a working file in an editor from `list_editors`, or the system's
/// text editor.
#[tauri::command]
async fn open_in_editor(path: PathBuf, file: String, editor: Option<String>) -> Result<(), String> {
    blocking(move || git::files::open_in_editor(&path, &file, editor.as_deref())).await
}

/// Shows a working file in Finder, Explorer or the file manager.
#[tauri::command]
async fn reveal_file(path: PathBuf, file: String) -> Result<(), String> {
    blocking(move || {
        let full = git::files::working_file(&path, &file)?;
        // What a link leads to would be shown instead, or nothing if it's gone.
        if let (true, Some(folder)) = (full.is_symlink(), full.parent()) {
            return Ok(tauri_plugin_opener::open_path(folder, None::<&str>)?);
        }
        Ok(tauri_plugin_opener::reveal_item_in_dir(full)?)
    })
    .await
}

/// Adds an untracked file, or others like it, to `.gitignore`.
#[tauri::command]
async fn ignore_file(path: PathBuf, file: String, what: git::files::Ignore) -> Result<(), String> {
    blocking(move || git::files::ignore(&path, &file, what)).await
}

/// Applies a stash, dropping it too with `pop`. `id` is the commit the stash
/// was shown with, so a renumbered list can't apply the wrong one.
#[tauri::command]
async fn stash_apply(path: PathBuf, name: String, id: String, pop: bool) -> Result<(), String> {
    blocking(move || git::stash::apply(&path, &name, &id, pop)).await
}

#[tauri::command]
async fn stash_drop(path: PathBuf, name: String, id: String) -> Result<(), String> {
    blocking(move || git::stash::drop(&path, &name, &id)).await
}

#[tauri::command]
async fn commit(
    path: PathBuf,
    message: String,
    amend: bool,
    expected_head: Option<String>,
) -> Result<Option<Step>, String> {
    blocking(move || git::undo::commit(&path, &message, amend, expected_head.as_deref())).await
}

/// Melds what's staged into an earlier commit on `branch`, the one checked out.
#[tauri::command]
async fn fixup_commit(path: PathBuf, id: String, branch: String) -> Result<Option<Step>, String> {
    blocking(move || git::undo::fixup(&path, &id, &branch)).await
}

/// Who commits in this repository are made as.
#[tauri::command]
async fn identity(path: PathBuf) -> Result<git::identity::Identity, String> {
    blocking(move || git::identity::read(&path)).await
}

/// The commit message template `commit.template` names, if any.
#[tauri::command]
async fn commit_template(path: PathBuf) -> Result<Option<git::message::Template>, String> {
    blocking(move || git::message::template(&path)).await
}

/// Sets who commits in this repository alone are made as.
#[tauri::command]
async fn set_identity(path: PathBuf, name: String, email: String) -> Result<(), String> {
    blocking(move || git::identity::set(&path, &name, &email)).await
}

/// Checks a signed commit's signature.
#[tauri::command]
async fn commit_signature(path: PathBuf, id: String) -> Result<git::identity::Signature, String> {
    blocking(move || git::identity::signature(&path, &id)).await
}

/// Starts looking for the commit that broke something between two others.
#[tauri::command]
async fn start_bisect(path: PathBuf, good: String, bad: String) -> Result<(), String> {
    blocking(move || git::bisect::start(&path, &good, &bad)).await
}

/// Says whether a commit works, the one checked out unless `id` is given.
#[tauri::command]
async fn mark_bisect(
    path: PathBuf,
    verdict: git::bisect::Verdict,
    id: Option<String>,
) -> Result<(), String> {
    blocking(move || git::bisect::mark(&path, verdict, id.as_deref())).await
}

/// Ends the search, and checks out what was checked out before it.
#[tauri::command]
async fn stop_bisect(path: PathBuf) -> Result<(), String> {
    blocking(move || git::bisect::stop(&path)).await
}

#[tauri::command]
async fn create_branch(
    path: PathBuf,
    name: String,
    start: Option<String>,
    checkout: bool,
) -> Result<Option<Step>, String> {
    blocking(move || git::undo::create_branch(&path, &name, start.as_deref(), checkout)).await
}

#[tauri::command]
async fn rename_branch(path: PathBuf, old: String, new: String) -> Result<Option<Step>, String> {
    blocking(move || git::undo::rename_branch(&path, &old, &new)).await
}

#[tauri::command]
async fn delete_branch(path: PathBuf, name: String, force: bool) -> Result<Option<Step>, String> {
    blocking(move || git::undo::delete_branch(&path, &name, force)).await
}

#[tauri::command]
async fn checkout(path: PathBuf, target: CheckoutTarget) -> Result<Option<Step>, String> {
    blocking(move || git::undo::checkout(&path, &target)).await
}

/// Checks out the local branch for a remote branch (`origin/dev`) and brings
/// it up to date with the remote.
#[tauri::command]
async fn checkout_remote(path: PathBuf, name: String) -> Result<Updated, String> {
    blocking(move || git::update::checkout_remote(&path, &name)).await
}

/// Brings a local branch that isn't checked out up to date with its upstream.
#[tauri::command]
async fn pull_branch(path: PathBuf, name: String) -> Result<Updated, String> {
    blocking(move || git::update::pull_branch(&path, &name)).await
}

/// Tags the commit `id`.
#[tauri::command]
async fn create_tag(path: PathBuf, name: String, id: String) -> Result<Option<Step>, String> {
    blocking(move || git::undo::create_tag(&path, &name, &id)).await
}

/// Deletes a tag here, leaving any copy on a remote.
#[tauri::command]
async fn delete_tag(path: PathBuf, name: String) -> Result<Option<Step>, String> {
    blocking(move || git::undo::delete_tag(&path, &name)).await
}

#[tauri::command]
async fn push_tag(path: PathBuf, remote: String, name: String) -> Result<(), String> {
    blocking(move || git::remote::push_tag(&path, &remote, &name)).await
}

#[tauri::command]
async fn delete_remote_tag(path: PathBuf, remote: String, name: String) -> Result<(), String> {
    blocking(move || git::remote::delete_remote_tag(&path, &remote, &name)).await
}

#[tauri::command]
async fn add_remote(path: PathBuf, name: String, url: String) -> Result<(), String> {
    blocking(move || git::remotes::add(&path, &name, &url)).await
}

#[tauri::command]
async fn rename_remote(path: PathBuf, old: String, new: String) -> Result<(), String> {
    blocking(move || git::remotes::rename(&path, &old, &new)).await
}

#[tauri::command]
async fn set_remote_url(path: PathBuf, name: String, url: String) -> Result<(), String> {
    blocking(move || git::remotes::set_url(&path, &name, &url)).await
}

/// Removes a remote along with its remote-tracking branches.
#[tauri::command]
async fn remove_remote(path: PathBuf, name: String) -> Result<(), String> {
    blocking(move || git::remotes::remove(&path, &name)).await
}

/// Checks out only `folders` (and the files at the top of the repository).
#[tauri::command]
async fn set_sparse(path: PathBuf, folders: Vec<String>) -> Result<(), String> {
    blocking(move || git::sparse::set(&path, &folders)).await
}

/// Checks every file out again.
#[tauri::command]
async fn disable_sparse(path: PathBuf) -> Result<(), String> {
    blocking(move || git::sparse::disable(&path)).await
}

/// The folders right inside `parent` in the commit checked out.
#[tauri::command]
async fn sparse_folders(path: PathBuf, parent: String) -> Result<Vec<String>, String> {
    blocking(move || git::sparse::folders(&path, &parent)).await
}

/// Saves commit `id` as a patch file at `dest`.
#[tauri::command]
async fn export_patch(path: PathBuf, id: String, dest: PathBuf) -> Result<(), String> {
    blocking(move || git::patch::export(&path, &id, &dest)).await
}

/// Applies the patch file at `file`: its commits, or its changes.
#[tauri::command]
async fn apply_patch(path: PathBuf, file: PathBuf) -> Result<git::undo::PatchResult, String> {
    blocking(move || git::undo::apply_patch(&path, &file)).await
}

/// Copies the commit `id` onto `branch`, the one checked out (None: detached).
#[tauri::command]
async fn cherry_pick(
    path: PathBuf,
    id: String,
    branch: Option<String>,
) -> Result<Integration, String> {
    blocking(move || git::undo::cherry_pick(&path, &id, branch.as_deref())).await
}

/// Commits the opposite of the commit `id` to `branch`, the one checked out.
#[tauri::command]
async fn revert_commit(
    path: PathBuf,
    id: String,
    branch: Option<String>,
) -> Result<Integration, String> {
    blocking(move || git::undo::revert(&path, &id, branch.as_deref())).await
}

/// Moves `branch`, the one checked out, to the commit `id`.
#[tauri::command]
async fn reset_branch(
    path: PathBuf,
    id: String,
    mode: ResetMode,
    branch: Option<String>,
) -> Result<Option<Step>, String> {
    blocking(move || git::undo::reset(&path, &id, mode, branch.as_deref())).await
}

/// Reverses a step an earlier command returned, if the repository is still as
/// that left it. `force` lets a pull be undone over uncommitted changes.
#[tauri::command]
async fn undo(path: PathBuf, step: Step, force: bool) -> Result<(), String> {
    blocking(move || git::undo::undo(&path, &step, force)).await
}

/// Makes an undone step again, if the repository is still as the undo left it.
#[tauri::command]
async fn redo(path: PathBuf, step: Step, force: bool) -> Result<(), String> {
    blocking(move || git::undo::redo(&path, &step, force)).await
}

/// Merges `source` (a full ref name or commit) into the local branch
/// `into`, checking `into` out first.
#[tauri::command]
async fn merge_branch(
    path: PathBuf,
    source: String,
    into: String,
    no_ff: bool,
) -> Result<Integration, String> {
    blocking(move || git::undo::merge(&path, &source, &into, no_ff)).await
}

/// Rebases the local branch `branch` onto `onto` (a full ref name or commit).
#[tauri::command]
async fn rebase_branch(path: PathBuf, branch: String, onto: String) -> Result<Integration, String> {
    blocking(move || git::undo::rebase(&path, &branch, &onto)).await
}

/// The commits an interactive rebase from `base` would let the user edit.
#[tauri::command]
async fn rebase_plan(path: PathBuf, base: String) -> Result<RebasePlan, String> {
    blocking(move || git::rebase::plan(&path, &base)).await
}

/// Edits the commits after `base` on `branch`, which must be checked out, as `todo` says.
#[tauri::command]
async fn rebase_interactive(
    path: PathBuf,
    branch: String,
    base: String,
    todo: Vec<TodoItem>,
) -> Result<Integration, String> {
    blocking(move || git::undo::interactive_rebase(&path, &branch, &base, &todo)).await
}

/// Continues, skips a commit of, or aborts a stopped merge, rebase,
/// cherry-pick or revert.
#[tauri::command]
async fn resolve_operation(
    path: PathBuf,
    kind: OperationKind,
    step: OperationStep,
) -> Result<Integration, String> {
    blocking(move || git::undo::resolve_operation(&path, kind, step)).await
}

/// The commits that changed a file, following renames.
#[tauri::command]
async fn file_history(path: PathBuf, file: String) -> Result<FileHistory, String> {
    blocking(move || git::history::file_history(&path, &file)).await
}

/// Which commit last changed each line of a file, in commit `rev` or in the
/// working folder.
#[tauri::command]
async fn blame(path: PathBuf, file: String, rev: Option<String>) -> Result<Blame, String> {
    blocking(move || git::history::blame(&path, &file, rev.as_deref())).await
}

/// The files git tracks, for the command palette to find one by name.
#[tauri::command]
async fn tracked_files(path: PathBuf) -> Result<TrackedFiles, String> {
    blocking(move || git::history::tracked_files(&path)).await
}

/// Reads a conflicted file for the conflict editor.
#[tauri::command]
async fn conflict_file(path: PathBuf, file: String) -> Result<ConflictFile, String> {
    blocking(move || git::conflict::read(&path, &file)).await
}

/// Saves a conflicted file's resolved text and stages it, if the file is
/// still as it was read (`fingerprint`). Returns its new fingerprint.
#[tauri::command]
async fn resolve_conflict(
    path: PathBuf,
    file: String,
    text: String,
    fingerprint: String,
) -> Result<String, String> {
    blocking(move || git::conflict::resolve(&path, &file, &text, &fingerprint)).await
}

/// Resolves a conflicted file by taking one side's whole version. Returns
/// its new fingerprint.
#[tauri::command]
async fn take_conflict_side(
    path: PathBuf,
    file: String,
    side: ConflictSide,
    fingerprint: String,
) -> Result<String, String> {
    blocking(move || git::conflict::take_side(&path, &file, side, &fingerprint)).await
}

/// Adds a worktree in folder `name` inside `parent`, checking out the local
/// branch `branch`, or with `create` a new one starting at `start`, and
/// returns its path.
#[tauri::command]
async fn add_worktree(
    path: PathBuf,
    parent: PathBuf,
    name: String,
    branch: String,
    create: bool,
    start: Option<String>,
) -> Result<String, String> {
    blocking(move || {
        git::worktree::add(&path, &parent, &name, &branch, create, start.as_deref())
            .map(|dest| dest.display().to_string())
    })
    .await
}

/// Removes the linked worktree at `worktree`; `force` also throws away its changes.
#[tauri::command]
async fn remove_worktree(path: PathBuf, worktree: String, force: bool) -> Result<(), String> {
    blocking(move || git::worktree::remove(&path, &worktree, force)).await
}

#[tauri::command]
async fn lock_worktree(path: PathBuf, worktree: String, reason: String) -> Result<(), String> {
    blocking(move || git::worktree::lock(&path, &worktree, &reason)).await
}

#[tauri::command]
async fn unlock_worktree(path: PathBuf, worktree: String) -> Result<(), String> {
    blocking(move || git::worktree::unlock(&path, &worktree)).await
}

/// Every worktree of the repository at `path`, re-read on its own so a tab
/// can catch up with what another tab changed.
#[tauri::command]
async fn list_worktrees(path: PathBuf) -> Result<Vec<git::worktree::WorktreeInfo>, String> {
    blocking(move || git::worktree::list(&path)).await
}

/// What each folder in `parent` with a name like `filter` is and has going on.
#[tauri::command]
async fn survey_folders(parent: PathBuf, filter: String) -> Result<git::folders::Survey, String> {
    blocking(move || git::folders::survey(&parent, &filter)).await
}

/// Forgets worktrees whose folders are gone.
#[tauri::command]
async fn prune_worktrees(path: PathBuf) -> Result<(), String> {
    blocking(move || git::worktree::prune(&path)).await
}

/// Sets up the submodules at `paths` if needed and checks out the commit
/// the repository records in each.
#[tauri::command]
async fn update_submodules(path: PathBuf, paths: Vec<String>) -> Result<(), String> {
    blocking(move || git::submodule::update(&path, &paths)).await
}

/// The repository's submodules, re-read on their own so a tab can catch up
/// with what another tab changed inside one.
#[tauri::command]
async fn list_submodules(path: PathBuf) -> Result<Vec<git::submodule::SubmoduleInfo>, String> {
    blocking(move || git::submodule::list(&path)).await
}

/// Copies submodule URLs from `.gitmodules` into the repository's config.
#[tauri::command]
async fn sync_submodules(path: PathBuf) -> Result<(), String> {
    blocking(move || git::submodule::sync(&path)).await
}

/// Clones `url` into `folder` and stages it as a submodule.
#[tauri::command]
async fn add_submodule(path: PathBuf, url: String, folder: String) -> Result<(), String> {
    blocking(move || git::submodule::add(&path, &url, &folder)).await
}

/// Stores files matching `pattern` with Git LFS from their next commit.
#[tauri::command]
async fn lfs_track(path: PathBuf, pattern: String, lockable: bool) -> Result<(), String> {
    blocking(move || git::lfs::track(&path, &pattern, lockable)).await
}

/// What there is of Unity in the repository.
#[tauri::command]
async fn unity_info(path: PathBuf) -> Result<Option<git::unity::UnityInfo>, String> {
    blocking(move || git::unity::info(&path)).await
}

/// The Godot and Unreal projects in the repository, and what of setting them up is left.
#[tauri::command]
async fn engine_projects(path: PathBuf) -> Result<Vec<git::engines::EngineProject>, String> {
    blocking(move || git::engines::projects(&path)).await
}

/// Ignores what a Godot or Unreal editor makes, and stores Unreal's assets with LFS.
#[tauri::command]
async fn set_up_engine(
    path: PathBuf,
    engine: git::engines::Engine,
    project: String,
) -> Result<(), String> {
    blocking(move || git::engines::set_up(&path, engine, &project)).await
}

/// What's staged in the Godot `projects` without its `.uid` or `.import`.
#[tauri::command]
async fn missing_companions(
    path: PathBuf,
    projects: Vec<String>,
) -> Result<Vec<git::unity::MissingMeta>, String> {
    blocking(move || git::engines::missing_companions(&path, &projects)).await
}

/// Merges scenes and prefabs with Unity's own tool, or stops doing so.
#[tauri::command]
async fn set_unity_merge(path: PathBuf, on: bool) -> Result<(), String> {
    blocking(move || match on {
        true => git::unity::turn_on(&path),
        false => git::unity::turn_off(&path),
    })
    .await
}

/// What's staged in a Unity project without its `.meta`.
#[tauri::command]
async fn missing_metas(
    path: PathBuf,
    projects: Vec<String>,
) -> Result<Vec<git::unity::MissingMeta>, String> {
    blocking(move || git::unity::missing_metas(&path, &projects)).await
}

/// The files locked on the remote, and by whom.
#[tauri::command]
async fn list_locks(path: PathBuf) -> Result<Vec<git::locks::Lock>, String> {
    blocking(move || git::locks::list(&path)).await
}

#[tauri::command]
async fn lock_file(path: PathBuf, file: String) -> Result<(), String> {
    blocking(move || git::locks::lock(&path, &file)).await
}

/// Gives back a lock; `force` also takes someone else's away.
#[tauri::command]
async fn unlock_file(path: PathBuf, id: String, force: bool) -> Result<(), String> {
    blocking(move || git::locks::unlock(&path, &id, force)).await
}

/// The files stored with Git LFS.
#[tauri::command]
async fn lockable_files(path: PathBuf) -> Result<Vec<String>, String> {
    blocking(move || git::locks::lockable(&path)).await
}

/// Downloads the large files of the commit checked out.
#[tauri::command]
async fn lfs_pull(path: PathBuf) -> Result<(), String> {
    blocking(move || git::lfs::pull(&path)).await
}

/// Whether the repository uses Git LFS and git-lfs is ready, re-read on its
/// own so a tab can catch up with an install made outside the app.
#[tauri::command]
async fn lfs_info(path: PathBuf) -> Result<git::lfs::LfsInfo, String> {
    blocking(move || git::lfs::info(&path)).await
}

/// Runs `git lfs install`, then downloads the repository's large files.
#[tauri::command]
async fn lfs_set_up(path: PathBuf) -> Result<(), String> {
    blocking(move || git::lfs::set_up(&path)).await
}

#[tauri::command]
async fn fetch(path: PathBuf) -> Result<(), String> {
    blocking(move || git::remote::fetch(&path)).await
}

/// Background fetches in progress, by the id the frontend gave each, with the
/// flag that stops it.
#[derive(Default)]
struct Fetches(Mutex<HashMap<u64, Arc<AtomicBool>>>);

impl Fetches {
    /// The flag for `id`, made by whichever of the fetch and its cancel gets
    /// here first.
    fn flag(&self, id: u64) -> Arc<AtomicBool> {
        let mut flags = self.0.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(flags.entry(id).or_default())
    }
}

/// Fetches like `fetch`, but for a timer: it never asks for credentials, and
/// `cancel_fetch` stops it.
#[tauri::command]
async fn fetch_in_background(
    fetches: tauri::State<'_, Fetches>,
    id: u64,
    path: PathBuf,
) -> Result<(), String> {
    let stop = fetches.flag(id);
    let result =
        blocking(move || git::remote::fetch_unattended(&path, || !stop.load(Ordering::Relaxed)))
            .await;
    fetches
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    result
}

#[tauri::command]
fn cancel_fetch(fetches: tauri::State<'_, Fetches>, id: u64) {
    fetches.flag(id).store(true, Ordering::Relaxed);
}

/// Commit searches in progress, kept like [`Fetches`].
#[derive(Default)]
struct Searches(Fetches);

/// Searches every commit for `query`, sending the ids of those that match to
/// `on_found` as git finds them, until it's done or `cancel_search` stops it.
#[tauri::command]
async fn search_commits(
    searches: tauri::State<'_, Searches>,
    id: u64,
    path: PathBuf,
    query: String,
    kind: git::search::Kind,
    on_found: tauri::ipc::Channel<Vec<String>>,
) -> Result<(), String> {
    let stop = searches.0.flag(id);
    let result = blocking(move || {
        git::search::commits(&path, &query, kind, |ids| {
            if !ids.is_empty() {
                let _ = on_found.send(ids);
            }
            !stop.load(Ordering::Relaxed)
        })
    })
    .await;
    let mut running = searches.0.0.lock().unwrap_or_else(|e| e.into_inner());
    running.remove(&id);
    result
}

#[tauri::command]
fn cancel_search(searches: tauri::State<'_, Searches>, id: u64) {
    searches.0.flag(id).store(true, Ordering::Relaxed);
}

/// Repositories being watched for changes, by the id the frontend gave each.
#[derive(Default)]
struct Watches(Mutex<HashMap<u64, Watch>>);

/// Reports changes made to the repository at `path` by anything, NachoGit
/// included, until `unwatch_repo`.
#[tauri::command]
async fn watch_repo(
    watches: tauri::State<'_, Watches>,
    id: u64,
    path: PathBuf,
    on_change: tauri::ipc::Channel<Change>,
) -> Result<(), String> {
    let watch =
        blocking(move || git::watch::start(&path, move |c| on_change.send(c).is_ok())).await?;
    watches
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id, watch);
    Ok(())
}

#[tauri::command]
fn unwatch_repo(watches: tauri::State<'_, Watches>, id: u64) {
    watches
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
}

#[tauri::command]
async fn pull(
    path: PathBuf,
    mode: PullMode,
    branch: Option<String>,
) -> Result<Option<Step>, String> {
    blocking(move || git::undo::pull(&path, mode, branch.as_deref())).await
}

#[tauri::command]
async fn push(path: PathBuf, force: bool, branch: Option<String>) -> Result<(), String> {
    blocking(move || git::remote::push(&path, force, branch.as_deref())).await
}

/// What making the folder at `path` a repository would come to. Fails with the
/// reason if it can't be one.
#[tauri::command]
async fn check_new_repo(path: PathBuf) -> Result<git::create::NewRepo, String> {
    blocking(move || git::create::check(&path)).await
}

/// Makes the folder at `path` a repository.
#[tauri::command]
async fn create_repo(path: PathBuf) -> Result<(), String> {
    blocking(move || git::create::create(&path)).await
}

/// Clones in progress, by the id the frontend gave each, with the flag that
/// cancels it.
#[derive(Default)]
struct Clones(Mutex<HashMap<u64, Arc<AtomicBool>>>);

impl Clones {
    fn flags(&self) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<AtomicBool>>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Clones `url` into `parent`/`name`, sending git's progress to
/// `on_progress`, and returns the new repository's path.
#[tauri::command]
async fn clone_repo(
    clones: tauri::State<'_, Clones>,
    id: u64,
    url: String,
    parent: PathBuf,
    name: String,
    amount: Option<git::clone::Amount>,
    on_progress: tauri::ipc::Channel<git::clone::Progress>,
) -> Result<String, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    clones.flags().insert(id, Arc::clone(&cancel));
    // Tells the frontend a cancel for `id` will now be heard.
    let _ = on_progress.send(git::clone::Progress {
        text: "Starting…".into(),
        percent: None,
    });
    let result = blocking(move || {
        git::clone::clone(
            &url,
            &parent,
            &name,
            amount.unwrap_or_default(),
            |p| {
                let _ = on_progress.send(p);
            },
            &cancel,
        )
    })
    .await;
    clones.flags().remove(&id);
    result.map(|dest| dest.display().to_string())
}

/// Gets the commits a clone of only the latest ones left out.
#[tauri::command]
async fn deepen(path: PathBuf) -> Result<(), String> {
    blocking(move || git::clone::deepen(&path)).await
}

/// Fails with the reason if `parent`/`name` can't be cloned into.
#[tauri::command]
async fn check_clone_target(parent: PathBuf, name: String) -> Result<(), String> {
    blocking(move || git::clone::check_target(&parent, &name).map(|_| ())).await
}

/// Stops the clone started with `id`, if it's still running.
#[tauri::command]
fn cancel_clone(clones: tauri::State<'_, Clones>, id: u64) {
    if let Some(flag) = clones.flags().get(&id) {
        flag.store(true, Ordering::Relaxed);
    }
}

/// How CI went on the commits `ids`, for those that are on GitHub or GitLab.
#[tauri::command]
async fn ci_states(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    ids: Vec<String>,
) -> Result<CiStates, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.ci_states(&path, &ids)).await
}

/// The CI jobs that ran on the commit `id`.
#[tauri::command]
async fn ci_jobs(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    id: String,
    pull: Option<PullRequest>,
) -> Result<Option<CiJobs>, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.ci_jobs(&path, &id, pull.as_ref())).await
}

/// The open issues of the repository's project on GitHub or GitLab.
#[tauri::command]
async fn issues(forge: tauri::State<'_, Arc<Forge>>, path: PathBuf) -> Result<Issues, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.issues(&path)).await
}

/// The open pull requests of the repository's projects on GitHub and GitLab.
#[tauri::command]
async fn pull_requests(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
) -> Result<PullRequests, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.pull_requests(&path)).await
}

/// Checks out a pull request's branch and brings it up to date.
#[tauri::command]
async fn checkout_pull(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    pull: PullRequest,
) -> Result<CheckedOut, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.checkout_pull(&path, &pull)).await
}

/// One pull request, as it is now.
#[tauri::command]
async fn pull_details(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    pull: PullRequest,
) -> Result<PullDetails, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.pull_details(&path, &pull)).await
}

/// Gets a pull request's commits without making a branch for them.
#[tauri::command]
async fn fetch_pull(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    pull: PullRequest,
    base: String,
    head: String,
) -> Result<(), String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.fetch_pull(&path, &pull, &base, &head)).await
}

/// Approves a pull request, asks for changes, or comments on it.
#[tauri::command]
async fn review_pull(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    pull: PullRequest,
    review: NewReview,
) -> Result<(), String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.review_pull(&path, &pull, &review)).await
}

#[tauri::command]
async fn merge_pull(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    pull: PullRequest,
    merge: MergePull,
) -> Result<MergedPull, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.merge_pull(&path, &pull, &merge)).await
}

/// What to start a pull request from a local branch with.
#[tauri::command]
async fn pull_draft(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    branch: String,
) -> Result<PullDraft, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.pull_draft(&path, &branch)).await
}

/// Pushes a local branch if it has to be, then makes a pull request from it.
#[tauri::command]
async fn create_pull(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    branch: String,
    pull: NewPull,
) -> Result<PullRequest, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.create_pull(&path, &branch, &pull)).await
}

/// Pushes a local branch if it has to be, and gives the page to make a pull
/// request from it on.
#[tauri::command]
async fn pull_page(
    forge: tauri::State<'_, Arc<Forge>>,
    path: PathBuf,
    branch: String,
    target: String,
    base: String,
) -> Result<String, String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.pull_page(&path, &branch, &target, &base)).await
}

/// Sign-ins in progress, kept like [`Fetches`].
#[derive(Default)]
struct SignIns(Fetches);

/// Whose account github.com or gitlab.com is asked with.
#[tauri::command]
async fn forge_account(
    forge: tauri::State<'_, Arc<Forge>>,
    kind: ForgeKind,
) -> Result<Account, String> {
    let forge = Arc::clone(&forge);
    blocking(move || Ok(forge.account(kind))).await
}

/// Signs in to github.com or gitlab.com: sends what the user needs to approve
/// it to `on_prompt`, then waits until they have, or `cancel_sign_in` stops it.
#[tauri::command]
async fn sign_in(
    forge: tauri::State<'_, Arc<Forge>>,
    sign_ins: tauri::State<'_, SignIns>,
    id: u64,
    kind: ForgeKind,
    on_prompt: tauri::ipc::Channel<Prompt>,
) -> Result<SignIn, String> {
    let forge = Arc::clone(&forge);
    let stop = sign_ins.0.flag(id);
    let pause = move |time: std::time::Duration| {
        let until = std::time::Instant::now() + time;
        while !stop.load(Ordering::Relaxed) {
            let left = until.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return true;
            }
            std::thread::sleep(left.min(std::time::Duration::from_millis(100)));
        }
        false
    };
    let show = move |prompt| {
        let _ = on_prompt.send(prompt);
    };
    let result = blocking(move || forge.sign_in(kind, show, pause)).await;
    let mut running = sign_ins.0.0.lock().unwrap_or_else(|e| e.into_inner());
    running.remove(&id);
    result
}

#[tauri::command]
fn cancel_sign_in(sign_ins: tauri::State<'_, SignIns>, id: u64) {
    sign_ins.0.flag(id).store(true, Ordering::Relaxed);
}

/// Signs out of the account signed in to from NachoGit.
#[tauri::command]
async fn sign_out(forge: tauri::State<'_, Arc<Forge>>, kind: ForgeKind) -> Result<(), String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.sign_out(kind)).await
}

/// The self-hosted GitLabs the user has given a token for, without the tokens.
#[tauri::command]
async fn gitlab_hosts(forge: tauri::State<'_, Arc<Forge>>) -> Result<Vec<GitLabHost>, String> {
    let forge = Arc::clone(&forge);
    blocking(move || Ok(forge.gitlab_hosts())).await
}

/// Keeps `token` for the GitLab at `address`, if it works there.
#[tauri::command]
async fn add_gitlab_host(
    forge: tauri::State<'_, Arc<Forge>>,
    address: String,
    token: String,
) -> Result<(), String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.add_gitlab_host(&address, &token)).await
}

#[tauri::command]
async fn remove_gitlab_host(
    forge: tauri::State<'_, Arc<Forge>>,
    host: String,
) -> Result<(), String> {
    let forge = Arc::clone(&forge);
    blocking(move || forge.remove_gitlab_host(&host)).await
}

/// Opens the folder holding NachoGit's log files, to attach one to a bug report.
#[tauri::command]
fn open_log_folder(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    use tauri_plugin_opener::OpenerExt;
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(dir.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// Logs panics with their location before the default hook prints them.
fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        log::error!(
            "panic on thread {}: {info}\n{}",
            thread.name().unwrap_or("unnamed"),
            std::backtrace::Backtrace::force_capture()
        );
        default(info);
    }));
}

/// The repository path given on the command line (`nachogit ~/code/project`),
/// made absolute. Flags such as macOS's `-psn_…` are skipped.
#[tauri::command]
fn launch_path() -> Option<String> {
    let arg = std::env::args_os()
        .skip(1)
        .find(|a| !a.to_string_lossy().starts_with('-'))?;
    let path = std::path::absolute(PathBuf::from(arg)).ok()?;
    Some(path.display().to_string())
}

/// The macOS menu bar. Tauri's default binds ⌘W to Close Window, which
/// would close every tab; here ⌘W closes a tab and ⇧⌘W the window. Tab
/// and repository
/// commands go to the frontend as a "menu" event carrying the item's id.
#[cfg(target_os = "macos")]
fn mac_menu(app: &tauri::AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
    let name = app.package_info().name.clone();
    let item = |id: &str, text: &str, keys: &str| {
        MenuItemBuilder::with_id(id, text)
            .accelerator(keys)
            .build(app)
    };
    let app_menu = SubmenuBuilder::new(app, &name)
        .about(Some(AboutMetadata::default()))
        .separator()
        .item(&item("settings", "Settings…", "CmdOrCtrl+,")?)
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        // Not the built-in one, which quits before anything can be asked.
        .item(&item("quit", &format!("Quit {name}"), "CmdOrCtrl+Q")?)
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item("new-tab", "New Tab", "CmdOrCtrl+T")?)
        .separator()
        .item(&item(
            "new-repository",
            "New Repository…",
            "CmdOrCtrl+Shift+N",
        )?)
        .item(&item("open-repository", "Open Repository…", "CmdOrCtrl+O")?)
        .item(&item(
            "clone-repository",
            "Clone Repository…",
            "CmdOrCtrl+Shift+O",
        )?)
        .separator()
        .item(&item("close-tab", "Close Tab", "CmdOrCtrl+W")?)
        .build()?;
    // Text fields need these for their shortcuts to work.
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let view = SubmenuBuilder::new(app, "View").fullscreen().build()?;
    let window = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .item(&item("close-window", "Close Window", "CmdOrCtrl+Shift+W")?)
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &file, &edit, &view, &window])
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    log_panics();
    let context = tauri::generate_context!();
    let result = tauri::Builder::default()
        // First, so the other plugins' setup is logged too.
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(if cfg!(debug_assertions) {
                    log::LevelFilter::Debug
                } else {
                    log::LevelFilter::Info
                })
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some("nachogit".to_owned()),
                    }),
                ])
                // Up to three 2 MB files: today's and the two before it.
                .max_file_size(2_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(2))
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        .manage(Clones::default())
        .manage(Fetches::default())
        .manage(Searches::default())
        .manage(Watches::default())
        .manage(Arc::new(Forge::open(&context.config().identifier)))
        .manage(SignIns::default())
        .manage(Terminals::default())
        .on_menu_event(|app, event| {
            use tauri::{Emitter, Manager};
            match event.id().as_ref() {
                id @ ("settings" | "new-tab" | "close-tab" | "new-repository"
                | "open-repository" | "clone-repository") => {
                    let _ = app.emit("menu", id);
                }
                "quit" => terminal::quit::quit(app),
                "close-window" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.close();
                    }
                }
                _ => {}
            }
        })
        .on_window_event(|window, event| {
            use tauri::Manager;
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if terminal::quit::must_wait(app) {
                    api.prevent_close();
                    terminal::quit::quit(app);
                }
            }
        })
        .on_page_load(|webview, payload| {
            use tauri::Manager;
            // The page that could show them is gone.
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                let app = webview.app_handle().clone();
                std::thread::spawn(move || app.state::<Terminals>().stop_all(Patience::QUIT));
            }
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_menu(mac_menu(app.handle())?)?;
            log::info!(
                "NachoGit {} on {} {}",
                app.package_info().version,
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app.handle().plugin(tauri_plugin_process::init())?;
            }
            #[cfg(not(desktop))]
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_repo,
            repo_root,
            list_refs,
            commit_details,
            launch_path,
            open_log_folder,
            working_status,
            working_file_diff,
            commit_file_diff,
            compare,
            range_file_diff,
            diff_images,
            file_history,
            blame,
            tracked_files,
            stage_files,
            unstage_files,
            stage_all,
            unstage_all,
            apply_hunks,
            discard_files,
            discard_hunks,
            stash_push,
            stash_files,
            lost_commits,
            restore_stash,
            list_editors,
            open_in_editor,
            reveal_file,
            ignore_file,
            stash_apply,
            stash_drop,
            commit,
            fixup_commit,
            start_bisect,
            mark_bisect,
            stop_bisect,
            identity,
            set_identity,
            commit_template,
            export_patch,
            issues,
            engine_projects,
            set_up_engine,
            missing_companions,
            set_sparse,
            disable_sparse,
            sparse_folders,
            apply_patch,
            commit_signature,
            create_branch,
            rename_branch,
            delete_branch,
            checkout,
            checkout_remote,
            pull_branch,
            create_tag,
            delete_tag,
            push_tag,
            delete_remote_tag,
            add_remote,
            rename_remote,
            set_remote_url,
            remove_remote,
            cherry_pick,
            revert_commit,
            reset_branch,
            merge_branch,
            rebase_branch,
            rebase_plan,
            rebase_interactive,
            resolve_operation,
            conflict_file,
            resolve_conflict,
            take_conflict_side,
            add_worktree,
            remove_worktree,
            lock_worktree,
            unlock_worktree,
            prune_worktrees,
            list_worktrees,
            survey_folders,
            update_submodules,
            list_submodules,
            sync_submodules,
            add_submodule,
            lfs_track,
            list_locks,
            unity_info,
            set_unity_merge,
            missing_metas,
            lock_file,
            unlock_file,
            lockable_files,
            lfs_set_up,
            lfs_pull,
            lfs_info,
            undo,
            redo,
            fetch,
            fetch_in_background,
            cancel_fetch,
            search_commits,
            cancel_search,
            watch_repo,
            unwatch_repo,
            pull,
            push,
            check_new_repo,
            create_repo,
            clone_repo,
            deepen,
            check_clone_target,
            cancel_clone,
            terminal::commands::start_terminal,
            terminal::commands::write_terminal,
            terminal::commands::resize_terminal,
            terminal::commands::terminal_taken_in,
            terminal::commands::stop_terminal,
            terminal::commands::busy_terminals,
            terminal::commands::suggest_commands,
            ci_states,
            ci_jobs,
            pull_requests,
            checkout_pull,
            pull_details,
            fetch_pull,
            review_pull,
            merge_pull,
            pull_draft,
            create_pull,
            pull_page,
            forge_account,
            sign_in,
            cancel_sign_in,
            sign_out,
            gitlab_hosts,
            add_gitlab_host,
            remove_gitlab_host,
        ])
        .build(context);
    match result {
        Ok(app) => app.run(|app, event| {
            use tauri::Manager;
            // However it came to quit, nothing is left running.
            if let tauri::RunEvent::Exit = event {
                app.state::<Terminals>().stop_all(Patience::QUIT);
            }
        }),
        Err(e) => {
            log::error!("NachoGit couldn't start: {e}");
            eprintln!("NachoGit couldn't start: {e}");
            std::process::exit(1);
        }
    }
}
