//! Undo and redo for the changes NachoGit makes, backed by the reflog.
//!
//! Each undoable change runs through a recorder here that notes where HEAD
//! and the branches it touches were before and after, and returns that as a
//! [`Step`]. The frontend keeps a stack of steps per tab and hands one back to
//! [`undo`] or [`redo`], which first checks the repository is still in the
//! state the step left it in (or started from) and refuses with [`STALE`]
//! otherwise. Branch moves go through `git update-ref` with the expected old
//! value, so a change made meanwhile by another git can't be overwritten
//! either. Commits a step drops stay reachable through the reflog (HEAD's
//! reflog records every move made here), which is what redo returns to.
//!
//! How each change is reversed:
//!
//! | Change | Undo | Redo |
//! |---|---|---|
//! | Commit, amend | Moves the branch back, keeping the changes staged (like `reset --soft`) | Moves it forward again |
//! | Checkout | Switches back, carrying local changes as `git switch` does | Switches again |
//! | Create branch (and a checkout that made one) | Switches back if it was checked out, then deletes it | Recreates it at the same commit, with its config |
//! | Delete branch | Recreates it at its old tip, with its upstream and other config | Deletes it again |
//! | Rename branch | Renames it back | Renames it again |
//! | Create tag | Deletes it | Creates it again at the same commit |
//! | Delete tag | Makes it again as it was, message and signature included | Deletes it again |
//! | Pull into a branch that isn't checked out | Moves the branch back | Moves it forward again |
//! | Reset | `reset` back the same way (`--soft` or `--mixed`, which also stages again what it unstaged); after a hard one, as for a merge. Uncommitted changes a hard reset threw away stay gone | Resets again |
//! | Pull, merge, rebase, cherry-pick, revert | `reset --keep` to the old tip, then switches back if the merge or rebase switched branches; with `force`, `reset --hard` | Switches again if it did, then the same, to the new tip |

use std::fmt::Display;
use std::path::Path;

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};

use super::branch::{self, CheckoutTarget};
use super::cli::{self, Access};
use super::index;
use super::merge::{self, OperationKind, Outcome};
use super::patch;
use super::pick;
use super::rebase::{self, TodoItem};
use super::remote::{self, PullMode};

/// The start of the error when the repository has moved on since a step was
/// recorded, so it can't be undone or redone. Keep in step with STALE_UNDO in
/// src/api.ts.
pub const STALE: &str = "The repository has changed since";

/// The start of the error when undoing or redoing a pull, merge or rebase
/// would overwrite uncommitted changes. The frontend then offers to discard
/// them (`force`). Keep in step with UNDO_LOCAL_CHANGES in src/api.ts.
pub const LOCAL_CHANGES: &str = "Uncommitted changes are in the way";

/// Where HEAD points.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    /// The checked-out branch's short name; None when HEAD is detached.
    pub branch: Option<String>,
    /// The commit HEAD resolves to; None on a branch with no commits yet.
    pub id: Option<String>,
}

/// One `branch.<name>.<key>` setting, such as the upstream's remote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConfigEntry {
    /// The whole key, `branch.<name>.<key>`.
    pub key: String,
    pub value: String,
}

/// A change NachoGit made that can be undone, with what it needs to check
/// and reverse it. Commit ids are full hex ids.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Step {
    /// A commit, or an amend, that moved `branch` (HEAD when None: detached)
    /// from `before` (None: the branch had no commits) to `after`.
    Commit {
        branch: Option<String>,
        before: Option<String>,
        after: String,
        amend: bool,
        /// The commit's subject, to describe the step.
        summary: String,
    },
    /// HEAD moved from one branch or commit to another.
    Checkout { before: Head, after: Head },
    /// A local branch was made at `id`. `switched_from` is where HEAD was if
    /// the branch was checked out too. `config` is what git set up for it,
    /// such as tracking, to put back on redo.
    CreateBranch {
        name: String,
        id: String,
        config: Vec<ConfigEntry>,
        switched_from: Option<Head>,
    },
    /// A local branch at `id` was deleted, along with its `config`.
    DeleteBranch {
        name: String,
        id: String,
        config: Vec<ConfigEntry>,
    },
    /// A local branch at `id` was renamed from `old` to `new`.
    RenameBranch {
        old: String,
        new: String,
        id: String,
    },
    /// An operation such as a pull, merge or rebase moved `branch` (HEAD when
    /// None) from `before` to `after`, changing the working tree with it.
    MoveHead {
        /// What moved it, to describe the step: "pull", "merge", "rebase".
        operation: String,
        branch: Option<String>,
        before: String,
        after: String,
        /// Where HEAD was, if a merge or rebase checked `branch` out first.
        #[serde(default)]
        switched_from: Option<Head>,
    },
    /// Local branch `name`, not checked out, moved from `before` to `after`.
    MoveBranch {
        /// What moved it, to describe the step: "pull".
        operation: String,
        name: String,
        before: String,
        after: String,
    },
    /// `branch` (HEAD when None) was reset from `before` to `after`.
    Reset {
        mode: ResetMode,
        branch: Option<String>,
        before: String,
        after: String,
        /// The tree that was staged, if a mixed reset unstaged changes: some
        /// of it may be in no commit and no file.
        #[serde(default)]
        index: Option<String>,
    },
    /// A tag was made, pointing straight at commit `id`.
    CreateTag { name: String, id: String },
    /// A tag was deleted. `id` is the object it pointed straight at: a commit,
    /// or a tag object with a message of its own.
    DeleteTag { name: String, id: String },
}

/// What a reset does with the changes between the two commits.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResetMode {
    /// Keeps them, staged.
    Soft,
    /// Keeps them, unstaged.
    Mixed,
    /// Drops them, along with every uncommitted change to a tracked file.
    Hard,
}

impl ResetMode {
    fn flag(self) -> &'static str {
        match self {
            Self::Soft => "--soft",
            Self::Mixed => "--mixed",
            Self::Hard => "--hard",
        }
    }
}

// ---------- Reading state ----------

/// Where HEAD points now.
pub fn head(dir: &Path) -> Result<Head> {
    // The full ref, not --short: with a tag of the same name, --short gives
    // "heads/<name>".
    let out = cli::run(
        dir,
        Access::Read,
        &["symbolic-ref", "-q", "HEAD"],
        None,
        &[1],
    )?;
    let full = String::from_utf8_lossy(&out).trim().to_owned();
    let branch = full.strip_prefix("refs/heads/").map(str::to_owned);
    Ok(Head {
        branch,
        id: resolve(dir, "HEAD")?,
    })
}

/// The commit `rev` names, or None if it names none.
pub(super) fn resolve(dir: &Path, rev: &str) -> Result<Option<String>> {
    let spec = format!("{rev}^{{commit}}");
    let out = cli::run(
        dir,
        Access::Read,
        &["rev-parse", "-q", "--verify", &spec],
        None,
        &[1],
    )?;
    let id = String::from_utf8_lossy(&out).trim().to_owned();
    Ok((!id.is_empty()).then_some(id))
}

/// The commit local branch `name` points at, or None if there's no such branch.
pub(super) fn branch_id(dir: &Path, name: &str) -> Result<Option<String>> {
    resolve(dir, &format!("refs/heads/{name}"))
}

/// Local branch names, as full refs.
fn local_branches(dir: &Path) -> Result<Vec<String>> {
    let out = cli::read(dir, &["for-each-ref", "--format=%(refname)", "refs/heads"])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect())
}

/// The repository's own `branch.<name>.*` settings, in file order.
pub(super) fn branch_config(dir: &Path, name: &str) -> Result<Vec<ConfigEntry>> {
    let out = cli::read(dir, &["config", "--local", "--null", "--list"])?;
    let prefix = format!("branch.{name}.");
    Ok(out
        .split(|&b| b == 0)
        .filter_map(|item| {
            let item = String::from_utf8_lossy(item);
            let (key, value) = item.split_once('\n').unwrap_or((&item, ""));
            // Git lowercases the section and key but keeps the branch name's
            // case. The key itself has no dots; a longer name that starts
            // with this one ("x.y" for "x") leaves one in the rest.
            let rest = key.get(prefix.len()..)?;
            (key.get(..prefix.len())? == prefix && !rest.is_empty() && !rest.contains('.')).then(
                || ConfigEntry {
                    key: key.to_owned(),
                    value: value.to_owned(),
                },
            )
        })
        .collect())
}

