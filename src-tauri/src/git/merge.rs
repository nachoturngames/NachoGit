//! Merging and rebasing branches, and finishing, skipping or abandoning one
//! (or a cherry-pick or revert) that stopped on conflicts. All through the `git` CLI.
//!
//! Both refuse to start with uncommitted changes to tracked files: a merge
//! or rebase that stops halfway mixes its conflicts with them, and aborting
//! it can't tell them apart. Untracked files are left alone; git itself
//! refuses if one would be overwritten.

use std::path::{Path, PathBuf};

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use super::branch;
use super::cli::{self, Access};
use super::rebase;
use super::status::{self, ChangeKind, WorkingStatus};

/// A merge, rebase, cherry-pick or revert that git has stopped in the middle
/// of, usually on conflicts. Whatever started it: NachoGit, a pull, or a terminal.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub kind: OperationKind,
    /// A rebase's branch (`feature`); None for the others, or a rebase of a
    /// detached HEAD.
    pub branch: Option<String>,
    /// The commit message so far, first line only
    /// (`Merge branch 'feature' into main`); for a rebase, the message of the
    /// commit it stopped on.
    pub message: Option<String>,
    /// The commit being merged, replayed, copied or reverted. None for a
    /// rebase that stopped between commits.
    pub commit: Option<String>,
    /// The commit a rebase replays onto; None for the others.
    pub onto: Option<String>,
    /// A rebase's position: the commit it stopped on, counting from 1, and
    /// how many it is replaying.
    pub step: Option<u32>,
    pub total: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum OperationKind {
    Merge,
    Rebase,
    CherryPick,
    Revert,
}

impl OperationKind {
    /// What it's called, which is also the git command for it.
    pub(super) fn noun(self) -> &'static str {
        match self {
            Self::Merge => "merge",
            Self::Rebase => "rebase",
            Self::CherryPick => "cherry-pick",
            Self::Revert => "revert",
        }
    }
}

/// How a merge or rebase, or a step of one, ended.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Outcome {
    /// Nothing to do: the branch already has every commit.
    UpToDate,
    /// The branch moved forward to the other one; no merge commit.
    FastForward,
    /// A merge commit was made.
    Merged,
    /// The branch's commits now sit on top of the other one.
    Rebased,
    /// The commit was copied onto the branch.
    Picked,
    /// A commit undoing the other one was made.
    Reverted,
    /// Abandoned; the branch is back where it was.
    Aborted,
    /// Stopped on conflicts in these files. The operation is still in
    /// progress (see [`in_progress`]).
    Conflicts { files: Vec<String> },
}

/// What to do with an operation that stopped.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Step {
    /// Stage the resolved files and carry on.
    Continue,
    /// Leave out the commit it stopped on. Not for a merge.
    Skip,
    /// Put everything back as it was before the operation started.
    Abort,
}

/// The merge, rebase, cherry-pick or revert stopped in `dir`, if any.
pub fn in_progress(dir: &Path) -> Result<Option<Operation>> {
    in_progress_in(&git_dir(dir)?)
}

/// [`in_progress`], for the worktree whose own git directory is `git_dir`.
pub(super) fn in_progress_in(git_dir: &Path) -> Result<Option<Operation>> {
    // A rebase that stops on a merge conflict has no MERGE_HEAD, but check
    // it first anyway: it's the one to finish.
    for (sub, step, total, message) in [
        ("rebase-merge", "msgnum", "end", "message"),
        ("rebase-apply", "next", "last", "final-commit"),
    ] {
        let state = git_dir.join(sub);
        if !state.is_dir() {
            continue;
        }
        let read = |name: &str| {
            std::fs::read_to_string(state.join(name))
                .ok()
                .map(|s| s.trim().to_owned())
        };
        // `git am` also uses rebase-apply; it leaves an `applying` marker.
        if sub == "rebase-apply" && state.join("applying").exists() {
            continue;
        }
        let branch =
            read("head-name").and_then(|h| h.strip_prefix("refs/heads/").map(str::to_owned));
        let number = |name: &str| read(name).and_then(|n| n.parse().ok());
        return Ok(Some(Operation {
            kind: OperationKind::Rebase,
            branch,
            message: read(message).as_deref().and_then(first_line),
            commit: first_commit(&git_dir.join("REBASE_HEAD")),
            onto: read("onto"),
            step: number(step),
            total: number(total),
        }));
    }
    for (marker, kind) in [
        ("MERGE_HEAD", OperationKind::Merge),
        ("CHERRY_PICK_HEAD", OperationKind::CherryPick),
        ("REVERT_HEAD", OperationKind::Revert),
    ] {
        if !git_dir.join(marker).is_file() {
            continue;
        }
        let message = std::fs::read_to_string(git_dir.join("MERGE_MSG"))
            .ok()
            .as_deref()
            .and_then(first_line);
        return Ok(Some(Operation {
            kind,
            branch: None,
            message,
            commit: first_commit(&git_dir.join(marker)),
            onto: None,
            step: None,
            total: None,
        }));
    }
    Ok(None)
}

