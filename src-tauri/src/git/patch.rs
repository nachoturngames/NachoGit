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
    // format-patch leaves merges out, and would save the commit before instead.
    let parents = cli::read(dir, &["rev-list", "--parents", "-n", "1", id])?;
    if String::from_utf8_lossy(&parents).split_whitespace().count() > 2 {
        bail!("a merge commit can't be saved as a patch");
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
    let before = conflicted(dir)?;
    match cli::write(dir, &args, None) {
        Ok(_) => Ok(Applied::Changes),
        // Git also fails when some of it clashed: the rest went in, and the
        // clashes are left to resolve. Any other failure applied nothing.
        Err(_) if !before && conflicted(dir)? => Ok(Applied::Conflicts),
        Err(e) => Err(e.context("the patch doesn't apply here")),
    }
}

/// Whether some file has a conflict to resolve.
fn conflicted(dir: &Path) -> Result<bool> {
    let out = cli::read(dir, &["diff", "--name-only", "--diff-filter=U"])?;
    Ok(!out.trim_ascii().is_empty())
}

/// Whether a patch is a mailbox of commits or an email of one, as `git
/// format-patch` and mail programs write them, and not a bare diff: it starts
/// with a block of email headers, in any order, with a sender and a subject.
fn has_commits(text: &[u8]) -> bool {
    let head = &text[..text.len().min(16 * 1024)];
    let head = String::from_utf8_lossy(head).replace("\r\n", "\n");
    let mut lines = head.lines().take_while(|l| !l.is_empty()).peekable();
    // A mailbox puts a "From " line before each message's headers.
    lines.next_if(|l| l.starts_with("From "));
    let (mut from, mut subject, mut any) = (false, false, false);
    for line in lines {
        // A header that goes on to another line.
        if line.starts_with([' ', '\t']) && any {
            continue;
        }
        let Some((name, _)) = line.split_once(':') else {
            return false;
        };
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return false;
        }
        any = true;
        from |= name.eq_ignore_ascii_case("from");
        subject |= name.eq_ignore_ascii_case("subject");
    }
    from && subject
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
        // An email whose headers come in another order.
        assert!(has_commits(
            b"Received: by mx\n\tfrom relay\nDate: Mon, 1 Dec 2026\nSubject: [PATCH] x\nFrom: A <a@b>\n\nbody"
        ));
        assert!(has_commits(b"From: A <a@b>\r\nSubject: x\r\n\r\nbody"));
        // A diff with a line that looks like a header is still a diff.
        assert!(!has_commits(b"Subject: notes\ndiff --git a/x b/x\n"));
        assert!(!has_commits(b"Date: today\n\nFrom: A\nSubject: x\n"));
    }

    #[test]
    fn a_plain_diff_that_doesnt_apply_is_an_error_not_staged() {
        let dir = temp_repo("patch-diff-fails");
        commit(&dir, "a.txt", "other\n", "First", 1);
        // No index line: git has no version to merge with.
        let patch = dir.join("../patch-diff-fails.diff");
        fs::write(
            &patch,
            "--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n",
        )
        .unwrap();
        assert!(apply(&dir, &patch).is_err());
        assert!(
            git(&dir, &["diff", "--cached", "--name-only"])
                .trim()
                .is_empty()
        );
    }

    #[test]
    fn a_plain_diff_on_a_file_with_unstaged_edits_is_an_error() {
        let dir = temp_repo("patch-diff-dirty");
        commit(&dir, "a.txt", "one\n", "First", 1);
        fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        let diff = git(&dir, &["diff"]);
        let patch = dir.join("../patch-diff-dirty.diff");
        fs::write(&patch, format!("{}\n", diff.trim_end())).unwrap();
        fs::write(dir.join("a.txt"), "one\nlocal\n").unwrap();
        let e = apply(&dir, &patch).unwrap_err();
        assert!(format!("{e:#}").contains("does not match index"), "{e:#}");
    }

    #[test]
    fn a_merge_commit_isnt_saved_as_a_patch() {
        let dir = temp_repo("patch-merge");
        commit(&dir, "a.txt", "one\n", "First", 1);
        git(&dir, &["checkout", "-q", "-b", "side"]);
        commit(&dir, "b.txt", "b\n", "Side", 2);
        git(&dir, &["checkout", "-q", "-"]);
        commit(&dir, "c.txt", "c\n", "Main", 3);
        git(&dir, &["merge", "-q", "--no-edit", "side"]);
        let id = git(&dir, &["rev-parse", "HEAD"]);
        let dest = dir.join("../patch-merge.patch");
        let e = export(&dir, id.trim(), &dest).unwrap_err();
        assert!(format!("{e:#}").contains("merge commit"));
        assert!(!dest.exists());
    }
}
