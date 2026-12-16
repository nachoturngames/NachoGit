//! Finding commits nothing points to any more: left behind by a reset, an
//! amend, a rebase or a deleted branch, or a stash that was dropped. Git keeps
//! them for a while, so they can be brought back.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli;

/// Lost commits listed at most.
const MAX_LISTED: usize = 200;

/// Lost commits read at most, to find which of them to list.
const MAX_READ: usize = 5_000;

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Lost {
    /// The last commit of each line of work that was lost, the most recently
    /// lost first.
    pub commits: Vec<LostCommit>,
    /// There are more than are listed.
    pub truncated: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LostCommit {
    pub id: String,
    pub summary: String,
    pub author: String,
    /// When it was made, seconds since the Unix epoch.
    pub time: i64,
    /// How many commits would come back with it, itself included.
    pub count: usize,
    /// Whether it's a stash that was dropped.
    pub stash: bool,
    /// What HEAD did when it moved off this commit, if it was ever on it.
    pub left: Option<Left>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Left {
    /// What the reflog says, such as `reset: moving to HEAD~1`.
    pub action: String,
    /// Seconds since the Unix epoch.
    pub time: i64,
}

const FORMAT: &str = "--format=%H%x1f%P%x1f%an%x1f%ct%x1f%s";

struct Entry {
    parents: Vec<String>,
    author: String,
    time: i64,
    summary: String,
}

/// The lost commits the reflogs know of. With `deep`, goes through every
/// object instead, which also finds dropped stashes and branches that were
/// never checked out here, but can take minutes in a large repository.
pub fn lost(dir: &Path, deep: bool) -> Result<Lost> {
    let log = if deep {
        let out = cli::read(
            dir,
            &[
                "fsck",
                "--unreachable",
                "--no-reflogs",
                "--connectivity-only",
                "--no-progress",
            ],
        )?;
        let ids: String = String::from_utf8_lossy(&out)
            .lines()
            .filter_map(|line| line.strip_prefix("unreachable commit "))
            // Not with `--max-count`, which makes `--no-walk` walk after all.
            .take(MAX_READ)
            .map(|id| format!("{id}\n"))
            .collect();
        if ids.is_empty() {
            return Ok(Lost {
                commits: Vec::new(),
                truncated: false,
            });
        }
        let args = ["log", "-z", "--no-walk", "--stdin", FORMAT];
        cli::run(dir, cli::Access::Read, &args, Some(ids.as_bytes()), &[])?
    } else {
        let max = format!("--max-count={MAX_READ}");
        // `--all` is every ref and the HEAD of every worktree.
        let args = [
            "log",
            "-z",
            "--ignore-missing",
            FORMAT,
            &max,
            "--reflog",
            "--not",
            "--all",
        ];
        cli::read(dir, &args)?
    };
    let text = String::from_utf8_lossy(&log);
    let entries: HashMap<String, Entry> = text.split('\0').filter_map(parse).collect();

    // What another lost commit builds on comes back along with that one.
    let built_on: HashSet<&str> = entries
        .values()
        .flat_map(|e| e.parents.iter().map(String::as_str))
        .collect();
    let left = left_behind(dir);
    let mut commits: Vec<LostCommit> = entries
        .iter()
        .filter(|(id, _)| !built_on.contains(id.as_str()))
        .map(|(id, e)| {
            let stash = is_stash(e);
            LostCommit {
                id: id.clone(),
                summary: e.summary.clone(),
                author: e.author.clone(),
                time: e.time,
                count: if stash { 1 } else { count(id, &entries) },
                stash,
                left: left.get(id).cloned(),
            }
        })
        .collect();
    let when = |c: &LostCommit| c.left.as_ref().map_or(c.time, |l| l.time);
    commits.sort_by(|a, b| when(b).cmp(&when(a)).then_with(|| a.id.cmp(&b.id)));
    let truncated = commits.len() > MAX_LISTED || entries.len() >= MAX_READ;
    commits.truncate(MAX_LISTED);
    Ok(Lost { commits, truncated })
}

fn parse(entry: &str) -> Option<(String, Entry)> {
    let mut parts = entry.trim_start_matches('\n').splitn(5, '\x1f');
    let id = parts.next().filter(|id| !id.is_empty())?.to_owned();
    Some((
        id,
        Entry {
            parents: parts
                .next()?
                .split_whitespace()
                .map(str::to_owned)
                .collect(),
            author: parts.next()?.to_owned(),
            time: parts.next()?.parse().ok()?,
            summary: parts.next()?.to_owned(),
        },
    ))
}

/// Whether a commit is one `git stash` made: on top of the commit it was made
/// on, another with the index, and maybe one with new files.
fn is_stash(e: &Entry) -> bool {
    matches!(e.parents.len(), 2 | 3)
        && (e.summary.starts_with("WIP on ") || e.summary.starts_with("On "))
}

/// How many of `entries` are reached from `tip`, itself included.
fn count(tip: &str, entries: &HashMap<String, Entry>) -> usize {
    let mut seen = HashSet::from([tip]);
    let mut next = vec![tip];
    while let Some(id) = next.pop() {
        for parent in entries.get(id).map_or(&[][..], |e| &e.parents) {
            if entries.contains_key(parent) && seen.insert(parent) {
                next.push(parent);
            }
        }
    }
    seen.len()
}

/// What HEAD did last when it moved off each commit it has been on.
fn left_behind(dir: &Path) -> HashMap<String, Left> {
    let mut left = HashMap::new();
    let args = [
        "log",
        "-g",
        "-z",
        "--date=unix",
        "--format=%H%x1f%gd%x1f%gs",
        "HEAD",
    ];
    // No reflog, or no commits yet: there's nothing to say then.
    let Ok(out) = cli::read(dir, &args) else {
        return left;
    };
    // Newest first, so what moved HEAD off an entry's commit is the one before it.
    let mut after: Option<Left> = None;
    for entry in String::from_utf8_lossy(&out).split('\0') {
        let mut parts = entry.splitn(3, '\x1f');
        let (Some(id), Some(when), Some(action)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let Some(after) = after.take() {
            left.entry(id.to_owned()).or_insert(after);
        }
        // `HEAD@{1700000000}`
        let time = when
            .rsplit_once("@{")
            .and_then(|(_, t)| t.strip_suffix('}')?.parse().ok());
        after = time.map(|time| Left {
            action: action.to_owned(),
            time,
        });
    }
    left
}

/// Puts a dropped stash back on top of the stash list.
pub fn restore_stash(dir: &Path, id: &str) -> Result<()> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!("{id} isn't a commit id");
    }
    let log = cli::read(dir, &["log", "--no-walk", FORMAT, id])?;
    let text = String::from_utf8_lossy(&log);
    let Some((id, entry)) = parse(text.trim_end()).filter(|(_, e)| is_stash(e)) else {
        bail!("that commit isn't a stash");
    };
    cli::write(
        dir,
        &["stash", "store", "-q", "-m", &entry.summary, &id],
        None,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};

    #[test]
    fn finds_what_a_reset_left_behind() {
        let dir = temp_repo("recover-reset");
        commit(&dir, "a.txt", "1\n", "one", 1);
        assert_eq!(lost(&dir, false).unwrap().commits, []);
        commit(&dir, "a.txt", "2\n", "two", 2);
        commit(&dir, "a.txt", "3\n", "three", 3);
        let tip = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["reset", "-q", "--hard", "HEAD~2"]);

        for deep in [false, true] {
            let found = lost(&dir, deep).unwrap();
            let [c] = found.commits.as_slice() else {
                panic!("{found:?}");
            };
            assert_eq!((c.id.as_str(), c.count, c.stash), (tip.as_str(), 2, false));
            let left = c.left.as_ref().unwrap();
            assert!(left.action.starts_with("reset: moving to"), "{left:?}");
        }
        // Once something points to it, it isn't lost.
        git(&dir, &["branch", "back", &tip]);
        assert_eq!(lost(&dir, false).unwrap().commits, []);
        assert_eq!(lost(&dir, true).unwrap().commits, []);
    }

    #[test]
    fn finds_amended_commits_and_deleted_branches() {
        let dir = temp_repo("recover-amend");
        commit(&dir, "a.txt", "1\n", "one", 1);
        commit(&dir, "a.txt", "2\n", "before", 2);
        git(&dir, &["commit", "-q", "--amend", "-m", "after"]);
        git(&dir, &["switch", "-q", "-c", "gone"]);
        commit(&dir, "b.txt", "b\n", "on gone", 3);
        git(&dir, &["switch", "-q", "main"]);
        git(&dir, &["branch", "-q", "-D", "gone"]);
        let found = lost(&dir, false).unwrap();
        let mut names: Vec<_> = found.commits.iter().map(|c| c.summary.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["before", "on gone"]);
        let before = found.commits.iter().find(|c| c.summary == "before");
        let left = before.unwrap().left.as_ref().unwrap();
        assert_eq!(left.action, "commit (amend): after");
    }

    #[test]
    fn finds_a_dropped_stash_and_puts_it_back() {
        let dir = temp_repo("recover-stash");
        commit(&dir, "a.txt", "1\n", "one", 1);
        std::fs::write(dir.join("a.txt"), "edited\n").unwrap();
        std::fs::write(dir.join("new.txt"), "new\n").unwrap();
        git(&dir, &["stash", "push", "-q", "-u", "-m", "mine"]);
        git(&dir, &["stash", "drop", "-q"]);
        // Dropping the last one takes the stash's reflog along.
        assert_eq!(lost(&dir, false).unwrap().commits, []);
        let found = lost(&dir, true).unwrap();
        let [c] = found.commits.as_slice() else {
            panic!("{found:?}");
        };
        assert!(c.stash && c.count == 1);
        assert_eq!(c.summary, "On main: mine");

        restore_stash(&dir, &c.id).unwrap();
        assert_eq!(git(&dir, &["stash", "list"]), "stash@{0}: On main: mine");
        assert_eq!(lost(&dir, true).unwrap().commits, []);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        assert!(restore_stash(&dir, &head).is_err());
        assert!(restore_stash(&dir, "--all").is_err());
    }

    #[test]
    fn has_nothing_to_find_before_the_first_commit() {
        let dir = temp_repo("recover-empty");
        assert_eq!(lost(&dir, false).unwrap().commits, []);
        assert_eq!(lost(&dir, true).unwrap().commits, []);
    }
}