fn first_line(text: &str) -> Option<String> {
    let line = text.lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_owned())
}

/// The commit a file such as MERGE_HEAD names; the first, if it names several.
fn first_commit(file: &Path) -> Option<String> {
    first_line(&std::fs::read_to_string(file).ok()?)
}

/// This worktree's own git directory, where git keeps a stopped merge or
/// rebase (a linked worktree has one of its own).
pub(super) fn git_dir(dir: &Path) -> Result<PathBuf> {
    let out = cli::read(dir, &["rev-parse", "--absolute-git-dir"])?;
    let path = String::from_utf8_lossy(&out)
        .trim_end_matches(['\r', '\n'])
        .to_owned();
    Ok(PathBuf::from(path))
}

/// The commit `rev` names, refusing anything git would read as an option.
pub(super) fn commit_of(dir: &Path, rev: &str) -> Result<String> {
    if rev.is_empty() || rev.starts_with('-') {
        bail!("'{rev}' isn't a branch or commit");
    }
    let out = cli::run(
        dir,
        Access::Read,
        &["rev-parse", "--verify", "-q", &format!("{rev}^{{commit}}")],
        None,
        &[1],
    )?;
    let id = String::from_utf8_lossy(&out).trim().to_owned();
    if id.is_empty() {
        bail!("'{rev}' isn't a branch or commit");
    }
    Ok(id)
}

/// A full ref name as git abbreviates it (`refs/heads/x` → `x`, or
/// `heads/x` when a tag is also named `x`), so git's merge message reads
/// "Merge branch 'x'". Anything else is passed through.
fn short_name(dir: &Path, rev: &str) -> Result<String> {
    if !rev.starts_with("refs/") {
        return Ok(rev.to_owned());
    }
    // A pattern also matches refs below it, so look for this one.
    let out = cli::read(
        dir,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(refname:short)",
            rev,
        ],
    )?;
    let text = String::from_utf8_lossy(&out);
    Ok(text
        .lines()
        .filter_map(|line| line.split_once('\0'))
        .find(|(full, _)| *full == rev)
        .map_or_else(|| rev.to_owned(), |(_, short)| short.to_owned()))
}

fn require_local(dir: &Path, name: &str) -> Result<()> {
    if name.starts_with('-') || !branch::local_exists(dir, name)? {
        bail!("there's no local branch named '{name}'");
    }
    Ok(())
}

/// Checks that nothing is in the way of starting a merge or rebase, and
/// returns the status it read.
pub(super) fn ready(dir: &Path) -> Result<WorkingStatus> {
    let st = status::read(dir)?;
    if let Some(op) = &st.operation {
        bail!(
            "A {} is already in progress. Finish or abort it first.",
            op.kind.noun()
        );
    }
    let tracked_changes = !st.staged.is_empty()
        || !st.conflicted.is_empty()
        || st
            .unstaged
            .iter()
            .any(|e| e.status != ChangeKind::Untracked);
    if tracked_changes {
        bail!("You have uncommitted changes. Commit or stash them first, then try again.");
    }
    Ok(st)
}

fn branch_tip(dir: &Path, name: &str) -> Result<String> {
    commit_of(dir, &format!("refs/heads/{name}"))
}

/// The conflicted files, once a command has stopped. None when git isn't
/// in the middle of `kind`, so the failure was something else.
pub(super) fn stopped(dir: &Path, kind: OperationKind) -> Result<Option<Outcome>> {
    let st = status::read(dir)?;
    if st.operation.as_ref().map(|op| op.kind) != Some(kind) {
        return Ok(None);
    }
    Ok(Some(Outcome::Conflicts {
        files: st.conflicted.into_iter().map(|e| e.path).collect(),
    }))
}

