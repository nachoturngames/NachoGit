//! Changing the index (staging) and committing. All through the `git` CLI.

use std::path::Path;

use anyhow::{Result, bail};

use super::cli::{self, Access};
use super::status::{self, ChangeKind};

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
        // Before the first commit there is nothing to restore from. `--force`
        // skips the up-to-date check, which fails when the file was edited
        // again after staging; `--cached` still leaves the working file alone.
        vec!["rm", "--cached", "--force", "-r", "-q", "--"]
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
        cli::write(dir, &["rm", "--cached", "--force", "-r", "-q", "."], None)?;
    }
    Ok(())
}

/// Throws away unstaged changes to whole files. A tracked file goes back to
/// its staged content (its committed content when nothing is staged); an
/// untracked file is deleted. Staged changes stay. A path that no longer has
/// unstaged changes is skipped.
pub fn discard_paths(dir: &Path, paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        return Ok(());
    }
    for path in paths {
        refuse_lossy_name(path)?;
    }
    let status = status::read(dir)?;
    let mut restore = Vec::new();
    let mut remove = Vec::new();
    for path in paths {
        if status.conflicted.iter().any(|e| &e.path == path) {
            bail!("{path} has a merge conflict; resolve it before discarding");
        }
        match status.unstaged.iter().find(|e| &e.path == path) {
            // A nested repository shows as its folder, with a trailing slash.
            Some(e) if e.status == ChangeKind::Untracked && path.ends_with('/') => bail!(
                "{path} is a separate Git repository, so NachoGit won't delete it; \
                 remove the folder yourself if you're sure"
            ),
            Some(e) if e.status == ChangeKind::Untracked => remove.push(path.as_str()),
            Some(_) => restore.push(path.as_str()),
            None => {}
        }
    }

    if !restore.is_empty() {
        let gitlinks = gitlinks(dir)?;
        if let Some(path) = restore.iter().find(|p| gitlinks.iter().any(|g| g == *p)) {
            bail!(
                "{path} is a submodule; NachoGit can't discard changes in submodules yet. \
                 Run `git submodule update -- {path}` to go back to its recorded commit"
            );
        }
        // Checked for all first, so a refusal leaves nothing half done, then
        // again just before each batch, since `git restore` replaces whatever
        // is in the way and something may have appeared meanwhile.
        refuse_obstructions(dir, &restore)?;
        for batch in cli::path_batches(&restore) {
            refuse_obstructions(dir, batch)?;
            let mut args = vec!["restore", "--worktree", "--"];
            args.extend(batch);
            cli::write(dir, &args, None)?;
        }
    }

    if !remove.is_empty() {
        // Deleted one file at a time rather than with `git clean`, which
        // skips files ignored by a `.gitignore` just put back above, and
        // empties a folder that has taken a selected file's place.
        let tracked = tracked_paths(dir)?;
        if let Some(path) = remove.iter().find(|p| tracked.contains(**p)) {
            bail!(
                "{path} was added to Git meanwhile, so NachoGit didn't delete it; refresh and try again"
            );
        }
        for path in &remove {
            delete_untracked(dir, path)?;
        }
        // Folders left empty were only there for the deleted files.
        for path in remove {
            let mut parent = dir.join(path);
            while parent.pop() && parent.starts_with(dir) && parent != dir {
                if std::fs::remove_dir(&parent).is_err() {
                    break;
                }
            }
        }
    }
    Ok(())
}

fn refuse_obstructions(dir: &Path, paths: &[&str]) -> Result<()> {
    for path in paths {
        if let Some(blocker) = obstruction(dir, path) {
            bail!(
                "{path} can't be put back because {blocker} is in its place, and git would \
                 delete what's there; move or delete {blocker} first"
            );
        }
    }
    Ok(())
}

/// Every path in the index. Read whole, for the same reason as `gitlinks`.
fn tracked_paths(dir: &Path) -> Result<std::collections::HashSet<String>> {
    let out = cli::read(dir, &["ls-files", "-z"])?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_owned)
        .collect())
}

