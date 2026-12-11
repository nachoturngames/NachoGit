//! Stashing changes and bringing them back. All through the `git` CLI.

use std::path::Path;

use anyhow::{Result, bail};

use super::cli::{self, Access};
use super::status::{self, ChangeKind};

/// Which of `paths` are submodules (gitlinks) in the index.
fn submodule_paths<'a>(dir: &Path, paths: &[&'a str]) -> Result<Vec<&'a str>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    let mut args = vec!["ls-files", "-s", "-z", "--"];
    args.extend(paths);
    let out = cli::read(dir, &args)?;
    let listed = String::from_utf8_lossy(&out);
    let gitlinks: Vec<&str> = listed
        .split('\0')
        .filter(|e| e.starts_with("160000 "))
        .filter_map(|e| e.split_once('\t').map(|(_, path)| path))
        .collect();
    Ok(paths
        .iter()
        .copied()
        .filter(|p| gitlinks.contains(p))
        .collect())
}

/// Stashes staged and unstaged changes, and untracked files if asked, leaving
/// the working tree clean. An empty `message` lets git write its own.
pub fn push(dir: &Path, message: &str, include_untracked: bool) -> Result<()> {
    // With nothing to save, git says so but still succeeds, so check first.
    // Comparing the stash before and after can't tell: stashing the same
    // changes again within a second makes the same stash commit.
    let st = status::read(dir)?;
    let changed: Vec<&str> = st
        .unstaged
        .iter()
        .filter(|e| e.status != ChangeKind::Untracked)
        .map(|e| e.path.as_str())
        .collect();
    // A submodule with another commit checked out shows as changed, but git
    // can't stash that: it saves nothing and leaves the submodule as it is.
    let submodules = submodule_paths(dir, &changed)?;
    let tracked = !st.staged.is_empty()
        || !st.conflicted.is_empty()
        || changed.iter().any(|p| !submodules.contains(p));
    let untracked = st
        .unstaged
        .iter()
        .any(|e| e.status == ChangeKind::Untracked);
    if !tracked && !(include_untracked && untracked) {
        bail!(if untracked {
            "there are no changes to stash; to stash new files, include untracked files"
        } else if !submodules.is_empty() {
            "there are no changes to stash: git can't stash which commit a submodule has \
             checked out"
        } else {
            "there are no changes to stash"
        });
    }
    let mut args = vec!["stash", "push", "-q"];
    if include_untracked {
        args.push("--include-untracked");
    }
    let message = message.trim();
    if !message.is_empty() {
        args.extend(["-m", message]);
    }
    cli::write(dir, &args, None)?;
    Ok(())
}

/// Checks that `name` is a stash entry (`stash@{n}`) that still holds `id`,
/// the commit the user was shown: entries renumber when one is dropped.
fn verify(dir: &Path, name: &str, id: &str) -> Result<()> {
    let n = name
        .strip_prefix("stash@{")
        .and_then(|rest| rest.strip_suffix('}'));
    if !n.is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
        bail!("{name} isn't a stash entry");
    }
    let out = cli::run(
        dir,
        Access::Read,
        &["rev-parse", "-q", "--verify", &format!("{name}^{{commit}}")],
        None,
        &[1],
    )?;
    if String::from_utf8_lossy(&out).trim() != id {
        bail!("the stash list has changed since it was loaded; refresh and try again");
    }
    Ok(())
}

/// Applies a stash to the working tree. With `pop`, also drops it, unless
/// applying it left conflicts. Which changes were staged isn't restored.
///
/// The stash is applied by its commit id, so it's the one the user picked
/// even if the list changes meanwhile. Dropping can only go by position, so
/// that is checked again just before.
pub fn apply(dir: &Path, name: &str, id: &str, pop: bool) -> Result<()> {
    // Also proves `id` is a commit id, not something git would read as an option.
    verify(dir, name, id)?;
    let conflicts_before = status::read(dir)?.conflicted.len();
    if let Err(e) = cli::write(dir, &["stash", "apply", "-q", id], None) {
        // Applying with conflicts fails, but the changes are in the working tree.
        if status::read(dir)?.conflicted.len() > conflicts_before {
            bail!(
                "The stash was applied, but some files have conflicts. Resolve them in \
                 Working changes.{}",
                if pop {
                    " The stash was kept, so drop it once you're done."
                } else {
                    ""
                }
            );
        }
        return Err(e);
    }
    if pop {
        if verify(dir, name, id).is_err() {
            bail!(
                "The stash was applied, but the stash list changed meanwhile, so it wasn't \
                 dropped. Drop it yourself once you've checked the list."
            );
        }
        drop_checked(dir, name, id)?;
    }
    Ok(())
}