/// Fails if a merge, rebase, cherry-pick or revert is stopped halfway: moving
/// HEAD under one would leave it in a muddle.
fn ensure_no_operation_in_progress(dir: &Path) -> Result<()> {
    const MARKERS: [(&str, &str); 5] = [
        ("MERGE_HEAD", "a merge"),
        ("rebase-merge", "a rebase"),
        ("rebase-apply", "a rebase"),
        ("CHERRY_PICK_HEAD", "a cherry-pick"),
        ("REVERT_HEAD", "a revert"),
    ];
    let mut args = vec!["rev-parse"];
    for (marker, _) in MARKERS {
        args.extend(["--git-path", marker]);
    }
    let out = cli::read(dir, &args)?;
    let text = String::from_utf8_lossy(&out);
    for (line, (_, what)) in text.lines().zip(MARKERS) {
        // Relative paths are relative to `dir`, where git ran.
        if dir.join(line).exists() {
            bail!("{what} is in progress; finish or abort it first");
        }
    }
    Ok(())
}

fn short(id: &str) -> &str {
    id.get(..7).unwrap_or(id)
}

fn describe_head(head: &Head) -> String {
    match (&head.branch, &head.id) {
        (Some(b), Some(id)) => format!("{b} at {}", short(id)),
        (Some(b), None) => format!("{b} with no commits"),
        (None, Some(id)) => format!("a detached HEAD at {}", short(id)),
        (None, None) => "nothing".to_owned(),
    }
}

// ---------- Checks ----------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Direction {
    Undo,
    Redo,
}

impl Direction {
    fn done(self) -> &'static str {
        match self {
            Self::Undo => "undone",
            Self::Redo => "redone",
        }
    }

    fn reflog(self, what: &str) -> String {
        match self {
            Self::Undo => format!("NachoGit: undo {what}"),
            Self::Redo => format!("NachoGit: redo {what}"),
        }
    }
}

fn stale(dir: Direction, detail: impl Display) -> anyhow::Error {
    anyhow!(
        "{STALE} NachoGit made this change ({detail}), so it can't be {} safely. \
         Nothing was changed.",
        dir.done()
    )
}

fn expect_head(dir: &Path, want: &Head, d: Direction) -> Result<()> {
    let now = head(dir)?;
    if &now != want {
        return Err(stale(
            d,
            format_args!(
                "HEAD is on {}, not {}",
                describe_head(&now),
                describe_head(want)
            ),
        ));
    }
    Ok(())
}

/// Checks local branch `name` points at `want`, or doesn't exist when None.
fn expect_branch(dir: &Path, name: &str, want: Option<&str>, d: Direction) -> Result<()> {
    let now = branch_id(dir, name)?;
    if now.as_deref() == want {
        return Ok(());
    }
    Err(stale(
        d,
        match (now, want) {
            (Some(now), Some(want)) => {
                format!("{name} is at {}, not {}", short(&now), short(want))
            }
            (Some(_), None) => format!("a branch named {name} exists again"),
            (None, _) => format!("there's no branch named {name} any more"),
        },
    ))
}

/// The worktree, this one or a linked one, with local branch `name` checked out.
pub(super) fn checked_out_in(dir: &Path, name: &str) -> Result<Option<String>> {
    let full = format!("refs/heads/{name}");
    // The pattern also matches branches inside `name/`, so check the name.
    let out = cli::read(
        dir,
        &["for-each-ref", "--format=%(refname) %(worktreepath)", &full],
    )?;
    let text = String::from_utf8_lossy(&out);
    Ok(text.lines().find_map(|line| {
        let (refname, worktree) = line.split_once(' ')?;
        (refname == full && !worktree.is_empty()).then(|| worktree.to_owned())
    }))
}

/// Fails if local branch `name` is checked out, here or in a linked worktree.
fn expect_not_checked_out(dir: &Path, name: &str, d: Direction) -> Result<()> {
    if let Some(worktree) = checked_out_in(dir, name)? {
        return Err(stale(
            d,
            format_args!("{name} is checked out in {worktree}"),
        ));
    }
    Ok(())
}

/// Fails if commit `id` is gone, as it may be once git prunes unreachable
/// commits that have dropped out of the reflog.
fn ensure_commit(dir: &Path, id: &str, d: Direction) -> Result<()> {
    if resolve(dir, id)?.is_none() {
        bail!(
            "commit {} is no longer in the repository, so this can't be {}",
            short(id),
            d.done()
        );
    }
    Ok(())
}

// ---------- Changing state ----------

/// Points `refname` at `new` (deletes it when None), only if it's still at
/// `old` (doesn't exist when None).
pub(super) fn set_ref(
    dir: &Path,
    refname: &str,
    new: Option<&str>,
    old: Option<&str>,
    msg: &str,
) -> Result<()> {
    let old = old.unwrap_or("");
    match new {
        Some(new) => cli::write(dir, &["update-ref", "-m", msg, refname, new, old], None)?,
        None => cli::write(dir, &["update-ref", "-m", msg, "-d", refname, old], None)?,
    };
    Ok(())
}

fn restore_config(dir: &Path, config: &[ConfigEntry]) -> Result<()> {
    for entry in config {
        cli::write(
            dir,
            &["config", "--local", "--add", &entry.key, &entry.value],
            None,
        )?;
    }
    Ok(())
}

fn remove_config(dir: &Path, name: &str) -> Result<()> {
    // Exit code 128 when there's no such section: nothing to remove.
    cli::run(
        dir,
        Access::Write,
        &[
            "config",
            "--local",
            "--remove-section",
            &format!("branch.{name}"),
        ],
        None,
        &[128],
    )?;
    Ok(())
}

fn create_branch_at(
    dir: &Path,
    name: &str,
    id: &str,
    config: &[ConfigEntry],
    msg: &str,
) -> Result<()> {
    set_ref(dir, &format!("refs/heads/{name}"), Some(id), None, msg)?;
    // Leftover settings from before would make doubles of the --add below.
    remove_config(dir, name)?;
    restore_config(dir, config)
}

fn delete_branch_at(dir: &Path, name: &str, id: &str, msg: &str) -> Result<()> {
    set_ref(dir, &format!("refs/heads/{name}"), None, Some(id), msg)?;
    remove_config(dir, name)
}

/// Checks out `to`, which must be a branch at the commit recorded or a commit.
/// Checks [`switch_to`] can go to `to`, without switching.
fn expect_destination(dir: &Path, to: &Head, d: Direction) -> Result<()> {
    match (&to.branch, &to.id) {
        (Some(name), Some(id)) => expect_branch(dir, name, Some(id), d),
        (Some(name), None) => bail!("{name} has no commits, so NachoGit can't switch back to it"),
        (None, Some(id)) => ensure_commit(dir, id, d),
        (None, None) => bail!("there's nothing to switch back to"),
    }
}

/// Moves the checked-out branch to `to` with `reset --keep`, or `--hard`
/// with `force`, which loses uncommitted changes.
fn reset_to(dir: &Path, to: &str, force: bool) -> Result<()> {
    if force {
        cli::write(dir, &["reset", "--hard", to], None)?;
    } else if let Err(e) = cli::write(dir, &["reset", "--keep", to], None) {
        // --keep refuses only when a file with uncommitted changes differs
        // between the two commits.
        bail!(
            "{LOCAL_CHANGES}: this would overwrite uncommitted changes to files it \
             touches. Commit or stash them first, or discard them.\n\n{e:#}"
        );
    }
    Ok(())
}

fn switch_to(dir: &Path, to: &Head, d: Direction) -> Result<()> {
    match (&to.branch, &to.id) {
        (Some(name), id) => {
            expect_branch(dir, name, id.as_deref(), d)?;
            if id.is_none() {
                bail!("{name} has no commits, so NachoGit can't switch back to it");
            }
            cli::write(dir, &["switch", "--no-guess", name], None)?;
        }
        (None, Some(id)) => {
            ensure_commit(dir, id, d)?;
            cli::write(dir, &["switch", "--detach", id], None)?;
        }
        (None, None) => bail!("there's nothing to switch back to"),
    }
    Ok(())
}

// ---------- Recording ----------

/// Commits what's staged (see [`index::commit`]) and returns how to undo it.
/// A commit that ends a merge isn't undoable: moving back would drop the
/// merge in progress along with it.
pub fn commit(
    dir: &Path,
    message: &str,
    amend: bool,
    expected_head: Option<&str>,
) -> Result<Option<Step>> {
    let before = head(dir)?;
    index::commit(dir, message, amend, expected_head)?;
    let after = head(dir)?;
    let Some(after_id) = after.id else {
        return Ok(None);
    };
    if after.branch != before.branch || before.id.as_deref() == Some(after_id.as_str()) {
        return Ok(None);
    }
    if !amend && resolve(dir, &format!("{after_id}^2"))?.is_some() {
        return Ok(None);
    }
    let subject = cli::read(dir, &["log", "-1", "--format=%s", &after_id])?;
    Ok(Some(Step::Commit {
        branch: after.branch,
        before: before.id,
        after: after_id,
        amend,
        summary: String::from_utf8_lossy(&subject).trim().to_owned(),
    }))
}

