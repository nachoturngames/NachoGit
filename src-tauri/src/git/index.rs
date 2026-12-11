//! Changing the index (staging) and committing. All through the `git` CLI.

use std::path::Path;

use anyhow::{Result, bail};

use super::cli::{self, Access};

/// Whether HEAD points at a commit. It doesn't in a repository with no commits yet.
fn has_head(dir: &Path) -> Result<bool> {
    let out = cli::run(
        dir,
        Access::Read,
        &["rev-parse", "--verify", "-q", "HEAD"],
        None,
        &[1],
    )?;
    Ok(!out.is_empty())
}

/// Stages whole files, including deletions.
pub fn stage_paths(dir: &Path, paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = vec!["add", "-A", "--"];
    args.extend(paths.iter().map(String::as_str));
    cli::write(dir, &args, None)?;
    Ok(())
}

/// Unstages whole files, leaving the working tree alone. For a rename, pass
/// both the old and the new path.
pub fn unstage_paths(dir: &Path, paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let mut args = if has_head(dir)? {
        vec!["restore", "--staged", "--"]
    } else {
        // Before the first commit there is nothing to restore from.
        vec!["rm", "--cached", "-r", "-q", "--"]
    };
    args.extend(paths.iter().map(String::as_str));
    cli::write(dir, &args, None)?;
    Ok(())
}

pub fn stage_all(dir: &Path) -> Result<()> {
    cli::write(dir, &["add", "-A"], None)?;
    Ok(())
}

pub fn unstage_all(dir: &Path) -> Result<()> {
    if has_head(dir)? {
        // A mixed reset only touches the index.
        cli::write(dir, &["reset", "-q"], None)?;
    } else {
        cli::write(dir, &["rm", "--cached", "-r", "-q", "."], None)?;
    }
    Ok(())
}

