//! Worktrees: more than one checkout of the same repository, each in its own
//! folder with its own branch. Listing, adding, removing, locking and
//! pruning them, all through the `git` CLI.

use std::path::{Path, PathBuf};

use anyhow::{Result, bail};
use serde::Serialize;

use super::branch;
use super::cli;
use super::clone;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    /// Absolute path of the worktree's folder, as git records it.
    pub path: String,
    /// The commit checked out there; None in a bare repository or before
    /// the first commit.
    pub head: Option<String>,
    /// Short name of the branch checked out there; None when detached.
    pub branch: Option<String>,
    /// The repository's original checkout, which can't be removed.
    pub main: bool,
    /// A bare repository's entry, which has no files checked out.
    pub bare: bool,
    /// Whether this is the worktree the list was read from.
    pub current: bool,
    /// The reason it was locked with, which may be empty; None when unlocked.
    pub locked: Option<String>,
    /// Why git would prune it, usually that its folder is gone; None when
    /// it's fine.
    pub prunable: Option<String>,
}

/// Every worktree of the repository `dir` is in, the main one first.
pub fn list(dir: &Path) -> Result<Vec<WorktreeInfo>> {
    let out = cli::read(dir, &["worktree", "list", "--porcelain", "-z"])?;
    Ok(parse(&out, dir))
}

/// Reads `git worktree list --porcelain -z`: NUL-terminated `key value`
/// fields, with an empty field closing each worktree.
fn parse(out: &[u8], here: &Path) -> Vec<WorktreeInfo> {
    let here = canonical(here);
    let mut list = Vec::new();
    let mut current: Option<WorktreeInfo> = None;
    for field in out.split(|&b| b == 0) {
        let field = String::from_utf8_lossy(field);
        if field.is_empty() {
            list.extend(current.take());
            continue;
        }
        let (key, value) = field.split_once(' ').unwrap_or((&field, ""));
        if key == "worktree" {
            list.extend(current.take());
            current = Some(WorktreeInfo {
                path: value.to_owned(),
                head: None,
                branch: None,
                main: list.is_empty(),
                bare: false,
                current: canonical(Path::new(value)) == here,
                locked: None,
                prunable: None,
            });
            continue;
        }
        let Some(wt) = current.as_mut() else {
            continue;
        };
        match key {
            // All zeros before the first commit.
            "HEAD" if value.bytes().any(|b| b != b'0') => wt.head = Some(value.to_owned()),
            "branch" => {
                wt.branch = Some(
                    value
                        .strip_prefix("refs/heads/")
                        .unwrap_or(value)
                        .to_owned(),
                );
            }
            "bare" => wt.bare = true,
            "locked" => wt.locked = Some(value.to_owned()),
            "prunable" => wt.prunable = Some(value.to_owned()),
            _ => {}
        }
    }
    list.extend(current);
    list
}

/// `path` with symlinks resolved, or as given if it can't be (a missing folder).
pub(super) fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_owned())
}

/// Adds a worktree in a new folder `name` inside `parent` (or that folder,
/// if it's empty) and returns its path.
///
/// With `create`, a new branch `branch` is made there, starting at `start`
/// (HEAD when None); if `start` is a remote branch, the new one tracks it,
/// following branch.autoSetupMerge as in a terminal. Otherwise the existing
/// local branch `branch` is checked out there, which git refuses if another
/// worktree has it.
pub fn add(
    dir: &Path,
    parent: &Path,
    name: &str,
    branch: &str,
    create: bool,
    start: Option<&str>,
) -> Result<PathBuf> {
    let (dest, _) = clone::check_target(parent, name)?;
    let dest_arg = dest.to_string_lossy();
    if create {
        branch::validate_name(dir, branch)?;
        if branch::local_exists(dir, branch)? {
            bail!("a branch named '{branch}' already exists");
        }
        let start = start.unwrap_or("HEAD");
        verify_commit(dir, start)?;
        run_add(
            dir,
            &dest,
            &[
                "worktree", "add", "-q", "-b", branch, "--", &dest_arg, start,
            ],
        )?;
    } else {
        if start.is_some() {
            bail!("an existing branch is checked out where it is; there's no start point to pick");
        }
        if branch.starts_with('-') || !branch::local_exists(dir, branch)? {
            bail!("there's no local branch named '{branch}'");
        }
        run_add(
            dir,
            &dest,
            &["worktree", "add", "-q", "--", &dest_arg, branch],
        )?;
    }
    Ok(dest)
}

