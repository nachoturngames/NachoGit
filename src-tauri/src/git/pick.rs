//! Copying a commit onto the checked-out branch (cherry-pick) and undoing one
//! with a new commit (revert), through the `git` CLI. One that stops on
//! conflicts is finished, skipped or abandoned through [`merge::resolve`].

use std::path::Path;

use anyhow::{Result, bail};

use super::cli;
use super::merge::{self, OperationKind, Outcome};
use super::status;
use super::undo;

/// Copies commit `id` onto `branch`, which must be the one checked out (None:
/// a detached HEAD).
pub fn cherry_pick(dir: &Path, id: &str, branch: Option<&str>) -> Result<Outcome> {
    run(dir, OperationKind::CherryPick, id, branch)
}

/// Makes a commit on `branch`, which must be the one checked out (None: a
/// detached HEAD), that undoes commit `id`.
pub fn revert(dir: &Path, id: &str, branch: Option<&str>) -> Result<Outcome> {
    run(dir, OperationKind::Revert, id, branch)
}

fn run(dir: &Path, kind: OperationKind, id: &str, branch: Option<&str>) -> Result<Outcome> {
    let id = merge::commit_of(dir, id)?;
    merge::ready(dir)?;
    let mut args = vec![kind.noun()];
    // A merge's changes are the ones it brought into its first parent, which
    // is the branch it was merged into.
    if undo::resolve(dir, &format!("{id}^2"))?.is_some() {
        args.extend(["-m", "1"]);
    }
    args.push(&id);
    ensure_on(dir, branch)?;
    let Err(e) = cli::write_no_editor_untranslated(dir, &args) else {
        return Ok(if kind == OperationKind::Revert {
            Outcome::Reverted
        } else {
            Outcome::Picked
        });
    };
    match merge::stopped(dir, kind)? {
        Some(Outcome::Conflicts { files }) if !files.is_empty() => Ok(Outcome::Conflicts { files }),
        // Stopped with nothing in conflict and nothing to commit: the branch
        // already has these changes. Otherwise a hook or signing refused it.
        Some(_) if nothing_staged(dir)? => {
            cli::write(dir, &[kind.noun(), "--abort"], None)?;
            Ok(Outcome::UpToDate)
        }
        // A revert with nothing to do has cleaned up after itself.
        None if e.to_string().contains("nothing to commit") => Ok(Outcome::UpToDate),
        _ => Err(e),
    }
}

fn nothing_staged(dir: &Path) -> Result<bool> {
    let st = status::read(dir)?;
    Ok(st.staged.is_empty() && st.conflicted.is_empty())
}