/// Commits what's staged. With `amend`, replaces the HEAD commit instead.
/// Hooks run as usual; if one fails, its output is the error.
pub fn commit(dir: &Path, message: &str, amend: bool) -> Result<()> {
    if message.trim().is_empty() {
        bail!("the commit message is empty");
    }
    let mut args = vec!["commit", "--cleanup=strip", "-F", "-"];
    if amend {
        args.push("--amend");
    }
    cli::write(dir, &args, Some(message.as_bytes()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::diff::{self, DiffSource, HunkPick};
    use crate::git::status::{self, ChangeKind};
    use crate::git::test_support::{commit as make_commit, git, temp_repo};
    use std::fs;

    fn lines(n: usize) -> String {
        (1..=n).map(|i| format!("line {i}\n")).collect()
    }

    /// Replaces numbered lines (1-based) in `text`.
    fn edit(text: &str, changes: &[(usize, &str)]) -> String {
        text.lines()
            .enumerate()
            .map(|(i, l)| {
                let new = changes.iter().find(|(n, _)| *n == i + 1).map(|(_, s)| *s);
                format!("{}\n", new.unwrap_or(l))
            })
            .collect()
    }

    fn index_content(dir: &Path, path: &str) -> String {
        git(dir, &["show", &format!(":{path}")]) + "\n"
    }

    #[test]
    fn stage_and_unstage_whole_files() {
        let dir = temp_repo("stage-files");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        fs::write(dir.join("new.txt"), "n\n").unwrap();

        let s = status::read(&dir).unwrap();
        assert!(s.staged.is_empty());
        assert_eq!(s.unstaged.len(), 2);
        assert_eq!(s.unstaged[1].status, ChangeKind::Untracked);

        stage_paths(&dir, &["a.txt".into(), "new.txt".into()]).unwrap();
        let s = status::read(&dir).unwrap();
        assert_eq!(s.staged.len(), 2);
        assert!(s.unstaged.is_empty());

        unstage_paths(&dir, &["a.txt".into()]).unwrap();
        let s = status::read(&dir).unwrap();
        assert_eq!(s.staged.len(), 1);
        assert_eq!(s.staged[0].path, "new.txt");

        unstage_all(&dir).unwrap();
        assert!(status::read(&dir).unwrap().staged.is_empty());
        stage_all(&dir).unwrap();
        assert_eq!(status::read(&dir).unwrap().staged.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage_and_unstage_one_hunk() {
        let dir = temp_repo("stage-hunk");
        let base = lines(20);
        make_commit(&dir, "f.txt", &base, "base", 1_000);
        let changed = edit(&base, &[(2, "LINE TWO"), (18, "LINE EIGHTEEN")]);
        fs::write(dir.join("f.txt"), &changed).unwrap();

        let d = diff::working_file(&dir, "f.txt", None, DiffSource::Unstaged).unwrap();
        assert_eq!(d.hunks.len(), 2);
        assert!(d.line_ops);

        // Stage only the second hunk.
        let pick = HunkPick {
            header: d.hunks[1].header.clone(),
            lines: None,
        };
        diff::apply_picks(&dir, "f.txt", DiffSource::Unstaged, &[pick]).unwrap();
        assert_eq!(
            index_content(&dir, "f.txt"),
            edit(&base, &[(18, "LINE EIGHTEEN")])
        );

        // Stage the first one too, then unstage the second again.
        let d = diff::working_file(&dir, "f.txt", None, DiffSource::Unstaged).unwrap();
        assert_eq!(d.hunks.len(), 1);
        let pick = HunkPick {
            header: d.hunks[0].header.clone(),
            lines: None,
        };
        diff::apply_picks(&dir, "f.txt", DiffSource::Unstaged, &[pick]).unwrap();
        assert_eq!(index_content(&dir, "f.txt"), changed);

        let staged = diff::working_file(&dir, "f.txt", None, DiffSource::Staged).unwrap();
        assert_eq!(staged.hunks.len(), 2);
        let pick = HunkPick {
            header: staged.hunks[1].header.clone(),
            lines: None,
        };
        diff::apply_picks(&dir, "f.txt", DiffSource::Staged, &[pick]).unwrap();
        assert_eq!(
            index_content(&dir, "f.txt"),
            edit(&base, &[(2, "LINE TWO")])
        );
        // The working tree is untouched throughout.
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), changed);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stage_and_unstage_single_lines() {
        let dir = temp_repo("stage-lines");
        let base = lines(10);
        make_commit(&dir, "f.txt", &base, "base", 1_000);
        // Replace line 5 and insert a line after line 6.
        let mut changed = edit(&base, &[(5, "FIVE")]);
        changed = changed.replacen("line 6\n", "line 6\nsix and a half\n", 1);
        fs::write(dir.join("f.txt"), &changed).unwrap();

        let d = diff::working_file(&dir, "f.txt", None, DiffSource::Unstaged).unwrap();
        assert_eq!(d.hunks.len(), 1);
        let hunk = &d.hunks[0];
        let idx = |text: &str| hunk.lines.iter().position(|l| l.text == text).unwrap();

        // Stage just the inserted line.
        let pick = HunkPick {
            header: hunk.header.clone(),
            lines: Some(vec![idx("six and a half")]),
        };
        diff::apply_picks(&dir, "f.txt", DiffSource::Unstaged, &[pick]).unwrap();
        let only_insert = base.replacen("line 6\n", "line 6\nsix and a half\n", 1);
        assert_eq!(index_content(&dir, "f.txt"), only_insert);

        // Stage the rest, then unstage just the deletion of "line 5": the
        // index keeps both the old and the new line 5.
        stage_paths(&dir, &["f.txt".into()]).unwrap();
        let staged = diff::working_file(&dir, "f.txt", None, DiffSource::Staged).unwrap();
        let hunk = &staged.hunks[0];
        let del = hunk.lines.iter().position(|l| l.text == "line 5").unwrap();
        let pick = HunkPick {
            header: hunk.header.clone(),
            lines: Some(vec![del]),
        };
        diff::apply_picks(&dir, "f.txt", DiffSource::Staged, &[pick]).unwrap();
        let expected = changed.replacen("FIVE\n", "line 5\nFIVE\n", 1);
        assert_eq!(index_content(&dir, "f.txt"), expected);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn untracked_files_show_as_added_lines() {
        let dir = temp_repo("untracked-diff");
        make_commit(&dir, "a.txt", "a\n", "base", 1_000);
        fs::write(dir.join("new.txt"), "x\ny\n").unwrap();
        let d = diff::working_file(&dir, "new.txt", None, DiffSource::Untracked).unwrap();
        assert_eq!(d.hunks.len(), 1);
        assert_eq!(d.hunks[0].lines.len(), 2);
        assert!(!d.line_ops);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn commit_and_amend() {
        let dir = temp_repo("commit");
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        stage_all(&dir).unwrap();
        // Works before the first commit too.
        commit(&dir, "first\n\nbody text\n", false).unwrap();
        assert_eq!(
            git(&dir, &["log", "-1", "--format=%B"]),
            "first\n\nbody text"
        );

        fs::write(dir.join("b.txt"), "2\n").unwrap();
        stage_all(&dir).unwrap();
        commit(&dir, "first, reworded", true).unwrap();
        assert_eq!(git(&dir, &["rev-list", "--count", "HEAD"]), "1");
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "first, reworded");
        assert!(status::read(&dir).unwrap().is_clean());

        assert!(commit(&dir, "  \n", false).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unstage_before_first_commit() {
        let dir = temp_repo("unstage-unborn");
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        stage_all(&dir).unwrap();
        unstage_paths(&dir, &["a.txt".into()]).unwrap();
        let s = status::read(&dir).unwrap();
        assert!(s.staged.is_empty());
        assert_eq!(s.unstaged[0].status, ChangeKind::Untracked);
        stage_all(&dir).unwrap();
        unstage_all(&dir).unwrap();
        assert!(status::read(&dir).unwrap().staged.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failing_hook_message_is_reported() {
        let dir = temp_repo("hook");
        let hook = dir.join(".git/hooks/pre-commit");
        fs::write(&hook, "#!/bin/sh\necho 'nacho hook says no' >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        stage_all(&dir).unwrap();
        let err = commit(&dir, "msg", false).unwrap_err().to_string();
        assert!(err.contains("nacho hook says no"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