/// Melds what's staged into commit `id` on `branch` (see [`rebase::fixup`]),
/// or amends it if it's the last one, and returns how to undo it. Either way
/// the branch ends up with the files it would have if they'd been committed
/// on top, so undoing it stages them again, as for an amend.
pub fn fixup(dir: &Path, id: &str, branch: &str) -> Result<Option<Step>> {
    let before = head(dir)?;
    if before.branch.as_deref() != Some(branch) {
        bail!("{branch} is no longer checked out; refresh and try again");
    }
    let id = merge::commit_of(dir, id)?;
    if before.id.as_deref() == Some(id.as_str()) {
        ensure_no_operation_in_progress(dir)?;
        cli::write_no_editor(dir, &["commit", "-q", "--amend", "--no-edit"])?;
    } else {
        rebase::fixup(dir, &id, branch)?;
    }
    let Some(after) = head(dir)?.id else {
        return Ok(None);
    };
    let subject = cli::read(
        dir,
        &["log", "-1", "--no-show-signature", "--format=%s", &id],
    )?;
    Ok(Some(Step::Commit {
        branch: before.branch,
        before: before.id,
        after,
        amend: true,
        summary: String::from_utf8_lossy(&subject).trim().to_owned(),
    }))
}

/// Checks out `target` (see [`branch::checkout`]) and returns how to undo it.
pub fn checkout(dir: &Path, target: &CheckoutTarget) -> Result<Option<Step>> {
    let before = head(dir)?;
    // Checking out a remote branch can make a local branch.
    let branches = match target {
        CheckoutTarget::Remote { .. } => local_branches(dir)?,
        _ => Vec::new(),
    };
    branch::checkout(dir, target)?;
    let after = head(dir)?;
    // A branch with no commits can't be switched back to without emptying
    // the index, so that's left alone.
    let Some(id) = after.id.clone() else {
        return Ok(None);
    };
    if before.id.is_none() || before == after {
        return Ok(None);
    }
    if let (CheckoutTarget::Remote { .. }, Some(name)) = (target, &after.branch)
        && !branches.contains(&format!("refs/heads/{name}"))
    {
        return Ok(Some(Step::CreateBranch {
            config: branch_config(dir, name)?,
            name: name.clone(),
            id,
            switched_from: Some(before),
        }));
    }
    Ok(Some(Step::Checkout { before, after }))
}

/// Creates a branch (see [`branch::create`]) and returns how to undo it.
pub fn create_branch(
    dir: &Path,
    name: &str,
    start: Option<&str>,
    checkout: bool,
) -> Result<Option<Step>> {
    let before = head(dir)?;
    branch::create(dir, name, start, checkout)?;
    let id = branch_id(dir, name)?.context("the new branch wasn't found")?;
    if checkout && before.id.is_none() {
        return Ok(None);
    }
    Ok(Some(Step::CreateBranch {
        name: name.to_owned(),
        id,
        config: branch_config(dir, name)?,
        switched_from: checkout.then_some(before),
    }))
}

/// Deletes a branch (see [`branch::delete`]) and returns how to undo it.
pub fn delete_branch(dir: &Path, name: &str, force: bool) -> Result<Option<Step>> {
    let id = branch_id(dir, name)?;
    let config = branch_config(dir, name)?;
    branch::delete(dir, name, force)?;
    Ok(id.map(|id| Step::DeleteBranch {
        name: name.to_owned(),
        id,
        config,
    }))
}

/// Renames a branch (see [`branch::rename`]) and returns how to undo it.
pub fn rename_branch(dir: &Path, old: &str, new: &str) -> Result<Option<Step>> {
    let id = branch_id(dir, old)?;
    branch::rename(dir, old, new)?;
    if old == new {
        return Ok(None);
    }
    Ok(id.map(|id| Step::RenameBranch {
        old: old.to_owned(),
        new: new.to_owned(),
        id,
    }))
}

/// Pulls (see [`remote::pull`]) and returns how to undo it, if it moved the
/// branch.
///
/// Given a `branch`, fails unless it's the one checked out: whoever asked
/// had been told about that one.
pub fn pull(dir: &Path, mode: PullMode, branch: Option<&str>) -> Result<Option<Step>> {
    if branch.is_some() {
        pick::ensure_on(dir, branch)?;
    }
    record_move(dir, "pull", || remote::pull(dir, mode))
}

/// Runs `work`, an operation such as a merge or rebase of the checked-out
/// branch, and returns how to undo it if it left HEAD on the same branch at
/// another commit. Nothing is recorded when it fails or switches branches.
pub fn record_move(
    dir: &Path,
    operation: &str,
    work: impl FnOnce() -> Result<()>,
) -> Result<Option<Step>> {
    let before = head(dir)?;
    work()?;
    let after = head(dir)?;
    Ok(match (before.id, after.id) {
        (Some(b), Some(a)) if before.branch == after.branch && a != b => Some(Step::MoveHead {
            operation: operation.to_owned(),
            branch: after.branch,
            before: b,
            after: a,
            switched_from: None,
        }),
        _ => None,
    })
}

/// Copies commit `id` onto `branch` (see [`pick::cherry_pick`]), which must
/// still be the one checked out, and returns how to undo it.
pub fn cherry_pick(dir: &Path, id: &str, branch: Option<&str>) -> Result<Integration> {
    record_pick(dir, "cherry-pick", || pick::cherry_pick(dir, id, branch))
}

/// Reverts commit `id` on `branch` (see [`pick::revert`]), which must still
/// be the one checked out, and returns how to undo it.
pub fn revert(dir: &Path, id: &str, branch: Option<&str>) -> Result<Integration> {
    record_pick(dir, "revert", || pick::revert(dir, id, branch))
}

/// What applying a patch did, and how to undo it when it made commits.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchResult {
    pub applied: patch::Applied,
    pub step: Option<Step>,
}

/// Applies the patch at `file` (see [`patch::apply`]) and returns how to
/// undo the commits it made, if it made any.
pub fn apply_patch(dir: &Path, file: &Path) -> Result<PatchResult> {
    ensure_no_operation_in_progress(dir)?;
    let mut applied = patch::Applied::Changes;
    let step = record_move(dir, "patch", || {
        applied = patch::apply(dir, file)?;
        Ok(())
    })?;
    Ok(PatchResult { applied, step })
}

fn record_pick(
    dir: &Path,
    operation: &str,
    work: impl FnOnce() -> Result<Outcome>,
) -> Result<Integration> {
    let mut outcome = Outcome::UpToDate;
    let step = record_move(dir, operation, || {
        outcome = work()?;
        Ok(())
    })?;
    Ok(Integration { outcome, step })
}

/// Moves `branch` (HEAD when None: detached), which must still be the one
/// checked out, to commit `id`, and returns how to undo it.
pub fn reset(dir: &Path, id: &str, mode: ResetMode, branch: Option<&str>) -> Result<Option<Step>> {
    ensure_no_operation_in_progress(dir)?;
    let after = merge::commit_of(dir, id)?;
    let index = match mode {
        ResetMode::Mixed => staged_tree(dir)?,
        ResetMode::Soft | ResetMode::Hard => None,
    };
    let before = pick::ensure_on(dir, branch)?;
    cli::write(dir, &["reset", "-q", mode.flag(), &after], None)?;
    Ok(before
        .id
        .filter(|before| *before != after || index.is_some())
        .map(|b| Step::Reset {
            mode,
            branch: before.branch,
            before: b,
            after,
            index,
        }))
}

/// What's staged, written as a tree, if it differs from HEAD. None too when
/// the index holds conflicts, which no tree can.
fn staged_tree(dir: &Path) -> Result<Option<String>> {
    if resolve(dir, "HEAD")?.is_none() || index_is(dir, "HEAD")? {
        return Ok(None);
    }
    let Ok(out) = cli::write(dir, &["write-tree"], None) else {
        return Ok(None);
    };
    Ok(Some(String::from_utf8_lossy(&out).trim().to_owned()))
}

/// Whether the index holds just what `tree` (or a commit's tree) does.
fn index_is(dir: &Path, tree: &str) -> Result<bool> {
    let args = ["diff-index", "--cached", "--name-only", tree, "--"];
    Ok(cli::read(dir, &args)?.is_empty())
}