/// Deletes one untracked file, or the link if it's a symlink. Never a
/// folder: if one has taken the file's place, it's left alone.
fn delete_untracked(dir: &Path, path: &str) -> Result<()> {
    let full = dir.join(path);
    match std::fs::symlink_metadata(&full) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(meta) if meta.is_dir() => {
            bail!("{path} is now a folder, so NachoGit didn't delete it; refresh and try again")
        }
        _ => {}
    }
    // Removing a file can't remove a folder, even one that appeared since.
    match std::fs::remove_file(&full) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => bail!("couldn't delete {path}: {e}"),
    }
}

/// Paths of the submodules (gitlinks) in the index. Reads the whole index
/// rather than passing paths, which could make the command line too long.
pub(crate) fn gitlinks(dir: &Path) -> Result<Vec<String>> {
    let out = cli::read(dir, &["ls-files", "-s", "-z"])?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|e| e.starts_with("160000 "))
        .filter_map(|e| e.split_once('\t').map(|(_, path)| path.to_owned()))
        .collect())
}

/// Which of `paths` are submodules in HEAD.
pub(crate) fn gitlinks_in_head(dir: &Path, paths: &[String]) -> Result<Vec<String>> {
    let mut args = vec!["ls-tree", "-z", "--full-tree", "HEAD", "--"];
    args.extend(paths.iter().map(String::as_str));
    let out = cli::read(dir, &args)?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|e| e.starts_with("160000 "))
        .filter_map(|e| e.split_once('\t').map(|(_, path)| path.to_owned()))
        .collect())
}

/// Refuses a path that may not name the file the user saw. Status output is
/// read as UTF-8 with invalid bytes replaced, so on Linux two files whose
/// names differ only in those bytes would both show as this name, and
/// throwing changes away must not risk picking the other one.
pub(crate) fn refuse_lossy_name(path: &str) -> Result<()> {
    if path.contains(char::REPLACEMENT_CHARACTER) {
        bail!(
            "NachoGit can't discard {path}: its name isn't valid UTF-8, so it can't tell \
             which file that is; rename it or discard it from a terminal"
        );
    }
    Ok(())
}

/// What is in the way of restoring the tracked file at `path`, which
/// `git restore` would delete without asking: a folder with something in it
/// where the file was, or a file or link where one of its folders was.
/// Either shows in status as untracked, so it isn't part of the discard.
pub(crate) fn obstruction(dir: &Path, path: &str) -> Option<String> {
    let full = dir.join(path);
    if let Ok(meta) = std::fs::symlink_metadata(&full)
        && meta.is_dir()
        && std::fs::read_dir(&full).is_ok_and(|mut entries| entries.next().is_some())
    {
        return Some(format!("the folder {path}/"));
    }
    let mut parent = Path::new(path);
    while let Some(up) = parent.parent().filter(|p| !p.as_os_str().is_empty()) {
        if std::fs::symlink_metadata(dir.join(up)).is_ok_and(|meta| !meta.is_dir()) {
            return Some(up.to_string_lossy().into_owned());
        }
        parent = up;
    }
    None
}