/// Runs `git worktree add`. A post-checkout hook runs last, and git keeps the
/// worktree when it fails; the error then says the worktree is there, so the
/// user doesn't take it for nothing having happened.
fn run_add(dir: &Path, dest: &Path, args: &[&str]) -> Result<()> {
    let Err(e) = cli::write(dir, args, None) else {
        return Ok(());
    };
    let dest = canonical(dest);
    let made = list(dir)
        .map(|all| all.iter().any(|w| canonical(Path::new(&w.path)) == dest))
        .unwrap_or(false);
    if made {
        bail!(
            "the worktree was made at {}, but something after it failed: {e:#}",
            dest.display()
        );
    }
    Err(e)
}

/// Fails unless `rev` names a commit.
fn verify_commit(dir: &Path, rev: &str) -> Result<()> {
    // A leading '-' would be read as an option.
    let out = if rev.starts_with('-') {
        Vec::new()
    } else {
        cli::run(
            dir,
            cli::Access::Read,
            &["rev-parse", "-q", "--verify", &format!("{rev}^{{commit}}")],
            None,
            &[1],
        )?
    };
    if out.is_empty() {
        bail!("'{rev}' isn't a commit");
    }
    Ok(())
}

/// The listed worktree at `path`, checked to be one git knows about, so
/// nothing else is ever handed to `git worktree`.
fn find(dir: &Path, path: &str) -> Result<WorktreeInfo> {
    let wanted = canonical(Path::new(path));
    list(dir)?
        .into_iter()
        .find(|wt| wt.path == path || canonical(Path::new(&wt.path)) == wanted)
        .ok_or_else(|| anyhow::anyhow!("{path} isn't one of this repository's worktrees"))
}

/// Removes a linked worktree's folder and git's record of it. Its branch
/// stays. Without `force`, git refuses when the folder has uncommitted
/// changes or untracked files, and its message says so; the UI then offers
/// to force it.
pub fn remove(dir: &Path, path: &str, force: bool) -> Result<()> {
    let wt = find(dir, path)?;
    if wt.main {
        bail!("the main worktree can't be removed");
    }
    if wt.current {
        bail!("this worktree is the one open here; open another one to remove it");
    }
    if wt.locked.is_some() {
        bail!("{} is locked; unlock it first", wt.path);
    }
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", &wt.path]);
    cli::write(dir, &args, None)?;
    Ok(())
}

/// Locks a linked worktree so git won't prune or remove it, as for one on a
/// drive that isn't always mounted. An empty `reason` gives none.
pub fn lock(dir: &Path, path: &str, reason: &str) -> Result<()> {
    let wt = find(dir, path)?;
    if wt.main {
        bail!("the main worktree can't be locked");
    }
    let reason = reason.trim();
    let mut args = vec!["worktree", "lock"];
    if !reason.is_empty() {
        args.extend(["--reason", reason]);
    }
    args.extend(["--", &wt.path]);
    cli::write(dir, &args, None)?;
    Ok(())
}

pub fn unlock(dir: &Path, path: &str) -> Result<()> {
    let wt = find(dir, path)?;
    cli::write(dir, &["worktree", "unlock", "--", &wt.path], None)?;
    Ok(())
}