/// Makes a tag named `name` at commit `id` and returns how to undo it. It's
/// a plain one, with no message or signature of its own.
pub fn create_tag(dir: &Path, name: &str, id: &str) -> Result<Option<Step>> {
    let name = name.trim();
    if name.is_empty() {
        bail!("the tag name is empty");
    }
    let full = format!("refs/tags/{name}");
    let valid = cli::run(
        dir,
        Access::Read,
        &["check-ref-format", "--normalize", &full],
        None,
        &[1],
    )?;
    if name.starts_with('-') || String::from_utf8_lossy(&valid).trim() != full {
        bail!("'{name}' isn't a valid tag name");
    }
    let id = merge::commit_of(dir, id)?;
    if resolve(dir, &full)?.is_some() {
        bail!("a tag named '{name}' already exists");
    }
    // --no-sign: with tag.gpgSign set, git would want a message for it.
    cli::write(dir, &["tag", "--no-sign", name, &id], None)?;
    Ok(Some(Step::CreateTag {
        name: name.to_owned(),
        id,
    }))
}

/// The object tag `name` points straight at, or None if there's no such tag.
fn tag_object(dir: &Path, name: &str) -> Result<Option<String>> {
    let full = format!("refs/tags/{name}");
    let args = ["rev-parse", "-q", "--verify", &full];
    let out = cli::run(dir, Access::Read, &args, None, &[1])?;
    let id = String::from_utf8_lossy(&out).trim().to_owned();
    Ok((!id.is_empty()).then_some(id))
}

/// Deletes the ref of tag `name` if it's still at `id`. A tag that stands for
/// another ref is refused: deleting through it would delete that ref, such as
/// a branch, and undo couldn't make it stand for the ref again.
fn delete_tag_ref(dir: &Path, name: &str, id: &str, msg: &str) -> Result<()> {
    let full = format!("refs/tags/{name}");
    let args = ["symbolic-ref", "-q", &full];
    let out = cli::run(dir, Access::Read, &args, None, &[1])?;
    let other = String::from_utf8_lossy(&out).trim().to_owned();
    if !other.is_empty() {
        bail!("the tag {name} stands for {other}, so it wasn't deleted");
    }
    // Only ever the tag, even if it was replaced just now.
    let args = ["update-ref", "--no-deref", "-m", msg, "-d", &full, id];
    cli::write(dir, &args, None)?;
    Ok(())
}

/// Deletes tag `name` here, not on any remote, and returns how to undo it.
pub fn delete_tag(dir: &Path, name: &str) -> Result<Option<Step>> {
    let Some(id) = tag_object(dir, name)? else {
        bail!("there's no tag named '{name}'");
    };
    delete_tag_ref(dir, name, &id, "NachoGit: delete tag")?;
    Ok(Some(Step::DeleteTag {
        name: name.to_owned(),
        id,
    }))
}

/// What a merge or rebase, or a step of a stopped one, did, and how to
/// undo it when it moved a branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Integration {
    pub outcome: Outcome,
    pub step: Option<Step>,
}

/// Merges (see [`merge::merge`]) and returns how to undo it.
pub fn merge(dir: &Path, source: &str, into: &str, no_ff: bool) -> Result<Integration> {
    record_branch_move(dir, "merge", into, || {
        merge::merge(dir, source, into, no_ff)
    })
}

/// Rebases (see [`merge::rebase`]) and returns how to undo it.
pub fn rebase(dir: &Path, branch: &str, onto: &str) -> Result<Integration> {
    record_branch_move(dir, "rebase", branch, || merge::rebase(dir, branch, onto))
}

/// Edits the commits after `base` on `branch`, which must be checked out
/// (see [`rebase::run`]), and returns how to undo it.
pub fn interactive_rebase(
    dir: &Path,
    branch: &str,
    base: &str,
    todo: &[TodoItem],
) -> Result<Integration> {
    record_branch_move(dir, "rebase", branch, || {
        rebase::run(dir, branch, base, todo)
    })
}

/// Runs `work`, a merge into or rebase of local branch `branch` that may
/// check it out first, and returns how to undo it if it finished with
/// `branch` checked out at another commit. Undoing it also switches back to
/// where HEAD was. A merge or rebase that stops on conflicts records
/// nothing here; [`resolve`] records it once it's finished.
fn record_branch_move(
    dir: &Path,
    operation: &str,
    branch: &str,
    work: impl FnOnce() -> Result<Outcome>,
) -> Result<Integration> {
    let prev = head(dir)?;
    let before = branch_id(dir, branch)?;
    let outcome = work()?;
    let now = head(dir)?;
    let after = branch_id(dir, branch)?;
    let switched = prev.branch.as_deref() != Some(branch);
    let step = match (before, after) {
        (Some(b), Some(a))
            if a != b
                && now.branch.as_deref() == Some(branch)
                // Switching back to an unborn branch isn't possible.
                && !(switched && prev.id.is_none()) =>
        {
            Some(Step::MoveHead {
                operation: operation.to_owned(),
                branch: Some(branch.to_owned()),
                before: b,
                after: a,
                switched_from: switched.then_some(prev),
            })
        }
        _ => None,
    };
    Ok(Integration { outcome, step })
}

/// Continues, skips a commit of, or aborts a stopped operation (see
/// [`merge::resolve`]). When that finishes it, returns how to undo the
/// whole merge or rebase: the branch goes back to where it was before the
/// operation started. Where HEAD was before then isn't known, so undo
/// leaves the branch checked out.
pub fn resolve_operation(
    dir: &Path,
    kind: OperationKind,
    step: merge::Step,
) -> Result<Integration> {
    // Where the branch was when the operation started. A merge doesn't move
    // HEAD until it commits; a rebase notes the branch and its old tip.
    let started = match kind {
        OperationKind::Merge => {
            let h = head(dir)?;
            h.id.map(|id| (h.branch, id))
        }
        OperationKind::Rebase => rebase_origin(dir)?,
        // With several commits to go, the first ones have moved HEAD already.
        OperationKind::CherryPick | OperationKind::Revert => {
            let h = head(dir)?;
            let first = std::fs::read_to_string(merge::git_dir(dir)?.join("sequencer/head"))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty());
            first.or(h.id).map(|id| (h.branch, id))
        }
    };
    let outcome = merge::resolve(dir, kind, step)?;
    let finished = matches!(
        outcome,
        Outcome::Merged | Outcome::Rebased | Outcome::Picked | Outcome::Reverted
    ) && merge::in_progress(dir)?.is_none();
    let step = match started {
        Some((branch, before)) if finished => {
            let now = head(dir)?;
            match now.id {
                Some(after) if now.branch == branch && after != before => Some(Step::MoveHead {
                    operation: kind.noun().to_owned(),
                    branch,
                    before,
                    after,
                    switched_from: None,
                }),
                _ => None,
            }
        }
        _ => None,
    };
    Ok(Integration { outcome, step })
}

/// The branch a stopped rebase is rebasing (None when it started detached)
/// and that branch's tip before the rebase, from git's rebase state.
fn rebase_origin(dir: &Path) -> Result<Option<(Option<String>, String)>> {
    let git_dir = merge::git_dir(dir)?;
    for sub in ["rebase-merge", "rebase-apply"] {
        let state = git_dir.join(sub);
        if !state.is_dir() {
            continue;
        }
        let read = |name: &str| {
            std::fs::read_to_string(state.join(name))
                .ok()
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
        };
        let Some(orig) = read("orig-head") else {
            return Ok(None);
        };
        let branch =
            read("head-name").and_then(|n| n.strip_prefix("refs/heads/").map(str::to_owned));
        return Ok(Some((branch, orig)));
    }
    Ok(None)
}

// ---------- Undo and redo ----------

/// Reverses `step`, if the repository is still as the step left it. `force`
/// lets a pull, merge or rebase be undone over uncommitted changes, which
/// are lost.
pub fn undo(dir: &Path, step: &Step, force: bool) -> Result<()> {
    apply(dir, step, Direction::Undo, force)
}

/// Makes `step` again after an [`undo`], if the repository is still as the
/// undo left it.
pub fn redo(dir: &Path, step: &Step, force: bool) -> Result<()> {
    apply(dir, step, Direction::Redo, force)
}