/// Deletes a stash entry. Git only drops by position, so the entry is
/// checked to still hold `id` right before.
pub fn drop(dir: &Path, name: &str, id: &str) -> Result<()> {
    verify(dir, name, id)?;
    drop_checked(dir, name, id)
}

/// The stash list as (commit id, message) pairs, newest first.
fn entries(dir: &Path) -> Result<Vec<(String, String)>> {
    let out = cli::read(dir, &["stash", "list", "--format=%H%x1f%gs"])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| {
            let (id, message) = line.split_once('\x1f')?;
            Some((id.to_owned(), message.to_owned()))
        })
        .collect())
}

/// Drops the entry at `name`, which should hold `id`. Git has no way to
/// drop only if the entry still holds a given stash, so if another program
/// changed the list since it was checked, the wrong stash goes. Git says
/// which one it dropped; if it isn't `id`, it is stored back with its
/// message, at the top of the list, and the drop is reported as failed.
fn drop_checked(dir: &Path, name: &str, id: &str) -> Result<()> {
    // Messages as listed, to give a stash put back the one it had.
    let before = entries(dir)?;
    let out = cli::write_untranslated(dir, &["stash", "drop", name])?;
    // "Dropped stash@{0} (<id>)"
    let out = String::from_utf8_lossy(&out);
    let Some(dropped) = out
        .trim()
        .rsplit_once('(')
        .and_then(|(_, rest)| rest.strip_suffix(')'))
        .filter(|d| d.len() >= 40 && d.bytes().all(|b| b.is_ascii_hexdigit()))
    else {
        // Not what git normally says. Count on the list instead: the drop
        // was right if `id` is listed once fewer than before.
        log::warn!("couldn't tell which stash git dropped from {out:?}");
        let count = |list: &[(String, String)]| list.iter().filter(|(i, _)| i == id).count();
        if count(&entries(dir)?) < count(&before) {
            return Ok(());
        }
        bail!(
            "git dropped a stash, but NachoGit couldn't confirm it was this one. Refresh and \
             check the stash list; a stash dropped by mistake can be found with \
             `git fsck --unreachable | grep commit`."
        );
    };
    if dropped == id {
        return Ok(());
    }
    // The same stash listed twice: one entry is left, so nothing is lost.
    if entries(dir)?.iter().any(|(other, _)| other == dropped) {
        bail!(
            "The stash list changed while dropping, so git dropped another entry for a \
             stash that is listed twice; that stash is still in the list. Refresh and try \
             again."
        );
    }
    let message = match before.iter().find(|(other, _)| other == dropped) {
        Some((_, message)) => message.clone(),
        // Not listed before: the commit's subject is what git lists by default.
        None => String::from_utf8_lossy(&cli::read(dir, &["log", "-1", "--format=%s", dropped])?)
            .trim()
            .to_owned(),
    };
    put_back(dir, dropped, &message)?;
    bail!(
        "The stash list changed while dropping, so git dropped a different stash. It has \
         been put back; refresh and try again."
    );
}