/// Merges `source` (any branch, tag or commit; best given as a full ref
/// name so git's message names it) into the local branch `into`, checking
/// `into` out first if it isn't already. Fast-forwards when it can unless
/// `no_ff`, which always makes a merge commit.
pub fn merge(dir: &Path, source: &str, into: &str, no_ff: bool) -> Result<Outcome> {
    let source_id = commit_of(dir, source)?;
    require_local(dir, into)?;
    let st = ready(dir)?;
    if st.head_branch.as_deref() != Some(into) {
        cli::write(dir, &["switch", "--no-guess", into], None)?;
    }
    let before = branch_tip(dir, into)?;
    let ff = if no_ff { "--no-ff" } else { "--ff" };
    let name = short_name(dir, source)?;
    // --no-edit: git would only open an editor on a terminal, but say so.
    if let Err(e) = cli::write(dir, &["merge", "--no-edit", ff, &name], None) {
        return match stopped(dir, OperationKind::Merge)? {
            Some(conflicts) => Ok(conflicts),
            None => Err(e),
        };
    }
    let after = branch_tip(dir, into)?;
    Ok(if after == before {
        Outcome::UpToDate
    } else if after == source_id {
        Outcome::FastForward
    } else {
        Outcome::Merged
    })
}

/// Rebases the local branch `branch` onto `onto` (any branch, tag or
/// commit), leaving `branch` checked out.
pub fn rebase(dir: &Path, branch: &str, onto: &str) -> Result<Outcome> {
    require_local(dir, branch)?;
    commit_of(dir, onto)?;
    ready(dir)?;
    let before = branch_tip(dir, branch)?;
    // `branch` as a short name: given `refs/heads/x`, git would rebase a
    // detached HEAD and leave the branch where it was.
    if let Err(e) = cli::write_no_editor(dir, &["rebase", onto, branch]) {
        return match stopped(dir, OperationKind::Rebase)? {
            Some(conflicts) => Ok(conflicts),
            None => Err(e),
        };
    }
    let after = branch_tip(dir, branch)?;
    Ok(if after == before {
        Outcome::UpToDate
    } else {
        Outcome::Rebased
    })
}

/// Continues, skips a commit of, or aborts the stopped operation, which
/// must be a `kind`: the one the user was shown.
pub fn resolve(dir: &Path, kind: OperationKind, step: Step) -> Result<Outcome> {
    let st = status::read(dir)?;
    match st.operation.as_ref().map(|op| op.kind) {
        Some(k) if k == kind => {}
        Some(k) => bail!(
            "A {} is in progress now, not a {}. Refresh and try again.",
            k.noun(),
            kind.noun()
        ),
        None => bail!("There's no {} in progress anymore.", kind.noun()),
    }
    match (kind, step) {
        (_, Step::Abort) => {
            let result = cli::write(dir, &[kind.noun(), "--abort"], None);
            rebase::clean_up(dir);
            result?;
            Ok(Outcome::Aborted)
        }
        (OperationKind::Merge, Step::Skip) => bail!("a merge has no commit to skip"),
        (OperationKind::Rebase, Step::Skip) => run_rebase_step(dir, &["rebase", "--skip"]),
        (OperationKind::Merge, Step::Continue) => {
            stage_resolved(dir, &st)?;
            // The message git prepared in MERGE_MSG, without an editor.
            // Strip its "# Conflicts:" comment lines as the editor would:
            // with --no-edit git keeps them in the commit message.
            cli::write(dir, &["commit", "--no-edit", "--cleanup=strip"], None)?;
            Ok(Outcome::Merged)
        }
        (OperationKind::Rebase, Step::Continue) => {
            stage_resolved(dir, &st)?;
            run_rebase_step(dir, &["rebase", "--continue"])
        }
        (OperationKind::CherryPick | OperationKind::Revert, Step::Skip) => {
            run_pick_step(dir, kind, "--skip")
        }
        (OperationKind::CherryPick | OperationKind::Revert, Step::Continue) => {
            stage_resolved(dir, &st)?;
            run_pick_step(dir, kind, "--continue")
        }
    }
}

/// Runs a rebase command that replays commits, which may stop again.
fn run_rebase_step(dir: &Path, args: &[&str]) -> Result<Outcome> {
    // An interactive rebase NachoGit started still has messages to put in.
    let result = match rebase::message_editor(dir) {
        Some(editor) => cli::write_rebase(dir, args, &editor, None),
        None => cli::write_no_editor(dir, args),
    };
    rebase::clean_up(dir);
    match result {
        Ok(_) => Ok(Outcome::Rebased),
        Err(e) => match stopped(dir, OperationKind::Rebase)? {
            // Still going but nothing in conflict: git's message says why
            // (often that the resolved commit is now empty, so skip it).
            Some(Outcome::Conflicts { files }) if !files.is_empty() => {
                Ok(Outcome::Conflicts { files })
            }
            _ => Err(e),
        },
    }
}

