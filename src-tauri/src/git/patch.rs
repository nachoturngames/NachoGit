//! Commits as patch files, and patch files back into commits or changes.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Serialize;

use super::cli::{self, Access};

/// Writes commit `id` to `dest` as a patch, the way `git format-patch` makes
/// them, so `git am` or [`apply`] can make the same commit elsewhere.
pub fn export(dir: &Path, id: &str, dest: &Path) -> Result<()> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("{id} isn't a commit id");
    }
    let patch = cli::read(
        dir,
        &["format-patch", "-1", "--stdout", "--no-signature", id],
    )?;
    std::fs::write(dest, patch).with_context(|| format!("can't write {}", dest.display()))
}

/// What applying a patch did.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Applied {
    /// It had commits in it, and they were made on top of HEAD.
    Commits,
    /// It was a plain diff, and its changes are now staged.
    Changes,
    /// It was a plain diff, and some of it clashed with the files: those are
    /// left with conflicts to resolve.
    Conflicts,
}

/// Applies the patch at `file`. One made by `git format-patch` becomes the
/// same commits on top of HEAD; if any of it doesn't apply, nothing changes.
/// A plain diff is applied to the files and staged, falling back on a
/// three-way merge, which can leave conflicts.
pub fn apply(dir: &Path, file: &Path) -> Result<Applied> {
    let text = std::fs::read(file).with_context(|| format!("can't read {}", file.display()))?;
    let file = file.to_string_lossy();
    if has_commits(&text) {
        let args = ["am", "--3way", "--quiet", file.as_ref()];
        if let Err(e) = cli::write(dir, &args, None) {
            // Leave nothing half done: am stops and waits otherwise.
            let _ = cli::run(dir, Access::Write, &["am", "--abort"], None, &[128]);
            bail!("the patch doesn't apply here, so nothing changed: {e:#}");
        }
        return Ok(Applied::Commits);
    }
    let args = ["apply", "--3way", "--whitespace=nowarn", file.as_ref()];
    // Exit code 1 with conflicts: the rest went in, and those are left to resolve.
    let out = cli::run(dir, Access::Write, &args, None, &[1]);
    match out {
        Ok(_) if conflicted(dir)? => Ok(Applied::Conflicts),
        Ok(_) => Ok(Applied::Changes),
        Err(e) => Err(e.context("the patch doesn't apply here")),
    }
}

/// Whether some file has a conflict to resolve.
fn conflicted(dir: &Path) -> Result<bool> {
    let out = cli::read(dir, &["diff", "--name-only", "--diff-filter=U"])?;
    Ok(!out.trim_ascii().is_empty())
}

/// Whether a patch is a mailbox of commits, as `git format-patch` writes, and
/// not a bare diff.
fn has_commits(text: &[u8]) -> bool {
    let head = &text[..text.len().min(4096)];
    let head = String::from_utf8_lossy(head);
    let header = head.split("\n\n").next().unwrap_or_default();
    (head.starts_with("From ") || head.starts_with("From:"))
        && header.lines().any(|l| l.starts_with("Subject:"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    #[test]
    fn a_saved_commit_applies_as_the_same_commit_elsewhere() {
        let from = temp_repo("patch-from");
        commit(&from, "a.txt", "one\n", "First", 1);
        commit(&from, "a.txt", "one\ntwo\n", "Add two", 2);
        let id = git(&from, &["rev-parse", "HEAD"]);
        let patch = from.join("../patch-from.patch");
        export(&from, id.trim(), &patch).unwrap();

        let to = temp_repo("patch-to");
        commit(&to, "a.txt", "one\n", "First", 1);
        assert_eq!(apply(&to, &patch).unwrap(), Applied::Commits);
        assert_eq!(
            git(&to, &["log", "-1", "--format=%s %an"]).trim(),
            "Add two Ana"
        );
        assert_eq!(fs::read_to_string(to.join("a.txt")).unwrap(), "one\ntwo\n");
    }

    #[test]
    fn a_patch_that_doesnt_apply_changes_nothing() {
        let from = temp_repo("patch-clash-from");
        commit(&from, "a.txt", "one\n", "First", 1);
        commit(&from, "a.txt", "two\n", "Change", 2);
        let id = git(&from, &["rev-parse", "HEAD"]);
        let patch = from.join("../patch-clash.patch");
        export(&from, id.trim(), &patch).unwrap();

        let to = temp_repo("patch-clash-to");
        commit(&to, "a.txt", "other\n", "Other", 1);
        let head = git(&to, &["rev-parse", "HEAD"]);
        assert!(apply(&to, &patch).is_err());
        assert_eq!(git(&to, &["rev-parse", "HEAD"]), head);
        assert!(!to.join(".git/rebase-apply").exists());
    }

    #[test]
    fn a_plain_diff_is_staged() {
        let dir = temp_repo("patch-diff");
        commit(&dir, "a.txt", "one\n", "First", 1);
        fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        let diff = git(&dir, &["diff"]);
        git(&dir, &["checkout", "--", "a.txt"]);
        let patch = dir.join("../patch-diff.diff");
        fs::write(&patch, format!("{}\n", diff.trim_end())).unwrap();

        assert_eq!(apply(&dir, &patch).unwrap(), Applied::Changes);
        assert_eq!(
            git(&dir, &["diff", "--cached", "--name-only"]).trim(),
            "a.txt"
        );
    }

    #[test]
    fn a_plain_diff_that_clashes_leaves_conflicts() {
        let dir = temp_repo("patch-diff-clash");
        commit(&dir, "a.txt", "one\n", "First", 1);
        fs::write(dir.join("a.txt"), "two\n").unwrap();
        let diff = git(&dir, &["diff"]);
        let patch = dir.join("../patch-diff-clash.diff");
        fs::write(&patch, format!("{}\n", diff.trim_end())).unwrap();
        git(&dir, &["checkout", "--", "a.txt"]);
        commit(&dir, "a.txt", "three\n", "Third", 2);

        assert_eq!(apply(&dir, &patch).unwrap(), Applied::Conflicts);
    }

    #[test]
    fn tells_a_mailbox_from_a_diff() {
        assert!(has_commits(
            b"From 1234 Mon Sep 17 00:00:00 2001\nFrom: A <a@b>\nSubject: [PATCH] x\n\nbody"
        ));
        assert!(!has_commits(b"diff --git a/x b/x\n--- a/x\n+++ b/x\n"));
    }
}