fn apply(dir: &Path, step: &Step, d: Direction, force: bool) -> Result<()> {
    let undo = d == Direction::Undo;
    match step {
        Step::Commit {
            branch,
            before,
            after,
            amend,
            ..
        } => {
            let what = if *amend { "amend" } else { "commit" };
            let (from, to) = if undo {
                (Some(after.as_str()), before.as_deref())
            } else {
                (before.as_deref(), Some(after.as_str()))
            };
            ensure_no_operation_in_progress(dir)?;
            expect_head(
                dir,
                &Head {
                    branch: branch.clone(),
                    id: from.map(str::to_owned),
                },
                d,
            )?;
            let msg = d.reflog(what);
            match (to, branch) {
                // Through HEAD, so HEAD's reflog keeps the commit left behind.
                (Some(to), Some(_)) => {
                    ensure_commit(dir, to, d)?;
                    set_ref(dir, "HEAD", Some(to), from, &msg)?;
                }
                (Some(to), None) => {
                    ensure_commit(dir, to, d)?;
                    cli::write(
                        dir,
                        &[
                            "update-ref",
                            "--no-deref",
                            "-m",
                            &msg,
                            "HEAD",
                            to,
                            from.unwrap_or(""),
                        ],
                        None,
                    )?;
                }
                // Undoing a branch's first commit leaves it with none again.
                (None, Some(b)) => set_ref(dir, &format!("refs/heads/{b}"), None, from, &msg)?,
                (None, None) => bail!("a detached HEAD can't go back to having no commits"),
            }
        }
        Step::Checkout { before, after } => {
            let (from, to) = if undo {
                (after, before)
            } else {
                (before, after)
            };
            ensure_no_operation_in_progress(dir)?;
            expect_head(dir, from, d)?;
            switch_to(dir, to, d)?;
        }
        Step::CreateBranch {
            name,
            id,
            config,
            switched_from,
        } => {
            let msg = d.reflog("create branch");
            let created = Head {
                branch: Some(name.clone()),
                id: Some(id.clone()),
            };
            if undo {
                expect_branch(dir, name, Some(id), d)?;
                match switched_from {
                    Some(prev) => {
                        ensure_no_operation_in_progress(dir)?;
                        expect_head(dir, &created, d)?;
                        switch_to(dir, prev, d)?;
                    }
                    None => expect_not_checked_out(dir, name, d)?,
                }
                delete_branch_at(dir, name, id, &msg)?;
            } else {
                expect_branch(dir, name, None, d)?;
                ensure_commit(dir, id, d)?;
                if let Some(prev) = switched_from {
                    ensure_no_operation_in_progress(dir)?;
                    expect_head(dir, prev, d)?;
                }
                create_branch_at(dir, name, id, config, &msg)?;
                if switched_from.is_some()
                    && let Err(e) = cli::write(dir, &["switch", "--no-guess", name], None)
                {
                    // Leave things as they were rather than half redone.
                    let _ = delete_branch_at(dir, name, id, &msg);
                    return Err(e);
                }
            }
        }
        Step::DeleteBranch { name, id, config } => {
            let msg = d.reflog("delete branch");
            if undo {
                expect_branch(dir, name, None, d)?;
                ensure_commit(dir, id, d)?;
                create_branch_at(dir, name, id, config, &msg)?;
            } else {
                expect_branch(dir, name, Some(id), d)?;
                expect_not_checked_out(dir, name, d)?;
                delete_branch_at(dir, name, id, &msg)?;
            }
        }
        Step::RenameBranch { old, new, id } => {
            let (from, to) = if undo { (new, old) } else { (old, new) };
            expect_branch(dir, from, Some(id), d)?;
            // A case-only rename finds the same branch under both names on a
            // case-insensitive file system.
            if !from.eq_ignore_ascii_case(to) {
                expect_branch(dir, to, None, d)?;
            }
            // Moves the reflog, config and HEAD along with it.
            cli::write(dir, &["branch", "-m", from, to], None)?;
        }
        Step::MoveBranch {
            operation,
            name,
            before,
            after,
        } => {
            let (from, to) = if undo {
                (after, before)
            } else {
                (before, after)
            };
            expect_branch(dir, name, Some(from), d)?;
            // Its files would stay behind.
            expect_not_checked_out(dir, name, d)?;
            ensure_commit(dir, to, d)?;
            let msg = d.reflog(operation);
            set_ref(
                dir,
                &format!("refs/heads/{name}"),
                Some(to),
                Some(from),
                &msg,
            )?;
        }
        Step::Reset {
            mode,
            branch,
            before,
            after,
            index,
        } => {
            let (from, to) = if undo {
                (after, before)
            } else {
                (before, after)
            };
            ensure_no_operation_in_progress(dir)?;
            let now = Head {
                branch: branch.clone(),
                id: Some(from.clone()),
            };
            expect_head(dir, &now, d)?;
            ensure_commit(dir, to, d)?;
            match mode {
                ResetMode::Hard => reset_to(dir, to, force)?,
                ResetMode::Soft => {
                    cli::write(dir, &["reset", "-q", "--soft", to], None)?;
                }
                ResetMode::Mixed => {
                    let staged = index.as_deref().filter(|_| undo);
                    if let Some(tree) = staged
                        && cli::read(dir, &["cat-file", "-e", tree]).is_err()
                    {
                        bail!(
                            "what was staged before the reset is no longer in the repository, so \
                             this can't be undone"
                        );
                    }
                    let expected = if undo {
                        after
                    } else {
                        index.as_ref().unwrap_or(before)
                    };
                    if !index_is(dir, expected)? {
                        bail!(
                            "You've staged changes since, and this would unstage them. Commit or \
                             unstage them first. Nothing was changed."
                        );
                    }
                    cli::write(dir, &["reset", "-q", "--mixed", to], None)?;
                    if let Some(tree) = staged {
                        // Without -u, this leaves the files themselves alone.
                        cli::write(dir, &["read-tree", "--reset", tree], None)?;
                    }
                }
            }
        }
        Step::CreateTag { name, id } => {
            let full = format!("refs/tags/{name}");
            let msg = d.reflog("create tag");
            let now = resolve(dir, &full)?;
            if undo {
                if now.as_ref() != Some(id) {
                    return Err(stale(
                        d,
                        format_args!("the tag {name} was moved or deleted"),
                    ));
                }
                delete_tag_ref(dir, name, id, &msg)?;
            } else {
                if now.is_some() {
                    return Err(stale(d, format_args!("a tag named {name} exists again")));
                }
                ensure_commit(dir, id, d)?;
                set_ref(dir, &full, Some(id), None, &msg)?;
            }
        }
        Step::DeleteTag { name, id } => {
            let full = format!("refs/tags/{name}");
            let msg = d.reflog("delete tag");
            let now = tag_object(dir, name)?;
            if undo {
                match now {
                    // A fetch brought it back already.
                    Some(now) if now == *id => {}
                    Some(_) => {
                        return Err(stale(d, format_args!("a tag named {name} exists again")));
                    }
                    None => {
                        if cli::read(dir, &["cat-file", "-e", id]).is_err() {
                            bail!(
                                "the tag {name} is no longer in the repository, so it can't come back"
                            );
                        }
                        set_ref(dir, &full, Some(id), None, &msg)?;
                    }
                }
            } else {
                if now.as_ref() != Some(id) {
                    return Err(stale(
                        d,
                        format_args!("the tag {name} was moved or deleted"),
                    ));
                }
                delete_tag_ref(dir, name, id, &msg)?;
            }
        }
        Step::MoveHead {
            branch,
            before,
            after,
            switched_from,
            ..
        } => {
            let (from, to) = if undo {
                (after, before)
            } else {
                (before, after)
            };
            ensure_no_operation_in_progress(dir)?;
            let moved = Head {
                branch: branch.clone(),
                id: Some(from.clone()),
            };
            // Each half-done case below is put back as it was, so the step
            // stays in history and can be retried (with `force`, too).
            let switched_back = match (switched_from, branch) {
                // Redo: HEAD is back where it was; check the branch out again.
                (Some(prev), Some(name)) if !undo => {
                    expect_head(dir, prev, d)?;
                    expect_branch(dir, name, Some(from), d)?;
                    ensure_commit(dir, to, d)?;
                    cli::write(dir, &["switch", "--no-guess", name], None)?;
                    Some(prev)
                }
                _ => {
                    expect_head(dir, &moved, d)?;
                    ensure_commit(dir, to, d)?;
                    // Undo: check where it switches back to before moving
                    // anything.
                    if undo && let Some(prev) = switched_from {
                        expect_destination(dir, prev, d)?;
                    }
                    None
                }
            };
            if let Err(e) = reset_to(dir, to, force) {
                if let Some(prev) = switched_back {
                    let _ = switch_to(dir, prev, d);
                }
                return Err(e);
            }
            if undo
                && let Some(prev) = switched_from
                && let Err(e) = switch_to(dir, prev, d)
            {
                // Local changes can let the reset through but stop the
                // switch: move the branch forward again.
                let _ = cli::write(dir, &["reset", "--keep", from], None);
                return Err(e.context(
                    "NachoGit couldn't switch back to where you were, so nothing was undone",
                ));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{bare_remote, clone_of, commit as make_commit, git, temp_repo};
    use std::fs;

    fn rev(dir: &Path, r: &str) -> String {
        git(dir, &["rev-parse", r])
    }

    fn current(dir: &Path) -> String {
        git(dir, &["branch", "--show-current"])
    }

    fn staged(dir: &Path) -> String {
        git(dir, &["diff", "--cached", "--name-only"])
    }

    fn local(name: &str) -> CheckoutTarget {
        CheckoutTarget::Local { name: name.into() }
    }

    /// main: base → main work; feature: base → feature work, touching
    /// `file` with `contents`. Leaves main checked out.
    fn diverged(name: &str, file: &str, contents: &str) -> std::path::PathBuf {
        let dir = temp_repo(name);
        make_commit(&dir, "a.txt", "base\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        make_commit(&dir, file, contents, "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        make_commit(&dir, "a.txt", "main\n", "main work", 3_000);
        dir
    }

    #[test]
    fn undo_a_reset_restores_what_it_changed() {
        let dir = temp_repo("undo-reset");
        make_commit(&dir, "a.txt", "1\n", "one", 1_000);
        let one = rev(&dir, "HEAD");
        make_commit(&dir, "a.txt", "2\n", "two", 2_000);
        let two = rev(&dir, "HEAD");
        let read = || fs::read_to_string(dir.join("a.txt")).unwrap();

        // Soft keeps the changes staged, mixed keeps them unstaged.
        for (mode, staged_after) in [(ResetMode::Soft, "a.txt"), (ResetMode::Mixed, "")] {
            let step = reset(&dir, &one, mode, Some("main")).unwrap().unwrap();
            assert_eq!((rev(&dir, "main"), read()), (one.clone(), "2\n".into()));
            assert_eq!(staged(&dir), staged_after);
            undo(&dir, &step, false).unwrap();
            assert_eq!(rev(&dir, "main"), two);
            assert_eq!(git(&dir, &["status", "--porcelain"]), "");
        }

        let step = reset(&dir, &one, ResetMode::Hard, Some("main"))
            .unwrap()
            .unwrap();
        assert_eq!((rev(&dir, "main"), read()), (one.clone(), "1\n".into()));
        // Changes made since are only overwritten when asked.
        fs::write(dir.join("a.txt"), "later\n").unwrap();
        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(LOCAL_CHANGES), "{err}");
        undo(&dir, &step, true).unwrap();
        assert_eq!((rev(&dir, "main"), read()), (two.clone(), "2\n".into()));

        // To where it is: nothing to undo. On another branch: refused.
        assert_eq!(
            reset(&dir, &two, ResetMode::Mixed, Some("main")).unwrap(),
            None
        );
        assert!(reset(&dir, &one, ResetMode::Hard, Some("other")).is_err());
        assert_eq!(rev(&dir, "main"), two);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_mixed_reset_stages_again_what_it_unstaged() {
        let dir = temp_repo("undo-reset-staged");
        make_commit(&dir, "a.txt", "1\n", "one", 1_000);
        let one = rev(&dir, "HEAD");
        make_commit(&dir, "a.txt", "2\n", "two", 2_000);
        let two = rev(&dir, "HEAD");
        let staged_text = || git(&dir, &["show", ":a.txt"]);

        // To an older commit, and to the one it's at, which only unstages.
        for target in [&one, &two] {
            fs::write(dir.join("a.txt"), "staged\n").unwrap();
            fs::write(dir.join("new.txt"), "new\n").unwrap();
            git(&dir, &["add", "a.txt", "new.txt"]);
            fs::write(dir.join("a.txt"), "edited\n").unwrap();
            let step = reset(&dir, target, ResetMode::Mixed, Some("main"))
                .unwrap()
                .unwrap();
            assert_eq!(staged(&dir), "");

            // Not over something staged since.
            git(&dir, &["add", "a.txt"]);
            let err = undo(&dir, &step, false).unwrap_err().to_string();
            assert!(err.contains("staged changes since"), "{err}");
            assert_eq!(&rev(&dir, "main"), target);
            git(&dir, &["reset", "-q"]);

            undo(&dir, &step, false).unwrap();
            assert_eq!(
                (rev(&dir, "main"), staged_text()),
                (two.clone(), "staged".into())
            );
            redo(&dir, &step, false).unwrap();
            assert_eq!((&rev(&dir, "main"), staged(&dir)), (target, String::new()));
            undo(&dir, &step, false).unwrap();
            assert_eq!(staged_text(), "staged");
            assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "edited\n");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_pull_meant_for_another_branch_is_refused() {
        let dir = diverged("pull-other", "b.txt", "b\n");
        let err = pull(&dir, PullMode::Merge, Some("feature"))
            .unwrap_err()
            .to_string();
        assert!(
            err.starts_with("main is checked out now, not feature"),
            "{err}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tags_are_made_and_undone() {
        let dir = temp_repo("undo-tag");
        make_commit(&dir, "a.txt", "1\n", "one", 1_000);
        let one = rev(&dir, "HEAD");
        // Signing would need a message, which nobody can type.
        git(&dir, &["config", "tag.gpgSign", "true"]);
        let step = create_tag(&dir, "v1.0", &one).unwrap().unwrap();
        assert_eq!(rev(&dir, "refs/tags/v1.0"), one);
        for bad in ["v1.0", "", "-d", "a..b", "a b"] {
            assert!(create_tag(&dir, bad, &one).is_err(), "{bad:?}");
        }
        undo(&dir, &step, false).unwrap();
        assert_eq!(git(&dir, &["tag"]), "");
        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "refs/tags/v1.0"), one);

        make_commit(&dir, "a.txt", "2\n", "two", 2_000);
        git(&dir, &["tag", "--no-sign", "-f", "v1.0", "HEAD"]);
        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tag_that_stands_for_a_branch_never_takes_the_branch_with_it() {
        let dir = temp_repo("undo-tag-symbolic");
        make_commit(&dir, "a.txt", "1\n", "One", 1_000);
        git(&dir, &["branch", "topic"]);
        git(
            &dir,
            &["symbolic-ref", "refs/tags/release", "refs/heads/topic"],
        );
        let err = delete_tag(&dir, "release").unwrap_err().to_string();
        assert!(err.contains("stands for refs/heads/topic"), "{err}");
        assert!(branch_id(&dir, "topic").unwrap().is_some());
        assert!(tag_object(&dir, "release").unwrap().is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_deleted_tag_comes_back_as_it_was() {
        let dir = temp_repo("undo-delete-tag");
        make_commit(&dir, "a.txt", "1\n", "one", 1_000);
        git(&dir, &["tag", "plain"]);
        git(&dir, &["tag", "-a", "-m", "Release notes", "v1.0"]);
        // A branch of the same name is left alone.
        git(&dir, &["branch", "v1.0"]);
        for name in ["plain", "v1.0"] {
            let full = format!("refs/tags/{name}");
            let object = rev(&dir, &full);
            let step = delete_tag(&dir, name).unwrap().unwrap();
            assert!(tag_object(&dir, name).unwrap().is_none());
            undo(&dir, &step, false).unwrap();
            assert_eq!(rev(&dir, &full), object);
            // Fine too when a fetch brought it back first.
            undo(&dir, &step, false).unwrap();
            redo(&dir, &step, false).unwrap();
            assert!(tag_object(&dir, name).unwrap().is_none());

            make_commit(&dir, "a.txt", name, "more", 2_000);
            git(&dir, &["tag", name]);
            let err = undo(&dir, &step, false).unwrap_err().to_string();
            assert!(err.starts_with(STALE), "{err}");
            let err = redo(&dir, &step, false).unwrap_err().to_string();
            assert!(err.starts_with(STALE), "{err}");
        }
        assert!(branch_id(&dir, "v1.0").unwrap().is_some());
        assert!(delete_tag(&dir, "missing").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_merge_into_another_branch_switches_back() {
        let dir = diverged("undo-merge-switch", "b.txt", "b\n");
        git(&dir, &["switch", "-q", "feature"]);
        let main = rev(&dir, "main");
        let feature = rev(&dir, "feature");

        let done = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert_eq!(done.outcome, Outcome::Merged);
        let merged = rev(&dir, "main");
        let step = done.step.unwrap();
        assert_eq!(
            step,
            Step::MoveHead {
                operation: "merge".into(),
                branch: Some("main".into()),
                before: main.clone(),
                after: merged.clone(),
                switched_from: Some(Head {
                    branch: Some("feature".into()),
                    id: Some(feature.clone()),
                }),
            }
        );

        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "main"), main);
        assert_eq!(current(&dir), "feature");
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "base\n");

        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "main"), merged);
        assert_eq!(current(&dir), "main");

        // Undone again, then main moved by someone else: redo refuses.
        undo(&dir, &step, false).unwrap();
        git(&dir, &["branch", "-f", "main", "feature"]);
        let err = redo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        assert_eq!(current(&dir), "feature");
        let _ = fs::remove_dir_all(&dir);
    }

    /// A merge of feature (which changes c.txt) into main, made from
    /// `original`, a branch at the same commit as main was.
    fn merged_from_original(name: &str) -> (std::path::PathBuf, Step) {
        let dir = temp_repo(name);
        make_commit(&dir, "c.txt", "base\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        make_commit(&dir, "c.txt", "feature\n", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        make_commit(&dir, "m.txt", "m\n", "main work", 3_000);
        git(&dir, &["switch", "-q", "-c", "original"]);
        let step = merge(&dir, "refs/heads/feature", "main", false)
            .unwrap()
            .step
            .unwrap();
        (dir, step)
    }

    #[test]
    fn a_redo_stopped_by_local_changes_stays_where_it_was_and_can_be_forced() {
        let (dir, step) = merged_from_original("undo-merge-redo-local");
        let merged = rev(&dir, "main");
        undo(&dir, &step, false).unwrap();
        let main = rev(&dir, "main");
        assert_eq!(current(&dir), "original");

        // The merge changes c.txt, so reset --keep refuses after the switch.
        fs::write(dir.join("c.txt"), "mine\n").unwrap();
        let err = redo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(LOCAL_CHANGES), "{err}");
        assert_eq!(current(&dir), "original");
        assert_eq!(rev(&dir, "main"), main);
        assert_eq!(fs::read_to_string(dir.join("c.txt")).unwrap(), "mine\n");

        redo(&dir, &step, true).unwrap();
        assert_eq!(current(&dir), "main");
        assert_eq!(rev(&dir, "main"), merged);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_refuses_before_moving_anything_if_it_cant_switch_back() {
        let (dir, step) = merged_from_original("undo-merge-moved-back");
        let merged = rev(&dir, "main");
        git(&dir, &["branch", "-f", "original", "feature"]);

        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        assert_eq!(current(&dir), "main");
        assert_eq!(rev(&dir, "main"), merged);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_fast_forward_on_the_checked_out_branch() {
        let dir = temp_repo("undo-merge-ff");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        let base = rev(&dir, "HEAD");
        git(&dir, &["switch", "-q", "-c", "feature"]);
        make_commit(&dir, "b.txt", "b\n", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);

        let done = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert_eq!(done.outcome, Outcome::FastForward);
        let step = done.step.unwrap();
        assert!(matches!(
            &step,
            Step::MoveHead {
                switched_from: None,
                ..
            }
        ));
        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "main"), base);
        assert!(!dir.join("b.txt").exists());

        // Nothing to merge: nothing to undo.
        git(&dir, &["switch", "-q", "feature"]);
        let done = merge(&dir, "refs/heads/feature", "feature", false).unwrap();
        assert_eq!((done.outcome, done.step), (Outcome::UpToDate, None));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_rebase_of_another_branch() {
        let dir = diverged("undo-rebase", "b.txt", "b\n");
        let feature = rev(&dir, "feature");

        let done = rebase(&dir, "feature", "refs/heads/main").unwrap();
        assert_eq!(done.outcome, Outcome::Rebased);
        let rebased = rev(&dir, "feature");
        let step = done.step.unwrap();
        assert!(
            matches!(&step, Step::MoveHead { operation, switched_from: Some(_), .. } if operation == "rebase")
        );

        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "feature"), feature);
        assert_eq!(current(&dir), "main");
        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "feature"), rebased);
        assert_eq!(current(&dir), "feature");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_merge_finished_after_conflicts_is_undoable() {
        let dir = diverged("undo-merge-conflict", "a.txt", "feature\n");
        let main = rev(&dir, "main");

        let done = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert!(matches!(done.outcome, Outcome::Conflicts { .. }));
        assert_eq!(done.step, None);

        fs::write(dir.join("a.txt"), "both\n").unwrap();
        let done = resolve_operation(&dir, OperationKind::Merge, merge::Step::Continue).unwrap();
        assert_eq!(done.outcome, Outcome::Merged);
        let step = done.step.unwrap();
        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "main"), main);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "main\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rebase_finished_after_conflicts_is_undoable_and_an_abort_is_not() {
        let dir = diverged("undo-rebase-conflict", "a.txt", "feature\n");
        let feature = rev(&dir, "feature");

        let done = rebase(&dir, "feature", "refs/heads/main").unwrap();
        assert!(matches!(done.outcome, Outcome::Conflicts { .. }));
        let done = resolve_operation(&dir, OperationKind::Rebase, merge::Step::Abort).unwrap();
        assert_eq!((done.outcome, done.step), (Outcome::Aborted, None));

        assert!(matches!(
            rebase(&dir, "feature", "refs/heads/main").unwrap().outcome,
            Outcome::Conflicts { .. }
        ));
        fs::write(dir.join("a.txt"), "both\n").unwrap();
        let done = resolve_operation(&dir, OperationKind::Rebase, merge::Step::Continue).unwrap();
        assert_eq!(done.outcome, Outcome::Rebased);
        let step = done.step.unwrap();
        assert_eq!(
            step,
            Step::MoveHead {
                operation: "rebase".into(),
                branch: Some("feature".into()),
                before: feature.clone(),
                after: rev(&dir, "feature"),
                switched_from: None,
            }
        );
        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "feature"), feature);
        assert_eq!(current(&dir), "feature");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_and_redo_a_commit_keeps_the_changes_staged() {
        let dir = temp_repo("undo-commit");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        let base = rev(&dir, "HEAD");
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        let step = commit(&dir, "second\n\nbody", false, None)
            .unwrap()
            .unwrap();
        let second = rev(&dir, "HEAD");
        assert_eq!(
            step,
            Step::Commit {
                branch: Some("main".into()),
                before: Some(base.clone()),
                after: second.clone(),
                amend: false,
                summary: "second".into(),
            }
        );

        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "HEAD"), base);
        assert_eq!(current(&dir), "main");
        assert_eq!(staged(&dir), "a.txt");
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "2\n");
        // HEAD's reflog keeps the commit, and says what moved it.
        assert_eq!(rev(&dir, "HEAD@{1}"), second);
        assert_eq!(
            git(&dir, &["reflog", "-1", "--format=%gs"]),
            "NachoGit: undo commit"
        );

        // A second undo of the same step finds HEAD where it already is.
        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");

        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "HEAD"), second);
        assert_eq!(staged(&dir), "");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_an_amend_brings_back_the_old_commit() {
        let dir = temp_repo("undo-amend");
        make_commit(&dir, "a.txt", "1\n", "first", 1_000);
        let old = rev(&dir, "HEAD");
        fs::write(dir.join("b.txt"), "b\n").unwrap();
        git(&dir, &["add", "b.txt"]);
        let step = commit(&dir, "first, amended", true, Some(&old))
            .unwrap()
            .unwrap();
        let amended = rev(&dir, "HEAD");
        assert!(matches!(step, Step::Commit { amend: true, .. }));

        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "HEAD"), old);
        // What the amend added is staged again.
        assert_eq!(staged(&dir), "b.txt");
        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "HEAD"), amended);
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "first, amended");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_the_first_commit_leaves_the_branch_empty() {
        let dir = temp_repo("undo-first");
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        let step = commit(&dir, "first", false, None).unwrap().unwrap();
        let first = rev(&dir, "HEAD");

        undo(&dir, &step, false).unwrap();
        assert_eq!(head(&dir).unwrap().id, None);
        assert_eq!(head(&dir).unwrap().branch.as_deref(), Some("main"));
        assert_eq!(staged(&dir), "a.txt");

        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "HEAD"), first);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_refuses_once_the_branch_has_moved_on() {
        let dir = temp_repo("undo-stale");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        let step = commit(&dir, "ours", false, None).unwrap().unwrap();
        // A commit made outside NachoGit.
        make_commit(&dir, "a.txt", "3\n", "theirs", 2_000);
        let theirs = rev(&dir, "HEAD");

        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        assert!(err.contains("Nothing was changed"), "{err}");
        assert_eq!(rev(&dir, "HEAD"), theirs);

        // So does one after switching branches.
        git(&dir, &["switch", "-q", "-c", "other"]);
        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_and_redo_a_checkout() {
        let dir = temp_repo("undo-checkout");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        git(&dir, &["branch", "other"]);
        let step = checkout(&dir, &local("other")).unwrap().unwrap();
        assert_eq!(current(&dir), "other");

        // Local changes come along, as with any switch.
        fs::write(dir.join("new.txt"), "n\n").unwrap();
        undo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "main");
        assert!(dir.join("new.txt").exists());
        redo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "other");

        // To a detached HEAD and back.
        let id = rev(&dir, "HEAD");
        let step = checkout(&dir, &CheckoutTarget::Detached { target: id.clone() })
            .unwrap()
            .unwrap();
        assert_eq!(current(&dir), "");
        undo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "other");
        redo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "");
        assert_eq!(rev(&dir, "HEAD"), id);

        // Nothing to undo when nothing moved.
        assert_eq!(
            checkout(&dir, &CheckoutTarget::Detached { target: id }).unwrap(),
            None
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_checkout_refuses_when_the_old_branch_moved() {
        let dir = temp_repo("undo-checkout-stale");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        git(&dir, &["branch", "other"]);
        let step = checkout(&dir, &local("other")).unwrap().unwrap();
        // main gets a commit outside NachoGit.
        let moved = git(
            &dir,
            &["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "moved"],
        );
        git(&dir, &["branch", "-f", "main", &moved]);

        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        assert!(err.contains("main is at"), "{err}");
        assert_eq!(current(&dir), "other");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_and_redo_creating_a_branch() {
        let dir = temp_repo("undo-create");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        let base = rev(&dir, "HEAD");

        let step = create_branch(&dir, "topic", None, true).unwrap().unwrap();
        assert_eq!(current(&dir), "topic");
        undo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "main");
        assert_eq!(branch_id(&dir, "topic").unwrap(), None);
        redo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "topic");
        assert_eq!(rev(&dir, "topic"), base);

        // Not checked out: undo just deletes it.
        let step = create_branch(&dir, "side", None, false).unwrap().unwrap();
        undo(&dir, &step, false).unwrap();
        assert_eq!(branch_id(&dir, "side").unwrap(), None);
        redo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "side"), base);

        // A branch with new commits isn't deleted.
        git(&dir, &["switch", "-q", "side"]);
        make_commit(&dir, "b.txt", "1\n", "work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        assert!(branch_id(&dir, "side").unwrap().is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_deleting_a_branch_restores_it_and_its_upstream() {
        let server = bare_remote("undo-delete-server");
        let dir = clone_of(&server, "undo-delete");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        make_commit(&dir, "b.txt", "1\n", "feature work", 2_000);
        git(&dir, &["push", "-q", "-u", "origin", "feature"]);
        // A branch whose name starts with this one's keeps its own settings.
        git(&dir, &["branch", "feature.x"]);
        git(&dir, &["config", "branch.feature.x.description", "other"]);
        git(&dir, &["switch", "-q", "main"]);
        let tip = rev(&dir, "feature");

        let step = delete_branch(&dir, "feature", true).unwrap().unwrap();
        let Step::DeleteBranch { config, .. } = &step else {
            panic!("{step:?}")
        };
        assert_eq!(config.len(), 2, "{config:?}");
        assert_eq!(branch_id(&dir, "feature").unwrap(), None);

        undo(&dir, &step, false).unwrap();
        assert_eq!(rev(&dir, "feature"), tip);
        assert_eq!(
            git(&dir, &["rev-parse", "--abbrev-ref", "feature@{u}"]),
            "origin/feature"
        );
        assert_eq!(
            git(&dir, &["config", "branch.feature.x.description"]),
            "other"
        );

        redo(&dir, &step, false).unwrap();
        assert_eq!(branch_id(&dir, "feature").unwrap(), None);
        assert!(branch_config(&dir, "feature").unwrap().is_empty());
        // Again, to check the settings aren't doubled.
        undo(&dir, &step, false).unwrap();
        assert_eq!(
            git(&dir, &["config", "--get-all", "branch.feature.remote"]),
            "origin"
        );

        // Redo refuses to delete the branch while it's checked out.
        git(&dir, &["switch", "-q", "feature"]);
        let err = redo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        for d in [server, dir] {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn undo_and_redo_a_rename() {
        let dir = temp_repo("undo-rename");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        let step = rename_branch(&dir, "main", "trunk").unwrap().unwrap();
        assert_eq!(current(&dir), "trunk");
        undo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "main");
        redo(&dir, &step, false).unwrap();
        assert_eq!(current(&dir), "trunk");

        // Refused if the old name has been taken meanwhile.
        git(&dir, &["branch", "main"]);
        let err = undo(&dir, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(STALE), "{err}");
        assert_eq!(rename_branch(&dir, "trunk", "trunk").unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn undo_a_checkout_that_made_a_tracking_branch_deletes_it() {
        let server = bare_remote("undo-remote-server");
        let ana = clone_of(&server, "undo-remote-ana");
        make_commit(&ana, "a.txt", "1\n", "base", 1_000);
        git(&ana, &["push", "-q", "-u", "origin", "main"]);
        git(&ana, &["switch", "-q", "-c", "feature"]);
        make_commit(&ana, "b.txt", "1\n", "feature", 2_000);
        git(&ana, &["push", "-q", "origin", "feature"]);
        let bo = clone_of(&server, "undo-remote-bo");

        let step = checkout(
            &bo,
            &CheckoutTarget::Remote {
                name: "origin/feature".into(),
            },
        )
        .unwrap()
        .unwrap();
        assert!(matches!(
            step,
            Step::CreateBranch {
                switched_from: Some(_),
                ..
            }
        ));
        undo(&bo, &step, false).unwrap();
        assert_eq!(current(&bo), "main");
        assert_eq!(branch_id(&bo, "feature").unwrap(), None);
        assert!(branch_config(&bo, "feature").unwrap().is_empty());

        redo(&bo, &step, false).unwrap();
        assert_eq!(current(&bo), "feature");
        assert_eq!(
            git(&bo, &["rev-parse", "--abbrev-ref", "@{u}"]),
            "origin/feature"
        );
        for d in [server, ana, bo] {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn undo_a_pull_and_confirm_before_losing_changes() {
        let server = bare_remote("undo-pull-server");
        let ana = clone_of(&server, "undo-pull-ana");
        make_commit(&ana, "a.txt", "1\n", "base", 1_000);
        git(&ana, &["push", "-q", "-u", "origin", "main"]);
        let bo = clone_of(&server, "undo-pull-bo");
        let base = rev(&bo, "HEAD");
        make_commit(&ana, "a.txt", "2\n", "upstream", 2_000);
        git(&ana, &["push", "-q"]);

        let step = pull(&bo, PullMode::FfOnly, None).unwrap().unwrap();
        let pulled = rev(&bo, "HEAD");
        assert_eq!(
            step,
            Step::MoveHead {
                operation: "pull".into(),
                branch: Some("main".into()),
                before: base.clone(),
                after: pulled.clone(),
                switched_from: None,
            }
        );

        // Changes to a file the pull didn't touch come along.
        fs::write(bo.join("mine.txt"), "m\n").unwrap();
        undo(&bo, &step, false).unwrap();
        assert_eq!(rev(&bo, "HEAD"), base);
        assert_eq!(fs::read_to_string(bo.join("a.txt")).unwrap(), "1\n");
        assert!(bo.join("mine.txt").exists());
        redo(&bo, &step, false).unwrap();
        assert_eq!(rev(&bo, "HEAD"), pulled);

        // Changes to a file the pull did touch stop it, until forced.
        fs::write(bo.join("a.txt"), "edited\n").unwrap();
        let err = undo(&bo, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(LOCAL_CHANGES), "{err}");
        assert_eq!(rev(&bo, "HEAD"), pulled);
        assert_eq!(fs::read_to_string(bo.join("a.txt")).unwrap(), "edited\n");
        undo(&bo, &step, true).unwrap();
        assert_eq!(rev(&bo, "HEAD"), base);
        assert_eq!(fs::read_to_string(bo.join("a.txt")).unwrap(), "1\n");

        // A pull with nothing new records nothing.
        git(&bo, &["reset", "-q", "--hard", &pulled]);
        assert_eq!(pull(&bo, PullMode::FfOnly, None).unwrap(), None);
        for d in [server, ana, bo] {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn config_of_a_branch_only() {
        let dir = temp_repo("undo-config");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        for (key, value) in [
            ("branch.Topic.remote", "origin"),
            ("branch.Topic.merge", "refs/heads/Topic"),
            ("branch.Topic.x.remote", "elsewhere"),
            ("branch.Top.remote", "nope"),
            ("branch.Topic.description", "two\nlines"),
        ] {
            git(&dir, &["config", key, value]);
        }
        let keys: Vec<_> = branch_config(&dir, "Topic")
            .unwrap()
            .into_iter()
            .map(|e| (e.key, e.value))
            .collect();
        assert_eq!(
            keys,
            [
                ("branch.Topic.remote".to_owned(), "origin".to_owned()),
                (
                    "branch.Topic.merge".to_owned(),
                    "refs/heads/Topic".to_owned()
                ),
                (
                    "branch.Topic.description".to_owned(),
                    "two\nlines".to_owned()
                ),
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn steps_round_trip_through_json() {
        let step = Step::CreateBranch {
            name: "x".into(),
            id: "abc".into(),
            config: vec![],
            switched_from: Some(Head {
                branch: None,
                id: Some("def".into()),
            }),
        };
        let json = serde_json::to_string(&step).unwrap();
        assert_eq!(
            json,
            r#"{"kind":"createBranch","name":"x","id":"abc","config":[],"switchedFrom":{"branch":null,"id":"def"}}"#
        );
        assert_eq!(serde_json::from_str::<Step>(&json).unwrap(), step);
    }
}