/// Carries on a cherry-pick or revert. One started in a terminal may have
/// more commits to go, and stop again.
fn run_pick_step(dir: &Path, kind: OperationKind, flag: &str) -> Result<Outcome> {
    match cli::write_no_editor(dir, &[kind.noun(), flag]) {
        Ok(_) if kind == OperationKind::Revert => Ok(Outcome::Reverted),
        Ok(_) => Ok(Outcome::Picked),
        Err(e) => match stopped(dir, kind)? {
            Some(Outcome::Conflicts { files }) if !files.is_empty() => {
                Ok(Outcome::Conflicts { files })
            }
            _ => Err(e),
        },
    }
}

/// Stages the files that were in conflict, once none of them still has
/// conflict markers. Resolving in an editor doesn't tell git; this does.
fn stage_resolved(dir: &Path, st: &WorkingStatus) -> Result<()> {
    let files: Vec<&str> = st.conflicted.iter().map(|e| e.path.as_str()).collect();
    if files.is_empty() {
        return Ok(());
    }
    let marked: Vec<&str> = files
        .iter()
        .copied()
        .filter(|f| has_conflict_markers(&dir.join(f)))
        .collect();
    if !marked.is_empty() {
        bail!(
            "These files still have conflict markers (<<<<<<< and >>>>>>>). Resolve them, \
             then continue. If the markers are meant to be there, stage the files in \
             Working changes first.\n\n{}",
            marked.join("\n")
        );
    }
    for batch in cli::path_batches(&files) {
        let mut args = vec!["add", "-A", "--"];
        args.extend_from_slice(batch);
        cli::write(dir, &args, None)?;
    }
    Ok(())
}