/// Fails unless `branch` is still checked out (HEAD is detached, for None):
/// the menu named it. Returns where HEAD is.
///
/// Git acts on whatever is checked out when it runs and can't be told to
/// insist on a branch, so call this last, right before the command.
pub fn ensure_on(dir: &Path, branch: Option<&str>) -> Result<undo::Head> {
    let now = undo::head(dir)?;
    if now.branch.as_deref() != branch {
        bail!(
            "{} is checked out now, not {}. Nothing was changed.",
            now.branch.as_deref().unwrap_or("A single commit"),
            branch.unwrap_or("a single commit")
        );
    }
    Ok(now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::merge::Step as OperationStep;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;
    use std::path::PathBuf;

    fn rev(dir: &Path, r: &str) -> String {
        git(dir, &["rev-parse", r])
    }

    /// main: base → main work; feature: base → feature work on `file`.
    fn diverged(name: &str, file: &str) -> PathBuf {
        let dir = temp_repo(&format!("pick-{name}"));
        commit(&dir, "a.txt", "base\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, file, "feature\n", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "a.txt", "main\n", "main work", 3_000);
        dir
    }

    #[test]
    fn picks_a_commit_and_undoes_it() {
        let dir = diverged("clean", "b.txt");
        let main = rev(&dir, "main");
        let done = undo::cherry_pick(&dir, &rev(&dir, "feature"), Some("main")).unwrap();
        assert_eq!(done.outcome, Outcome::Picked);
        assert_eq!(rev(&dir, "main^"), main);
        assert!(dir.join("b.txt").exists());

        undo::undo(&dir, &done.step.unwrap(), false).unwrap();
        assert_eq!(rev(&dir, "main"), main);
        assert!(!dir.join("b.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_commit_the_branch_already_has_changes_nothing() {
        let dir = diverged("twice", "b.txt");
        let feature = rev(&dir, "feature");
        cherry_pick(&dir, &feature, Some("main")).unwrap();
        let main = rev(&dir, "main");
        assert_eq!(
            cherry_pick(&dir, &feature, Some("main")).unwrap(),
            Outcome::UpToDate
        );
        assert_eq!(rev(&dir, "main"), main);
        assert_eq!(merge::in_progress(&dir).unwrap(), None);

        let picked = rev(&dir, "main");
        assert_eq!(
            revert(&dir, &picked, Some("main")).unwrap(),
            Outcome::Reverted
        );
        assert!(!dir.join("b.txt").exists());
        assert_eq!(
            revert(&dir, &picked, Some("main")).unwrap(),
            Outcome::UpToDate
        );
        assert_eq!(merge::in_progress(&dir).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn finishes_a_pick_that_stopped_on_conflicts() {
        let dir = diverged("conflict", "a.txt");
        let main = rev(&dir, "main");
        let feature = rev(&dir, "feature");
        let stopped = undo::cherry_pick(&dir, &feature, Some("main")).unwrap();
        assert_eq!(
            stopped.outcome,
            Outcome::Conflicts {
                files: vec!["a.txt".into()]
            }
        );
        let op = merge::in_progress(&dir).unwrap().unwrap();
        assert_eq!(op.kind, OperationKind::CherryPick);
        assert_eq!(op.message.as_deref(), Some("feature work"));

        fs::write(dir.join("a.txt"), "both\n").unwrap();
        let done =
            undo::resolve_operation(&dir, OperationKind::CherryPick, OperationStep::Continue)
                .unwrap();
        assert_eq!(done.outcome, Outcome::Picked);
        assert_eq!(rev(&dir, "main^"), main);
        // Without git's "# Conflicts:" note.
        assert_eq!(git(&dir, &["log", "-1", "--format=%B"]), "feature work");
        undo::undo(&dir, &done.step.unwrap(), false).unwrap();
        assert_eq!(rev(&dir, "main"), main);

        // Skipping or aborting leaves the branch where it was.
        for step in [OperationStep::Skip, OperationStep::Abort] {
            cherry_pick(&dir, &feature, Some("main")).unwrap();
            let left = undo::resolve_operation(&dir, OperationKind::CherryPick, step).unwrap();
            assert_eq!(left.step, None);
            assert_eq!(rev(&dir, "main"), main);
            assert_eq!(merge::in_progress(&dir).unwrap(), None);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn finishes_a_revert_that_stopped_on_conflicts() {
        let dir = temp_repo("pick-revert-conflict");
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        commit(&dir, "a.txt", "2\n", "two", 2_000);
        commit(&dir, "a.txt", "3\n", "three", 3_000);
        let head = rev(&dir, "HEAD");
        let stopped = revert(&dir, "HEAD~1", Some("main")).unwrap();
        assert!(matches!(stopped, Outcome::Conflicts { .. }));
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        let done =
            undo::resolve_operation(&dir, OperationKind::Revert, OperationStep::Continue).unwrap();
        assert_eq!(done.outcome, Outcome::Reverted);
        assert_eq!(rev(&dir, "HEAD^"), head);
        assert!(done.step.is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_merge_is_reverted_against_the_branch_it_went_into() {
        let dir = diverged("merge", "b.txt");
        git(&dir, &["merge", "-q", "--no-edit", "feature"]);
        assert_eq!(
            revert(&dir, "HEAD", Some("main")).unwrap(),
            Outcome::Reverted
        );
        assert!(!dir.join("b.txt").exists());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "main\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_with_changes_or_on_another_branch() {
        let dir = diverged("refuse", "b.txt");
        let feature = rev(&dir, "feature");
        let err = undo::cherry_pick(&dir, &feature, Some("other")).unwrap_err();
        assert!(err.to_string().contains("main is checked out now"), "{err}");
        fs::write(dir.join("a.txt"), "dirty\n").unwrap();
        let err = cherry_pick(&dir, &feature, Some("main"))
            .unwrap_err()
            .to_string();
        assert!(err.contains("uncommitted changes"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
