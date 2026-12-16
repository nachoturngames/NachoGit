//! Searching commits for more than the commit list holds: whole messages, and
//! the code they changed. Both read every commit, so they run in the
//! background, report what they find as they go, and can be stopped.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Deserialize;

use super::cli::{self, Cancelled};
use super::{undo, worktree};

/// Where to look.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// In the whole commit message, ignoring case.
    Message,
    /// In the diff: commits that added or removed the text, matching case.
    /// Merges are left out, as `git log -S` does.
    Code,
}

/// Finds the commits matching `query` among those the graph shows, newest
/// first. `found` gets the full ids of each batch as git finds them, and
/// nothing about every 50 ms in between; when it returns false the search
/// stops, quietly.
pub fn commits(
    dir: &Path,
    query: &str,
    kind: Kind,
    mut found: impl FnMut(Vec<String>) -> bool,
) -> Result<()> {
    if query.trim().is_empty() {
        bail!("there's nothing to search for");
    }
    let pattern = match kind {
        Kind::Message => format!("--grep={query}"),
        Kind::Code => format!("-S{query}"),
    };
    let mut args = vec!["log", "--format=%H", "--no-show-signature", &pattern];
    match kind {
        // As plain text, not a pattern.
        Kind::Message => args.extend(["--fixed-strings", "--regexp-ignore-case"]),
        // Files as git stores them: a converter could be slow on every version.
        Kind::Code => args.extend(["--no-textconv", "--no-ext-diff"]),
    }
    // What repo::load starts from.
    args.extend(["--branches", "--tags", "--remotes"]);
    let mut heads: Vec<String> = worktree::list(dir)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|w| w.head)
        .collect();
    heads.extend(undo::resolve(dir, "HEAD")?);
    heads.sort_unstable();
    heads.dedup();
    args.extend(heads.iter().map(String::as_str));
    // So nothing above can be taken for a path.
    args.push("--");

    // A batch can end in the middle of an id.
    let mut partial = String::new();
    let mut seen = 0;
    let mut ids = |new: &[u8]| -> Vec<String> {
        partial.push_str(&String::from_utf8_lossy(new));
        let Some(end) = partial.rfind('\n') else {
            return Vec::new();
        };
        let rest = partial.split_off(end + 1);
        std::mem::replace(&mut partial, rest)
            .lines()
            .map(str::to_owned)
            .collect()
    };
    let result = cli::read_followed(dir, &args, &mut |new| {
        seen += new.len();
        found(ids(new))
    });
    match result {
        Ok(all) => {
            found(ids(&all[seen..]));
            Ok(())
        }
        Err(e) if e.is::<Cancelled>() => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};

    fn search(dir: &Path, query: &str, kind: Kind) -> Vec<String> {
        let mut all = Vec::new();
        commits(dir, query, kind, |ids| {
            all.extend(ids);
            true
        })
        .unwrap();
        all.iter()
            .map(|id| git(dir, &["log", "-1", "--format=%s", id]))
            .collect()
    }

    #[test]
    fn finds_text_anywhere_in_a_message() {
        let dir = temp_repo("search-message");
        commit(&dir, "a.txt", "1\n", "One\n\nFixes BUG-12 [x]", 1_000);
        commit(&dir, "a.txt", "2\n", "Two", 2_000);
        git(&dir, &["switch", "-q", "-c", "side"]);
        commit(&dir, "a.txt", "3\n", "Three\n\nLine\nsee bug-12", 3_000);
        git(&dir, &["switch", "-q", "main"]);
        let find = |q| search(&dir, q, Kind::Message);
        assert_eq!(find("bug-12"), ["Three", "One"]);
        // Plain text, whatever it looks like.
        assert_eq!(find("[x]"), ["One"]);
        assert!(find("bug.12").is_empty());
        assert!(find("-S").is_empty());
        assert!(commits(&dir, " ", Kind::Message, |_| true).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn finds_commits_that_added_or_removed_code() {
        let dir = temp_repo("search-code");
        commit(&dir, "a.rs", "fn old_name() {}\n", "Add it", 1_000);
        commit(&dir, "b.rs", "fn other() {}\n", "Unrelated old_name", 2_000);
        commit(&dir, "a.rs", "fn new_name() {}\n", "Rename it", 3_000);
        // Reached only by another worktree's detached HEAD.
        let tree = dir.with_extension("wt");
        let _ = fs::remove_dir_all(&tree);
        let wt = tree.to_str().unwrap();
        git(&dir, &["worktree", "add", "-q", "--detach", wt]);
        commit(&tree, "c.rs", "old_name();\n", "Elsewhere", 4_000);
        let find = |q| search(&dir, q, Kind::Code);
        assert_eq!(find("old_name"), ["Elsewhere", "Rename it", "Add it"]);
        assert!(find("OLD_NAME").is_empty());
        let _ = fs::remove_dir_all(&tree);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stops_when_told_and_copes_without_commits() {
        let dir = temp_repo("search-stop");
        assert!(search(&dir, "x", Kind::Message).is_empty());
        commit(&dir, "a.txt", "1\n", "One", 1_000);
        let mut calls = 0;
        commits(&dir, "one", Kind::Message, |_| {
            calls += 1;
            false
        })
        .unwrap();
        assert_eq!(calls, 1);
        let _ = fs::remove_dir_all(&dir);
    }
}