/// Whether a file has lines git writes around a conflict. A file that's
/// gone or binary has none.
fn has_conflict_markers(path: &Path) -> bool {
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    if bytes[..bytes.len().min(8000)].contains(&0) {
        return false;
    }
    let text = String::from_utf8_lossy(&bytes);
    let marker = |m: &str| {
        text.lines().any(|l| {
            l.strip_prefix(m)
                .is_some_and(|r| r.is_empty() || r.starts_with(' '))
        })
    };
    marker("<<<<<<<") && marker(">>>>>>>")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    fn tip(dir: &Path, rev: &str) -> String {
        git(dir, &["rev-parse", rev])
    }

    fn parents(dir: &Path, rev: &str) -> usize {
        git(dir, &["rev-list", "--parents", "-n", "1", rev])
            .split(' ')
            .count()
            - 1
    }

    fn current(dir: &Path) -> String {
        git(dir, &["branch", "--show-current"])
    }

    /// main: base → main work; feature: base → feature work, touching
    /// `file` with `contents`.
    fn diverged(name: &str, file: &str, contents: &str) -> PathBuf {
        let dir = temp_repo(name);
        commit(&dir, "a.txt", "base\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, file, contents, "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "a.txt", "main\n", "main work", 3_000);
        dir
    }

    #[test]
    fn fast_forward() {
        let dir = temp_repo("merge-ff");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "b.txt", "b\n", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);

        let out = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert_eq!(out, Outcome::FastForward);
        assert_eq!(tip(&dir, "main"), tip(&dir, "feature"));
        // Again: nothing left to merge.
        let out = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert_eq!(out, Outcome::UpToDate);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn no_ff_makes_a_merge_commit_even_when_it_could_fast_forward() {
        let dir = temp_repo("merge-no-ff");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "b.txt", "b\n", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);

        let out = merge(&dir, "refs/heads/feature", "main", true).unwrap();
        assert_eq!(out, Outcome::Merged);
        assert_eq!(parents(&dir, "main"), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clean_merge_into_another_branch_checks_it_out() {
        let dir = diverged("merge-clean", "b.txt", "b\n");
        git(&dir, &["switch", "-q", "feature"]);

        let out = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert_eq!(out, Outcome::Merged);
        assert_eq!(current(&dir), "main");
        assert_eq!(parents(&dir, "main"), 2);
        assert_eq!(
            git(&dir, &["log", "-1", "--format=%s", "main"]),
            "Merge branch 'feature'"
        );
        assert!(in_progress(&dir).unwrap().is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_conflict_then_continue() {
        let dir = diverged("merge-conflict", "a.txt", "feature\n");

        let out = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert_eq!(
            out,
            Outcome::Conflicts {
                files: vec!["a.txt".into()]
            }
        );
        let op = in_progress(&dir).unwrap().unwrap();
        assert_eq!(op.kind, OperationKind::Merge);
        assert_eq!(op.message.as_deref(), Some("Merge branch 'feature'"));
        assert_eq!(op.commit, Some(tip(&dir, "feature")));
        let st = status::read(&dir).unwrap();
        assert_eq!(st.operation, Some(op));

        // Another merge or rebase can't start meanwhile.
        let err = rebase(&dir, "feature", "main").unwrap_err().to_string();
        assert!(err.contains("already in progress"), "{err}");

        // Markers still there: refused, nothing staged.
        let err = resolve(&dir, OperationKind::Merge, Step::Continue)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("conflict markers") && err.contains("a.txt"),
            "{err}"
        );
        assert_eq!(status::read(&dir).unwrap().conflicted.len(), 1);
        // The wrong kind is refused too.
        assert!(resolve(&dir, OperationKind::Rebase, Step::Continue).is_err());

        fs::write(dir.join("a.txt"), "both\n").unwrap();
        let out = resolve(&dir, OperationKind::Merge, Step::Continue).unwrap();
        assert_eq!(out, Outcome::Merged);
        assert!(in_progress(&dir).unwrap().is_none());
        assert_eq!(parents(&dir, "main"), 2);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "both\n");
        assert!(status::read(&dir).unwrap().is_clean());
        // Git's "# Conflicts:" note isn't left in the message.
        assert_eq!(
            git(&dir, &["log", "-1", "--format=%B", "main"]).trim(),
            "Merge branch 'feature'"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_abort_puts_everything_back() {
        let dir = diverged("merge-abort", "a.txt", "feature\n");
        let before = tip(&dir, "main");

        let out = merge(&dir, "refs/heads/feature", "main", false).unwrap();
        assert!(matches!(out, Outcome::Conflicts { .. }), "{out:?}");
        let out = resolve(&dir, OperationKind::Merge, Step::Abort).unwrap();
        assert_eq!(out, Outcome::Aborted);
        assert!(in_progress(&dir).unwrap().is_none());
        assert_eq!(tip(&dir, "main"), before);
        assert!(status::read(&dir).unwrap().is_clean());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "main\n");
        // Nothing left to abort.
        let err = resolve(&dir, OperationKind::Merge, Step::Abort)
            .unwrap_err()
            .to_string();
        assert!(err.contains("no merge in progress"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn uncommitted_changes_are_refused() {
        let dir = diverged("merge-dirty", "b.txt", "b\n");
        let before = tip(&dir, "main");
        fs::write(dir.join("a.txt"), "edited\n").unwrap();

        let err = merge(&dir, "refs/heads/feature", "main", false)
            .unwrap_err()
            .to_string();
        assert!(err.contains("uncommitted changes"), "{err}");
        let err = rebase(&dir, "feature", "main").unwrap_err().to_string();
        assert!(err.contains("uncommitted changes"), "{err}");
        assert_eq!(tip(&dir, "main"), before);
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "edited\n");

        // An untracked file doesn't count.
        git(&dir, &["checkout", "--", "a.txt"]);
        fs::write(dir.join("notes.txt"), "n\n").unwrap();
        assert_eq!(
            merge(&dir, "refs/heads/feature", "main", false).unwrap(),
            Outcome::Merged
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bad_names_are_refused() {
        let dir = diverged("merge-names", "b.txt", "b\n");
        assert!(merge(&dir, "--help", "main", false).is_err());
        assert!(merge(&dir, "refs/heads/feature", "-x", false).is_err());
        assert!(merge(&dir, "refs/heads/feature", "missing", false).is_err());
        assert!(merge(&dir, "nope", "main", false).is_err());
        assert!(rebase(&dir, "refs/heads/feature", "main").is_err());
        assert!(rebase(&dir, "feature", "--root").is_err());
        // A tag named like the branch: the branch is merged, by an
        // unambiguous name.
        git(&dir, &["tag", "feature", "main~1"]);
        assert_eq!(
            short_name(&dir, "refs/heads/feature").unwrap(),
            "heads/feature"
        );
        assert_eq!(
            merge(&dir, "refs/heads/feature", "main", false).unwrap(),
            Outcome::Merged
        );
        assert_eq!(tip(&dir, "main^2"), tip(&dir, "refs/heads/feature"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rebase_onto_another_branch() {
        let dir = diverged("rebase-clean", "b.txt", "b\n");
        let main = tip(&dir, "main");

        let out = rebase(&dir, "feature", "refs/heads/main").unwrap();
        assert_eq!(out, Outcome::Rebased);
        assert_eq!(current(&dir), "feature");
        assert_eq!(tip(&dir, "feature~1"), main);
        assert_eq!(parents(&dir, "feature"), 1);
        // Again: already on top.
        let out = rebase(&dir, "feature", "refs/heads/main").unwrap();
        assert_eq!(out, Outcome::UpToDate);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rebase_conflict_then_continue_and_abort() {
        let dir = diverged("rebase-conflict", "a.txt", "feature\n");
        let main = tip(&dir, "main");
        let feature = tip(&dir, "feature");

        let out = rebase(&dir, "feature", "refs/heads/main").unwrap();
        assert_eq!(
            out,
            Outcome::Conflicts {
                files: vec!["a.txt".into()]
            }
        );
        let op = in_progress(&dir).unwrap().unwrap();
        assert_eq!(op.kind, OperationKind::Rebase);
        assert_eq!(op.branch.as_deref(), Some("feature"));
        assert_eq!((op.step, op.total), (Some(1), Some(1)));
        assert_eq!(op.message.as_deref(), Some("feature work"));
        assert_eq!(
            (op.commit, op.onto),
            (Some(feature.clone()), Some(main.clone()))
        );

        // Abort: the branch is where it was.
        assert_eq!(
            resolve(&dir, OperationKind::Rebase, Step::Abort).unwrap(),
            Outcome::Aborted
        );
        assert!(in_progress(&dir).unwrap().is_none());
        assert_eq!(tip(&dir, "feature"), feature);
        assert_eq!(current(&dir), "feature");

        // Again, and this time resolve and continue. The editor git would
        // open for the message is skipped.
        assert!(matches!(
            rebase(&dir, "feature", "refs/heads/main").unwrap(),
            Outcome::Conflicts { .. }
        ));
        fs::write(dir.join("a.txt"), "both\n").unwrap();
        let out = resolve(&dir, OperationKind::Rebase, Step::Continue).unwrap();
        assert_eq!(out, Outcome::Rebased);
        assert!(in_progress(&dir).unwrap().is_none());
        assert_eq!(current(&dir), "feature");
        assert_eq!(tip(&dir, "feature~1"), main);
        assert_eq!(
            git(&dir, &["log", "-1", "--format=%s", "feature"]),
            "feature work"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rebase_skip_drops_the_stopped_commit() {
        let dir = diverged("rebase-skip", "a.txt", "feature\n");
        let main = tip(&dir, "main");
        assert!(matches!(
            rebase(&dir, "feature", "refs/heads/main").unwrap(),
            Outcome::Conflicts { .. }
        ));
        assert!(resolve(&dir, OperationKind::Merge, Step::Skip).is_err());
        let out = resolve(&dir, OperationKind::Rebase, Step::Skip).unwrap();
        assert_eq!(out, Outcome::Rebased);
        assert_eq!(tip(&dir, "feature"), main);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn markers_are_only_whole_lines() {
        let dir = temp_repo("merge-markers");
        let file = dir.join("f.txt");
        fs::write(
            &file,
            "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n",
        )
        .unwrap();
        assert!(has_conflict_markers(&file));
        fs::write(&file, "a <<<<<<< b\nc >>>>>>> d\n").unwrap();
        assert!(!has_conflict_markers(&file));
        fs::write(&file, "<<<<<<<<<<\n>>>>>>>>>>\n").unwrap();
        assert!(!has_conflict_markers(&file));
        fs::write(&file, b"<<<<<<< x\n\0\n>>>>>>> y\n").unwrap();
        assert!(!has_conflict_markers(&file));
        assert!(!has_conflict_markers(&dir.join("missing.txt")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_rebase_by_applying_names_its_commit() {
        let dir = temp_repo("merge-rebase-apply");
        commit(&dir, "f.txt", "a\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "topic"]);
        commit(&dir, "f.txt", "topic\n", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.txt", "main\n", "main work", 3_000);
        git(&dir, &["switch", "-q", "topic"]);
        assert!(cli::write(&dir, &["rebase", "--apply", "main"], None).is_err());
        let op = in_progress(&dir).unwrap().unwrap();
        assert_eq!(op.message.as_deref(), Some("feature work"));
        let _ = fs::remove_dir_all(&dir);
    }
}