/// `text` as one argument for a POSIX shell, taken literally: in single
/// quotes nothing expands, and a single quote is closed, escaped and reopened.
fn shell_quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// Stores a stash dropped by mistake back in the list. If that fails, the
/// error says how to do it by hand, since the stash is otherwise only an
/// unreachable commit.
fn put_back(dir: &Path, dropped: &str, message: &str) -> Result<()> {
    if let Err(e) = cli::write(dir, &["stash", "store", "-q", "-m", message, dropped], None) {
        log::error!("couldn't put back stash {dropped} ({message:?}): {e:#}");
        bail!(
            "The stash list changed while dropping, so git dropped a different stash, and \
             putting it back failed: {e:#}\n\nTo put it back yourself, run this in a \
             terminal:\n\
             git stash store -m {} {dropped}",
            shell_quote(message)
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    fn stashes(dir: &Path) -> Vec<(String, String, String)> {
        repo::load(dir)
            .unwrap()
            .stashes
            .into_iter()
            .map(|s| (s.name, s.id, s.message))
            .collect()
    }

    #[test]
    fn push_apply_pop_and_drop() {
        let dir = temp_repo("stash-cycle");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        fs::write(dir.join("new.txt"), "n\n").unwrap();

        push(&dir, "  first  ", true).unwrap();
        let st = status::read(&dir).unwrap();
        assert!(st.is_clean(), "{st:?}");
        let list = stashes(&dir);
        assert_eq!(list.len(), 1);
        assert!(list[0].2.ends_with("first"), "{}", list[0].2);

        // Apply keeps the stash; pop removes it.
        let (name, id, _) = list[0].clone();
        apply(&dir, &name, &id, false).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "2\n");
        assert_eq!(fs::read_to_string(dir.join("new.txt")).unwrap(), "n\n");
        assert_eq!(stashes(&dir).len(), 1);

        git(&dir, &["checkout", "--", "a.txt"]);
        fs::remove_file(dir.join("new.txt")).unwrap();
        apply(&dir, &name, &id, true).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "2\n");
        assert!(stashes(&dir).is_empty());

        // Without untracked files, only the tracked change is stashed.
        push(&dir, "", false).unwrap();
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "1\n");
        assert!(dir.join("new.txt").exists());
        let (name, id, _) = stashes(&dir)[0].clone();
        drop(&dir, &name, &id).unwrap();
        assert!(stashes(&dir).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// If the entry was replaced between the check and the drop, the stash
    /// git dropped by mistake comes back.
    #[test]
    fn a_wrong_drop_is_put_back() {
        let dir = temp_repo("stash-wrong-drop");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "older\n").unwrap();
        push(&dir, "older", false).unwrap();
        fs::write(dir.join("a.txt"), "newer\n").unwrap();
        push(&dir, "newer", false).unwrap();
        let shown = stashes(&dir);
        let (newer, older) = (&shown[0], &shown[1]);

        // As if "older" had been at stash@{0} when it was checked.
        let err = drop_checked(&dir, "stash@{0}", &older.1)
            .unwrap_err()
            .to_string();
        assert!(err.contains("has been put back"), "{err}");
        let mut after = stashes(&dir);
        assert_eq!(after.len(), 2);
        after.sort_by(|a, b| a.1.cmp(&b.1));
        let mut before = shown.clone();
        before.sort_by(|a, b| a.1.cmp(&b.1));
        // Same stashes, same messages; only the order may change.
        let strip = |v: &[(String, String, String)]| {
            v.iter()
                .map(|(_, id, m)| (id.clone(), m.clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(strip(&after), strip(&before));

        // The right one drops quietly.
        let at = stashes(&dir).into_iter().find(|s| s.1 == newer.1).unwrap();
        drop_checked(&dir, &at.0, &at.1).unwrap();
        assert_eq!(stashes(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    /// A stash put back keeps a message set with `git stash store`, not just
    /// its commit's subject.
    #[test]
    fn a_wrong_drop_keeps_a_custom_message() {
        let dir = temp_repo("stash-wrong-drop-message");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "first\n").unwrap();
        push(&dir, "first", false).unwrap();
        let first = stashes(&dir)[0].1.clone();
        fs::write(dir.join("a.txt"), "second\n").unwrap();
        push(&dir, "second", false).unwrap();
        let second = stashes(&dir)[0].1.clone();
        // Relist "second" on top under a message unlike its commit's subject.
        git(&dir, &["stash", "drop", "-q"]);
        git(&dir, &["stash", "store", "-m", "my own words", &second]);
        assert_eq!(stashes(&dir)[0].2, "my own words");

        // Meant to drop "first", but stash@{0} is now "second".
        let err = drop_checked(&dir, "stash@{0}", &first)
            .unwrap_err()
            .to_string();
        assert!(err.contains("has been put back"), "{err}");
        let back = stashes(&dir);
        assert_eq!(back.len(), 2);
        let restored = back.iter().find(|s| s.1 == second).unwrap();
        assert_eq!(restored.2, "my own words");
        let _ = fs::remove_dir_all(&dir);
    }

    /// When the dropped entry's stash is also listed elsewhere, it isn't
    /// stored a second time, and the error says nothing was lost.
    #[test]
    fn a_wrong_drop_of_a_duplicate_entry_loses_nothing() {
        let dir = temp_repo("stash-wrong-drop-duplicate");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "picked\n").unwrap();
        push(&dir, "picked", false).unwrap();
        let picked = stashes(&dir)[0].1.clone();
        fs::write(dir.join("a.txt"), "twice\n").unwrap();
        push(&dir, "twice", false).unwrap();
        let twice = stashes(&dir)[0].1.clone();
        fs::write(dir.join("a.txt"), "between\n").unwrap();
        push(&dir, "between", false).unwrap();
        let between = stashes(&dir)[0].1.clone();
        // Listed again on top. (Storing the commit already on top adds nothing.)
        git(&dir, &["stash", "store", "-m", "twice again", &twice]);
        assert_eq!(stashes(&dir).len(), 4);

        let err = drop_checked(&dir, "stash@{0}", &picked)
            .unwrap_err()
            .to_string();
        assert!(err.contains("still in the list"), "{err}");
        let ids: Vec<_> = stashes(&dir).into_iter().map(|s| s.1).collect();
        assert_eq!(ids, [between, twice, picked]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// If the stash can't be put back, the error says how to do it by hand.
    #[test]
    fn a_failed_put_back_says_how_to_recover() {
        let dir = temp_repo("stash-put-back-locked");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "2\n").unwrap();
        push(&dir, "lost", false).unwrap();
        let id = stashes(&dir)[0].1.clone();
        git(&dir, &["stash", "drop", "-q"]);
        // Another git holding the stash ref.
        let lock = dir.join(".git/refs/stash.lock");
        fs::write(&lock, "").unwrap();
        // Pasted into a shell, the message must come out as it is.
        let message = "save $HOME's `x`";
        let err = put_back(&dir, &id, message).unwrap_err().to_string();
        assert!(
            err.contains(&format!(r"git stash store -m 'save $HOME'\''s `x`' {id}")),
            "{err}"
        );
        #[cfg(unix)]
        {
            let echoed = std::process::Command::new("sh")
                .args(["-c", &format!("printf %s {}", shell_quote(message))])
                .output()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&echoed.stdout), message);
        }
        fs::remove_file(&lock).unwrap();
        put_back(&dir, &id, message).unwrap();
        assert_eq!(stashes(&dir)[0].1, id);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn nothing_to_stash_is_an_error() {
        let dir = temp_repo("stash-nothing");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        let err = push(&dir, "", true).unwrap_err().to_string();
        assert!(err.contains("no changes to stash"), "{err}");

        // Only an untracked file, left out: nothing to stash either.
        fs::write(dir.join("new.txt"), "n\n").unwrap();
        let err = push(&dir, "", false).unwrap_err().to_string();
        assert!(err.contains("include untracked"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_renumbered_entry_is_refused() {
        let dir = temp_repo("stash-renumbered");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "older\n").unwrap();
        push(&dir, "older", false).unwrap();
        fs::write(dir.join("a.txt"), "newer\n").unwrap();
        push(&dir, "newer", false).unwrap();
        let shown = stashes(&dir);

        // Someone drops the newest stash; `stash@{1}` as shown no longer exists,
        // and `stash@{0}` now holds the older one.
        git(&dir, &["stash", "drop", "-q", "stash@{0}"]);
        let (name, id, _) = &shown[0];
        let err = drop(&dir, name, id).unwrap_err().to_string();
        assert!(err.contains("stash list has changed"), "{err}");
        let (name, id, _) = &shown[1];
        assert!(apply(&dir, name, id, true).is_err());
        assert_eq!(stashes(&dir).len(), 1);

        for bad in ["-q", "stash@{x}", "stash@{}", "main"] {
            assert!(drop(&dir, bad, id).is_err(), "{bad}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_conflicting_pop_keeps_the_stash() {
        let dir = temp_repo("stash-conflict");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "stashed\n").unwrap();
        push(&dir, "", false).unwrap();
        commit(&dir, "a.txt", "committed\n", "change", 2_000);

        let (name, id, _) = stashes(&dir)[0].clone();
        let err = apply(&dir, &name, &id, true).unwrap_err().to_string();
        assert!(err.contains("conflicts"), "{err}");
        assert!(err.contains("stash was kept"), "{err}");
        assert_eq!(status::read(&dir).unwrap().conflicted.len(), 1);
        assert_eq!(stashes(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_apply_passes_on_gits_message() {
        let dir = temp_repo("stash-blocked");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        fs::write(dir.join("a.txt"), "stashed\n").unwrap();
        push(&dir, "", false).unwrap();
        // A local edit to the same file: git refuses before touching anything.
        fs::write(dir.join("a.txt"), "local\n").unwrap();
        let (name, id, _) = stashes(&dir)[0].clone();
        let err = apply(&dir, &name, &id, true).unwrap_err().to_string();
        assert!(err.starts_with("git stash failed"), "{err}");
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "local\n");
        assert_eq!(stashes(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
