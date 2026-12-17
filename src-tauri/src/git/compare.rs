//! What one branch, tag or commit has that another doesn't.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli::{self, Access};
use super::repo::{self, FileChange};

/// Commits listed at most; the UI says when there are more.
const MAX_COMMITS: usize = 500;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    /// The commit the files are compared from: where the two split, or the
    /// base itself.
    pub from: String,
    /// The commit they're compared to.
    pub to: String,
    /// The two have no commit in common, as far as this clone knows.
    pub unrelated: bool,
    /// This clone doesn't have every commit, so they may have one after all,
    /// and the counts may be off.
    pub shallow: bool,
    /// Commits `head` has and `base` doesn't, newest first.
    pub commits: Vec<Commit>,
    /// How many of those there are in all.
    pub ahead: usize,
    /// How many commits `base` has that `head` doesn't.
    pub behind: usize,
    pub files: Vec<FileChange>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub id: String,
    pub summary: String,
    pub author: String,
    /// Author time, seconds since the Unix epoch.
    pub time: i64,
}

/// Compares `head` with `base`, each a ref, a commit or anything else git
/// takes for one. The files are those `head` changed since the two split, as
/// in a pull request, or with `direct` all those that differ between them.
pub fn compare(dir: &Path, base: &str, head: &str, direct: bool) -> Result<Comparison> {
    let (base, head) = (commit_id(dir, base)?, commit_id(dir, head)?);
    // Exit code 1: they have none.
    let out = cli::run(dir, Access::Read, &["merge-base", &base, &head], None, &[1])?;
    let split = String::from_utf8_lossy(&out).trim().to_owned();
    let unrelated = split.is_empty();

    let shallow = cli::read(dir, &["rev-parse", "--is-shallow-repository"])?;
    let shallow = shallow.trim_ascii() == b"true";

    let count = cli::read(
        dir,
        &[
            "rev-list",
            "--left-right",
            "--count",
            &format!("{base}...{head}"),
        ],
    )?;
    let count = String::from_utf8_lossy(&count);
    let mut counts = count.split_whitespace().map(|n| n.parse().unwrap_or(0));
    let (behind, ahead) = (counts.next().unwrap_or(0), counts.next().unwrap_or(0));

    let from = if direct || unrelated {
        base.clone()
    } else {
        split
    };
    let log = cli::read(
        dir,
        &[
            "log",
            "-z",
            "--format=%H%x1f%s%x1f%an%x1f%at",
            &format!("--max-count={MAX_COMMITS}"),
            &format!("{base}..{head}"),
        ],
    )?;
    let commits = String::from_utf8_lossy(&log)
        .split('\0')
        .filter_map(|entry| {
            let mut parts = entry.split('\x1f');
            Some(Commit {
                id: parts.next().filter(|id| !id.is_empty())?.to_owned(),
                summary: parts.next()?.to_owned(),
                author: parts.next()?.to_owned(),
                time: parts.next()?.trim().parse().ok()?,
            })
        })
        .collect();
    Ok(Comparison {
        files: repo::changed_between(dir, &from, &head)?,
        from,
        to: head,
        unrelated,
        shallow,
        commits,
        ahead,
        behind,
    })
}

/// The commit `rev` stands for.
fn commit_id(dir: &Path, rev: &str) -> Result<String> {
    let rev = rev.trim();
    // Git would read it as an option.
    if rev.is_empty() || rev.starts_with('-') {
        bail!("\"{rev}\" isn't a branch, tag or commit");
    }
    let spec = format!("{rev}^{{commit}}");
    match cli::read(dir, &["rev-parse", "--verify", "--quiet", &spec]) {
        Ok(out) => Ok(String::from_utf8_lossy(&out).trim().to_owned()),
        Err(_) => bail!("there's no branch, tag or commit \"{rev}\" here"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::diff;
    use crate::git::repo::FileStatus;
    use crate::git::test_support::{commit, git, temp_repo};

    /// `main` and `dev` with a commit each after the one they share.
    fn split(name: &str) -> std::path::PathBuf {
        let dir = temp_repo(name);
        commit(&dir, "shared.txt", "one\ntwo\n", "first", 1);
        git(&dir, &["switch", "-q", "-c", "dev"]);
        commit(&dir, "dev.txt", "dev\n", "on dev", 2);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "main.txt", "main\n", "on main", 3);
        dir
    }

    #[test]
    fn lists_what_a_branch_has_since_it_split() {
        let dir = split("compare");
        let c = compare(&dir, "main", "refs/heads/dev", false).unwrap();
        assert_eq!((c.ahead, c.behind, c.unrelated), (1, 1, false));
        assert_eq!(c.commits[0].summary, "on dev");
        assert_eq!(c.commits[0].time, 2);
        let files: Vec<_> = c
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.status))
            .collect();
        assert_eq!(files, [("dev.txt", FileStatus::Added)]);

        let c = compare(&dir, "main", "dev", true).unwrap();
        let files: Vec<_> = c
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.status))
            .collect();
        assert_eq!(
            files,
            [
                ("dev.txt", FileStatus::Added),
                ("main.txt", FileStatus::Deleted)
            ]
        );
        let d = diff::range_file(&dir, &c.from, &c.to, "main.txt", None, false).unwrap();
        assert_eq!(d.hunks[0].lines[0].text, "main");
        assert!(!d.line_ops);
    }

    #[test]
    fn compares_the_same_commit_and_unrelated_ones() {
        let dir = split("compare-unrelated");
        let c = compare(&dir, "main", "HEAD", false).unwrap();
        assert_eq!((c.ahead, c.behind), (0, 0));
        assert!(c.commits.is_empty() && c.files.is_empty());
        git(&dir, &["switch", "-q", "--orphan", "other"]);
        commit(&dir, "other.txt", "x\n", "other", 4);
        let c = compare(&dir, "main", "other", false).unwrap();
        assert!(c.unrelated);
        assert_eq!(c.files.len(), 3);
    }

    #[test]
    fn refuses_what_is_not_a_commit() {
        let dir = split("compare-bad");
        for rev in ["", "--all", "nope", "HEAD:shared.txt"] {
            assert!(compare(&dir, "main", rev, false).is_err(), "{rev}");
        }
    }

    #[test]
    fn says_when_the_clone_is_shallow() {
        let dir = split("compare-shallow");
        git(&dir, &["config", "log.showSignature", "true"]);
        assert!(!compare(&dir, "main", "dev", false).unwrap().shallow);
        // As if only the latest commit of each had been fetched.
        let tips = git(&dir, &["rev-parse", "main", "dev"]);
        std::fs::write(dir.join(".git/shallow"), format!("{tips}\n")).unwrap();
        let c = compare(&dir, "main", "dev", false).unwrap();
        assert!(c.shallow && c.unrelated);
    }
}