/// Commits what's staged. With `amend`, replaces the HEAD commit instead,
/// but only if HEAD is still `expected_head`: the commit the user was shown,
/// whose message they may be reusing. Hooks run as usual; if one fails, its
/// output is the error.
pub fn commit(dir: &Path, message: &str, amend: bool, expected_head: Option<&str>) -> Result<()> {
    if message.trim().is_empty() {
        bail!("the commit message is empty");
    }
    let mut args = vec!["commit", "--cleanup=strip", "-F", "-"];
    if amend {
        let head = cli::read(dir, &["rev-parse", "--verify", "-q", "HEAD"])?;
        let head = String::from_utf8_lossy(&head);
        if Some(head.trim()) != expected_head {
            bail!(
                "HEAD has moved since the repository was loaded, so this would amend a \
                 different commit; refresh and try again"
            );
        }
        args.push("--amend");
    }
    cli::write(dir, &args, Some(message.as_bytes()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::cli;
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
            id: d.hunks[1].id.clone(),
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
            id: d.hunks[0].id.clone(),
            lines: None,
        };
        diff::apply_picks(&dir, "f.txt", DiffSource::Unstaged, &[pick]).unwrap();
        assert_eq!(index_content(&dir, "f.txt"), changed);

        let staged = diff::working_file(&dir, "f.txt", None, DiffSource::Staged).unwrap();
        assert_eq!(staged.hunks.len(), 2);
        let pick = HunkPick {
            id: staged.hunks[1].id.clone(),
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
            id: hunk.id.clone(),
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
            id: hunk.id.clone(),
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
        commit(&dir, "first\n\nbody text\n", false, None).unwrap();
        assert_eq!(
            git(&dir, &["log", "-1", "--format=%B"]),
            "first\n\nbody text"
        );

        fs::write(dir.join("b.txt"), "2\n").unwrap();
        stage_all(&dir).unwrap();
        let head = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "first, reworded", true, Some(&head)).unwrap();
        assert_eq!(git(&dir, &["rev-list", "--count", "HEAD"]), "1");
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "first, reworded");
        assert!(status::read(&dir).unwrap().is_clean());

        assert!(commit(&dir, "  \n", false, None).is_err());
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
    fn amend_refuses_when_head_moved() {
        let dir = temp_repo("amend-moved");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        let shown = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["switch", "-q", "-c", "other"]);
        make_commit(&dir, "a.txt", "2\n", "other work", 2_000);
        let err = commit(&dir, "base, reworded", true, Some(&shown))
            .unwrap_err()
            .to_string();
        assert!(err.contains("HEAD has moved"), "{err}");
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "other work");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unstage_before_first_commit_after_editing_again() {
        let dir = temp_repo("unstage-unborn-edited");
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        stage_all(&dir).unwrap();
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        unstage_paths(&dir, &["a.txt".into()]).unwrap();
        assert!(status::read(&dir).unwrap().staged.is_empty());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "2\n");

        stage_all(&dir).unwrap();
        fs::write(dir.join("a.txt"), "3\n").unwrap();
        unstage_all(&dir).unwrap();
        assert!(status::read(&dir).unwrap().staged.is_empty());
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "3\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn paths_with_glob_characters_are_literal() {
        let dir = temp_repo("literal-paths");
        for f in ["[ab].txt", "a.txt", "b.txt"] {
            fs::write(dir.join(f), "1\n").unwrap();
        }
        stage_all(&dir).unwrap();
        commit(&dir, "base", false, None).unwrap();
        for f in ["[ab].txt", "a.txt", "b.txt"] {
            fs::write(dir.join(f), "2\n").unwrap();
        }

        stage_paths(&dir, &["[ab].txt".into()]).unwrap();
        let staged: Vec<String> = status::read(&dir)
            .unwrap()
            .staged
            .into_iter()
            .map(|e| e.path)
            .collect();
        assert_eq!(staged, ["[ab].txt"]);

        let d = diff::working_file(&dir, "[ab].txt", None, DiffSource::Staged).unwrap();
        assert_eq!(d.hunks.len(), 1);
        stage_all(&dir).unwrap();
        unstage_paths(&dir, &["[ab].txt".into()]).unwrap();
        assert_eq!(status::read(&dir).unwrap().staged.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn hunks_stage_to_the_right_path_with_noprefix() {
        let dir = temp_repo("noprefix");
        git(&dir, &["config", "diff.noprefix", "true"]);
        fs::create_dir_all(dir.join("sub")).unwrap();
        let base = lines(5);
        fs::write(dir.join("f.txt"), &base).unwrap();
        fs::write(dir.join("sub/f.txt"), &base).unwrap();
        stage_all(&dir).unwrap();
        commit(&dir, "base", false, None).unwrap();

        let changed = edit(&base, &[(3, "THREE")]);
        fs::write(dir.join("sub/f.txt"), &changed).unwrap();
        let d = diff::working_file(&dir, "sub/f.txt", None, DiffSource::Unstaged).unwrap();
        let pick = HunkPick {
            id: d.hunks[0].id.clone(),
            lines: None,
        };
        diff::apply_picks(&dir, "sub/f.txt", DiffSource::Unstaged, &[pick]).unwrap();
        assert_eq!(index_content(&dir, "sub/f.txt"), changed);
        assert_eq!(index_content(&dir, "f.txt"), base);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn picked_lines_leave_the_index_mode_alone() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_repo("mode");
        let base = lines(5);
        make_commit(&dir, "f.sh", &base, "base", 1_000);
        git(&dir, &["config", "core.fileMode", "true"]);
        let changed = edit(&base, &[(2, "TWO")]);
        fs::write(dir.join("f.sh"), &changed).unwrap();
        fs::set_permissions(dir.join("f.sh"), fs::Permissions::from_mode(0o755)).unwrap();

        let d = diff::working_file(&dir, "f.sh", None, DiffSource::Unstaged).unwrap();
        assert!(d.mode_change.is_some());
        let pick = HunkPick {
            id: d.hunks[0].id.clone(),
            lines: None,
        };
        diff::apply_picks(&dir, "f.sh", DiffSource::Unstaged, &[pick]).unwrap();
        assert!(git(&dir, &["ls-files", "-s", "f.sh"]).starts_with("100644"));
        assert_eq!(index_content(&dir, "f.sh"), changed);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn conflicted_files_show_a_combined_diff() {
        let dir = temp_repo("conflict-diff");
        make_commit(&dir, "f.txt", "base\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "topic"]);
        make_commit(&dir, "f.txt", "theirs\n", "theirs", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        make_commit(&dir, "f.txt", "ours\n", "ours", 3_000);
        let out = cli::run(&dir, Access::Write, &["merge", "-q", "topic"], None, &[1]);
        assert!(out.is_ok());

        let d = diff::working_file(&dir, "f.txt", None, DiffSource::Unstaged).unwrap();
        assert!(d.conflict);
        assert!(!d.line_ops);
        assert_eq!(d.hunks.len(), 1);
        assert!(
            d.hunks[0]
                .lines
                .iter()
                .any(|l| l.text.starts_with("<<<<<<<"))
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discard_whole_files() {
        let dir = temp_repo("discard-files");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        make_commit(&dir, "gone.txt", "g\n", "more", 2_000);
        // Staged, then edited again: discarding keeps the staged version.
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        stage_paths(&dir, &["a.txt".into()]).unwrap();
        fs::write(dir.join("a.txt"), "3\n").unwrap();
        fs::remove_file(dir.join("gone.txt")).unwrap();
        fs::create_dir_all(dir.join("new/deep")).unwrap();
        fs::write(dir.join("new/deep/n.txt"), "n\n").unwrap();
        fs::write(dir.join("new/keep.txt"), "k\n").unwrap();
        fs::write(dir.join("[ab].txt"), "x\n").unwrap();

        discard_paths(
            &dir,
            &[
                "a.txt".into(),
                "gone.txt".into(),
                "new/deep/n.txt".into(),
                "[ab].txt".into(),
                "not-changed.txt".into(),
            ],
        )
        .unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "2\n");
        assert_eq!(fs::read_to_string(dir.join("gone.txt")).unwrap(), "g\n");
        assert!(!dir.join("[ab].txt").exists());
        // The emptied folder goes too; one still holding a file stays.
        assert!(!dir.join("new/deep").exists());
        assert!(dir.join("new/keep.txt").exists());

        let s = status::read(&dir).unwrap();
        assert_eq!(s.staged.len(), 1);
        let left: Vec<_> = s.unstaged.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(left, ["new/keep.txt"]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A file the restored `.gitignore` ignores is still deleted when picked.
    #[test]
    fn discard_deletes_files_a_restored_gitignore_ignores() {
        let dir = temp_repo("discard-gitignore");
        fs::write(dir.join(".gitignore"), "scratch.txt\n").unwrap();
        fs::write(dir.join("a.txt"), "a\n").unwrap();
        stage_all(&dir).unwrap();
        commit(&dir, "base", false, None).unwrap();
        fs::write(dir.join(".gitignore"), "").unwrap();
        fs::write(dir.join("scratch.txt"), "x\n").unwrap();

        discard_paths(&dir, &[".gitignore".into(), "scratch.txt".into()]).unwrap();
        assert!(!dir.join("scratch.txt").exists());
        assert_eq!(
            fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "scratch.txt\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// A folder that took a picked file's place is never emptied.
    #[test]
    fn deleting_an_untracked_file_leaves_a_folder_in_its_place() {
        let dir = temp_repo("discard-folder-swap");
        fs::create_dir_all(dir.join("new.txt")).unwrap();
        fs::write(dir.join("new.txt/keep.txt"), "keep\n").unwrap();
        let err = delete_untracked(&dir, "new.txt").unwrap_err().to_string();
        assert!(err.contains("now a folder"), "{err}");
        assert!(dir.join("new.txt/keep.txt").exists());
        // Already gone is fine.
        delete_untracked(&dir, "missing.txt").unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// More paths than fit on one Windows command line still all go.
    #[test]
    fn discard_many_files_at_once() {
        let dir = temp_repo("discard-many");
        let folder = "a-rather-long-folder-name/".repeat(3);
        fs::create_dir_all(dir.join(&folder)).unwrap();
        let names: Vec<String> = (0..250)
            .map(|i| format!("{folder}file-{i:03}.txt"))
            .collect();
        for name in &names {
            fs::write(dir.join(name), "1\n").unwrap();
        }
        stage_all(&dir).unwrap();
        commit(&dir, "base", false, None).unwrap();
        for name in &names {
            fs::write(dir.join(name), "2\n").unwrap();
        }
        let new: Vec<String> = (0..250)
            .map(|i| format!("{folder}new-{i:03}.txt"))
            .collect();
        for name in &new {
            fs::write(dir.join(name), "n\n").unwrap();
        }
        let all: Vec<String> = names.iter().chain(&new).cloned().collect();
        assert!(all.iter().map(|p| p.len() + 3).sum::<usize>() > 2 * 16_000);

        discard_paths(&dir, &all).unwrap();
        assert!(status::read(&dir).unwrap().is_clean());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discard_before_the_first_commit() {
        let dir = temp_repo("discard-unborn");
        fs::write(dir.join("a.txt"), "1\n").unwrap();
        stage_all(&dir).unwrap();
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        discard_paths(&dir, &["a.txt".into()]).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "1\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discard_refuses_conflicts_and_nested_repositories() {
        let dir = temp_repo("discard-refuse");
        make_commit(&dir, "f.txt", "base\n", "base", 1_000);
        let nested = dir.join("inner");
        fs::create_dir_all(&nested).unwrap();
        git(&nested, &["init", "-q"]);
        fs::write(nested.join("x.txt"), "x\n").unwrap();
        let s = status::read(&dir).unwrap();
        assert_eq!(s.unstaged[0].path, "inner/");
        let err = discard_paths(&dir, &["inner/".into()])
            .unwrap_err()
            .to_string();
        assert!(err.contains("separate Git repository"), "{err}");
        assert!(nested.join("x.txt").exists());
        fs::remove_dir_all(&nested).unwrap();

        git(&dir, &["switch", "-q", "-c", "topic"]);
        make_commit(&dir, "f.txt", "theirs\n", "theirs", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        make_commit(&dir, "f.txt", "ours\n", "ours", 3_000);
        let _ = cli::run(&dir, Access::Write, &["merge", "-q", "topic"], None, &[1]);
        let err = discard_paths(&dir, &["f.txt".into()])
            .unwrap_err()
            .to_string();
        assert!(err.contains("merge conflict"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discard_refuses_to_delete_untracked_files_in_the_way() {
        let dir = temp_repo("discard-obstructed");
        fs::create_dir_all(dir.join("a")).unwrap();
        fs::write(dir.join("f"), "x\n").unwrap();
        fs::write(dir.join("a/b.txt"), "y\n").unwrap();
        stage_all(&dir).unwrap();
        commit(&dir, "base", false, None).unwrap();

        // The file `f` became a folder with a new file in it.
        fs::remove_file(dir.join("f")).unwrap();
        fs::create_dir(dir.join("f")).unwrap();
        fs::write(dir.join("f/new.txt"), "keep\n").unwrap();
        let err = discard_paths(&dir, &["f".into()]).unwrap_err().to_string();
        assert!(err.contains("the folder f/"), "{err}");
        assert!(dir.join("f/new.txt").exists());

        // The folder `a` became a file.
        fs::remove_dir_all(dir.join("a")).unwrap();
        fs::write(dir.join("a"), "keep\n").unwrap();
        let err = discard_paths(&dir, &["a/b.txt".into()])
            .unwrap_err()
            .to_string();
        assert!(err.contains("because a is in its place"), "{err}");
        assert_eq!(fs::read_to_string(dir.join("a")).unwrap(), "keep\n");

        // Once they're gone, both come back. An empty folder isn't in the way.
        fs::remove_file(dir.join("a")).unwrap();
        fs::remove_file(dir.join("f/new.txt")).unwrap();
        discard_paths(&dir, &["f".into(), "a/b.txt".into()]).unwrap();
        assert_eq!(fs::read_to_string(dir.join("f")).unwrap(), "x\n");
        assert_eq!(fs::read_to_string(dir.join("a/b.txt")).unwrap(), "y\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discard_refuses_names_that_were_not_valid_utf8() {
        let dir = temp_repo("discard-lossy");
        make_commit(&dir, "a.txt", "1\n", "base", 1_000);
        // How status shows a Linux file name with a byte that isn't UTF-8.
        let shown = "a\u{FFFD}.txt";
        let err = discard_paths(&dir, &["a.txt".into(), shown.into()])
            .unwrap_err()
            .to_string();
        assert!(err.contains("isn't valid UTF-8"), "{err}");
        let pick = HunkPick {
            id: "any".into(),
            lines: None,
        };
        let err = diff::discard_picks(&dir, shown, &[pick])
            .unwrap_err()
            .to_string();
        assert!(err.contains("isn't valid UTF-8"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn discard_one_hunk_and_single_lines() {
        let dir = temp_repo("discard-hunks");
        let base = lines(20);
        make_commit(&dir, "f.txt", &base, "base", 1_000);
        let mut changed = edit(&base, &[(2, "LINE TWO"), (18, "LINE EIGHTEEN")]);
        changed = changed.replacen("line 6\n", "line 6\nsix and a half\n", 1);
        fs::write(dir.join("f.txt"), &changed).unwrap();
        let d = diff::working_file(&dir, "f.txt", None, DiffSource::Unstaged).unwrap();
        assert_eq!(d.hunks.len(), 2);

        // Discard the second hunk.
        let pick = HunkPick {
            id: d.hunks[1].id.clone(),
            lines: None,
        };
        diff::discard_picks(&dir, "f.txt", &[pick]).unwrap();
        let expected =
            edit(&base, &[(2, "LINE TWO")]).replacen("line 6\n", "line 6\nsix and a half\n", 1);
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), expected);

        // Discard just the deletion of "line 2": it comes back beside "LINE TWO".
        let d = diff::working_file(&dir, "f.txt", None, DiffSource::Unstaged).unwrap();
        let hunk = &d.hunks[0];
        let del = hunk.lines.iter().position(|l| l.text == "line 2").unwrap();
        let pick = HunkPick {
            id: hunk.id.clone(),
            lines: Some(vec![del]),
        };
        diff::discard_picks(&dir, "f.txt", &[pick]).unwrap();
        let expected = expected.replacen("LINE TWO\n", "line 2\nLINE TWO\n", 1);
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), expected);

        // A stale hunk id is refused rather than applied to other lines.
        let err = diff::discard_picks(
            &dir,
            "f.txt",
            &[HunkPick {
                id: "stale".into(),
                lines: None,
            }],
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("changed since it was shown"), "{err}");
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
        let err = commit(&dir, "msg", false, None).unwrap_err().to_string();
        assert!(err.contains("nacho hook says no"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }
}