/// Forgets worktrees whose folders are gone. Locked ones are kept.
pub fn prune(dir: &Path) -> Result<()> {
    cli::write(dir, &["worktree", "prune"], None)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    /// A fresh, empty folder next to the test repository to add worktrees in.
    fn parent_for(dir: &Path) -> PathBuf {
        let parent = dir.with_file_name(format!(
            "{}-worktrees",
            dir.file_name().unwrap().to_string_lossy()
        ));
        let _ = fs::remove_dir_all(&parent);
        fs::create_dir_all(&parent).unwrap();
        parent
    }

    fn cleanup(dir: &Path, parent: &Path) {
        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(parent);
    }

    #[test]
    fn parses_every_kind_of_entry() {
        let out = b"worktree /r\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0\
worktree /w1\0HEAD 2222222222222222222222222222222222222222\0detached\0locked\0\0\
worktree /w 2\0HEAD 0000000000000000000000000000000000000000\0branch refs/heads/feature/x\0locked on usb\0prunable gitdir file points to non-existent location\0\0";
        let list = parse(out, Path::new("/w1"));
        assert_eq!(list.len(), 3);
        assert!(list[0].main && !list[0].current);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert_eq!(list[1].path, "/w1");
        assert!(!list[1].main && list[1].current);
        assert_eq!(list[1].branch, None);
        assert_eq!(list[1].locked.as_deref(), Some(""));
        // A space in the path, an unborn branch, a reason to lock and to prune.
        assert_eq!(list[2].path, "/w 2");
        assert_eq!(list[2].head, None);
        assert_eq!(list[2].branch.as_deref(), Some("feature/x"));
        assert_eq!(list[2].locked.as_deref(), Some("on usb"));
        assert!(
            list[2]
                .prunable
                .as_deref()
                .unwrap()
                .contains("non-existent")
        );
    }

    #[test]
    fn parses_a_bare_main_entry() {
        let out = b"worktree /r.git\0bare\0\0worktree /w\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0";
        let list = parse(out, Path::new("/w"));
        assert!(list[0].main && list[0].bare && list[0].head.is_none());
        assert!(list[1].current);
    }

    #[test]
    fn add_list_lock_and_remove() {
        let dir = temp_repo("worktree-cycle");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        git(&dir, &["branch", "existing"]);
        let parent = parent_for(&dir);

        // A new branch at HEAD, and an existing branch.
        let one = add(&dir, &parent, "one", "topic", true, None).unwrap();
        let two = add(&dir, &parent, "two", "existing", false, None).unwrap();
        assert!(one.join("a.txt").is_file());

        let list = list(&dir).unwrap();
        assert_eq!(list.len(), 3);
        assert!(list[0].main && list[0].current);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        let found = |p: &Path| {
            list.iter()
                .find(|w| canonical(Path::new(&w.path)) == canonical(p))
                .unwrap()
        };
        assert_eq!(found(&one).branch.as_deref(), Some("topic"));
        assert_eq!(found(&two).branch.as_deref(), Some("existing"));
        assert_eq!(found(&one).head, list[0].head);

        // Read from a linked worktree, that one is current and the main one isn't.
        let from_one = super::list(&one).unwrap();
        assert!(!from_one[0].current);
        assert!(
            from_one
                .iter()
                .any(|w| w.current && w.branch.as_deref() == Some("topic"))
        );

        // The snapshot carries the list.
        assert_eq!(repo::load(&dir).unwrap().worktrees.len(), 3);

        // Locked worktrees can't be removed until unlocked.
        let one_path = found(&one).path.clone();
        lock(&dir, &one_path, " on a USB drive ").unwrap();
        let locked = super::list(&dir).unwrap();
        let entry = locked.iter().find(|w| w.path == one_path).unwrap();
        assert_eq!(entry.locked.as_deref(), Some("on a USB drive"));
        assert!(
            remove(&dir, &one_path, false)
                .unwrap_err()
                .to_string()
                .contains("locked")
        );
        unlock(&dir, &one_path).unwrap();

        // Uncommitted changes stop a removal unless forced.
        fs::write(one.join("a.txt"), "changed\n").unwrap();
        let err = remove(&dir, &one_path, false).unwrap_err().to_string();
        assert!(err.contains("modified") || err.contains("--force"), "{err}");
        assert!(one.exists());
        remove(&dir, &one_path, true).unwrap();
        assert!(!one.exists());
        // The branch stays.
        assert!(branch::local_exists(&dir, "topic").unwrap());
        assert_eq!(super::list(&dir).unwrap().len(), 2);

        cleanup(&dir, &parent);
        let _ = fs::remove_dir_all(&two);
    }

    #[test]
    fn add_starts_a_new_branch_at_a_commit_or_remote_branch() {
        let dir = temp_repo("worktree-start");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let first = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "2\n", "second", 2_000);
        // A remote-tracking branch, without a remote to fetch from.
        git(
            &dir,
            &["remote", "add", "origin", "https://example.com/r.git"],
        );
        git(&dir, &["update-ref", "refs/remotes/origin/feature", &first]);
        let parent = parent_for(&dir);

        let at = add(&dir, &parent, "at-first", "old", true, Some(&first)).unwrap();
        assert_eq!(git(&at, &["rev-parse", "HEAD"]), first);
        assert_eq!(git(&at, &["branch", "--show-current"]), "old");

        let tracking = add(
            &dir,
            &parent,
            "feature",
            "feature",
            true,
            Some("origin/feature"),
        )
        .unwrap();
        assert_eq!(git(&tracking, &["rev-parse", "HEAD"]), first);
        assert_eq!(
            git(&tracking, &["rev-parse", "--abbrev-ref", "@{upstream}"]),
            "origin/feature"
        );
        cleanup(&dir, &parent);
    }

    #[cfg(unix)]
    #[test]
    fn add_says_when_the_worktree_was_made_but_a_hook_failed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_repo("worktree-hook");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let hook = dir.join(".git/hooks/post-checkout");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\necho hook says no >&2\nexit 1\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let parent = parent_for(&dir);

        let err = add(&dir, &parent, "hooked", "hooked", true, None)
            .unwrap_err()
            .to_string();
        assert!(err.contains("the worktree was made at"), "{err}");
        assert!(err.contains("hook says no"), "{err}");
        assert!(
            list(&dir)
                .unwrap()
                .iter()
                .any(|w| w.path.ends_with("hooked"))
        );
        cleanup(&dir, &parent);
    }

    #[test]
    fn add_refuses_bad_input() {
        let dir = temp_repo("worktree-refuse");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let parent = parent_for(&dir);
        fs::create_dir_all(parent.join("full")).unwrap();
        fs::write(parent.join("full").join("x"), "x").unwrap();

        let err = |r: Result<PathBuf>| r.unwrap_err().to_string();
        assert!(err(add(&dir, &parent, "full", "new", true, None)).contains("already exists"));
        assert!(err(add(&dir, &parent, "a/b", "new", true, None)).contains("folder name"));
        assert!(err(add(&dir, &parent, "x", "main", true, None)).contains("already exists"));
        assert!(err(add(&dir, &parent, "x", "-f", true, None)).contains("'-'"));
        assert!(err(add(&dir, &parent, "x", "new", true, Some("nope"))).contains("isn't a commit"));
        assert!(err(add(&dir, &parent, "x", "missing", false, None)).contains("no local branch"));
        // main is checked out here already, and git says so.
        let e = err(add(&dir, &parent, "x", "main", false, None));
        assert!(e.contains("worktree") || e.contains("checked out"), "{e}");
        // Nothing was left behind by the refusals.
        assert!(!parent.join("x").exists());
        cleanup(&dir, &parent);
    }

    #[test]
    fn refuses_to_remove_the_main_or_current_worktree_or_a_stranger() {
        let dir = temp_repo("worktree-protect");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let parent = parent_for(&dir);
        let one = add(&dir, &parent, "one", "topic", true, None).unwrap();
        let main_path = list(&dir).unwrap()[0].path.clone();
        let one_path = canonical(&one).display().to_string();

        let err = |r: Result<()>| r.unwrap_err().to_string();
        assert!(err(remove(&dir, &main_path, true)).contains("main worktree"));
        assert!(err(remove(&one, &one_path, true)).contains("open here"));
        assert!(err(remove(&dir, "/not/a/worktree", true)).contains("isn't one of"));
        assert!(err(lock(&dir, &main_path, "")).contains("main worktree"));
        cleanup(&dir, &parent);
    }

    #[test]
    fn prune_forgets_worktrees_whose_folder_is_gone() {
        let dir = temp_repo("worktree-prune");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let parent = parent_for(&dir);
        let gone = add(&dir, &parent, "gone", "gone", true, None).unwrap();
        fs::remove_dir_all(&gone).unwrap();

        let before = list(&dir).unwrap();
        assert!(before[1].prunable.is_some());
        prune(&dir).unwrap();
        assert_eq!(list(&dir).unwrap().len(), 1);
        cleanup(&dir, &parent);
    }
}
