//! Finding commits nothing points to any more: left behind by a reset, an
//! amend, a rebase or a deleted branch, or a stash that was dropped. Git keeps
//! them for a while, so they can be brought back.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli::{self, Access};
use super::rebase;

/// Lost commits listed at most.
const MAX_LISTED: usize = 200;

/// Lost commits read at most from the reflogs, to find which of them to list.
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
/// never checked out here, but can take minutes in a large repository. That
/// stops with a [`cli::Cancelled`] error once `going` returns false.
pub fn lost(dir: &Path, deep: bool, going: &mut dyn FnMut() -> bool) -> Result<Lost> {
    let stashes = stashes(dir)?;
    let mut cut = false;
    let log = if deep {
        let args = [
            "fsck",
            "--unreachable",
            "--no-reflogs",
            "--connectivity-only",
            "--no-progress",
        ];
        // Its exit code adds up what's wrong with the repository. It goes
        // through the rest all the same, and that's when this is needed most.
        let codes: Vec<i32> = (1..64).collect();
        let out = cli::read_followed_ok(dir, &args, &codes, &mut |_| going())?;
        let out = String::from_utf8_lossy(&out);
        // Only the latest stash has a ref, so git counts the rest as lost too.
        let kept = if stashes.is_empty() {
            HashSet::new()
        } else {
            reached_from(dir, &stashes).unwrap_or_else(|_| stashes.iter().cloned().collect())
        };
        let others = others_work(dir);
        let ids = out
            .lines()
            .filter_map(|line| line.strip_prefix("unreachable commit "))
            .filter(|id| !kept.contains(*id) && !others.contains(*id));
        read_each(dir, ids)?
    } else {
        let max = format!("--max-count={MAX_READ}");
        // `--all` is every ref and the HEAD of every worktree.
        let mut args = vec![
            "log",
            "-z",
            "--ignore-missing",
            FORMAT,
            &max,
            "--reflog",
            "--not",
            "--all",
        ];
        args.extend(stashes.iter().map(String::as_str));
        match cli::read(dir, &args) {
            Ok(log) => {
                cut = log.iter().filter(|&&b| b == 0).count() + 1 >= MAX_READ;
                log
            }
            // A commit that one of them builds on is gone. Those still here
            // can be listed without following them.
            Err(e) => {
                log::warn!("couldn't follow the reflogs: {e:#}");
                let kept = reached_by_refs(dir, &stashes)?;
                let seen = in_reflogs(dir)?;
                let ids: HashSet<&str> = seen
                    .iter()
                    .map(String::as_str)
                    .filter(|id| !kept.contains(*id))
                    .collect();
                read_each(dir, ids.into_iter())?
            }
        }
    };
    let text = String::from_utf8_lossy(&log);
    let entries: HashMap<String, Entry> = text
        .split('\0')
        .filter_map(parse)
        .filter(|(_, e)| e.summary != rebase::STAGED)
        .collect();

    // Two stashes made in the same second can share the commit with the index,
    // and then it isn't lost when only one of them is.
    let shared: HashSet<&str> = entries
        .values()
        .filter(|e| could_be_stash(e) && !entries.contains_key(&e.parents[1]))
        .map(|e| e.parents[1].as_str())
        .collect();
    let shared = read_each(dir, shared.into_iter())?;
    let shared = String::from_utf8_lossy(&shared);
    let shared: HashMap<String, Entry> = shared.split('\0').filter_map(parse).collect();
    let mut indexes = index_commits(&entries);
    indexes.extend(index_commits(&shared));

    // What another lost commit builds on comes back along with that one. Not
    // with a stash, though: putting that back doesn't put back the commit it
    // was made on, only what git made to keep it.
    let of_stash: HashSet<&str> = entries
        .values()
        .filter(|e| is_stash(e, &indexes))
        .flat_map(|e| e.parents[1..].iter().map(String::as_str))
        .collect();
    let built_on: HashSet<&str> = entries
        .iter()
        .filter(|(id, e)| !of_stash.contains(id.as_str()) && !is_stash(e, &indexes))
        .flat_map(|(_, e)| e.parents.iter().map(String::as_str))
        .chain(of_stash.iter().copied())
        .collect();
    let left = left_behind(dir);
    let mut commits: Vec<LostCommit> = entries
        .iter()
        .filter(|(id, _)| !built_on.contains(id.as_str()))
        .map(|(id, e)| {
            let stash = is_stash(e, &indexes);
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
    let truncated = commits.len() > MAX_LISTED || cut;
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

/// The commits in the stash list.
fn stashes(dir: &Path) -> Result<Vec<String>> {
    let args = ["rev-parse", "-q", "--verify", "refs/stash"];
    if cli::run(dir, Access::Read, &args, None, &[1])?.is_empty() {
        return Ok(Vec::new());
    }
    let out = cli::read(dir, &["log", "-g", "--format=%H", "refs/stash"])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect())
}

/// `ids` and every commit they build on that no ref has.
fn reached_from(dir: &Path, ids: &[String]) -> Result<HashSet<String>> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let mut args = vec!["rev-list", "--ignore-missing"];
    args.extend(ids.iter().map(String::as_str));
    args.extend(["--not", "--all"]);
    let out = cli::read(dir, &args)?;
    let mut all: HashSet<String> = ids.iter().cloned().collect();
    all.extend(String::from_utf8_lossy(&out).lines().map(str::to_owned));
    Ok(all)
}

/// How many commits [`not_lost`] keeps track of.
const MAX_FETCHED: usize = 500;

fn fetched_file(dir: &Path) -> Result<std::path::PathBuf> {
    let out = cli::read(dir, &["rev-parse", "--git-common-dir"])?;
    let common = String::from_utf8_lossy(&out);
    Ok(dir
        .join(common.trim_end_matches(['\n', '\r']))
        .join("nachogit-fetched"))
}

/// Remembers that `id` was fetched to look at, with no ref to it, so it isn't
/// taken for work that was lost.
pub fn not_lost(dir: &Path, id: &str) {
    let write = || -> Result<()> {
        let path = fetched_file(dir)?;
        let before = std::fs::read_to_string(&path).unwrap_or_default();
        let mut ids: Vec<&str> = before.lines().filter(|l| *l != id).collect();
        ids.push(id);
        let from = ids.len().saturating_sub(MAX_FETCHED);
        std::fs::write(path, ids[from..].join("\n") + "\n")?;
        Ok(())
    };
    if let Err(e) = write() {
        log::warn!("couldn't note a fetched commit: {e:#}");
    }
}

/// The commits that were only ever fetched to look at: those never checked
/// out here.
fn others_work(dir: &Path) -> HashSet<String> {
    let find = || -> Result<HashSet<String>> {
        let Ok(text) = std::fs::read_to_string(fetched_file(dir)?) else {
            return Ok(HashSet::new());
        };
        let ids: Vec<String> = text
            .lines()
            .filter(|l| is_id(l))
            .map(str::to_owned)
            .collect();
        let mut theirs = reached_from(dir, &ids)?;
        for id in in_reflogs(dir)? {
            theirs.remove(&id);
        }
        Ok(theirs)
    };
    find().unwrap_or_default()
}

/// Every commit the refs and `stashes` have, leaving out refs that are broken.
fn reached_by_refs(dir: &Path, stashes: &[String]) -> Result<HashSet<String>> {
    let args = ["for-each-ref", "--format=%(objectname)"];
    // It names the broken ones and goes on.
    let refs = cli::run(dir, Access::Read, &args, None, &[1, 128])?;
    let mut tips = String::from_utf8_lossy(&refs).into_owned();
    tips.push_str("HEAD\n");
    tips.extend(stashes.iter().map(|id| format!("{id}\n")));
    let args = ["rev-list", "--ignore-missing", "--stdin"];
    let out = cli::run(dir, Access::Read, &args, Some(tips.as_bytes()), &[])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect())
}

/// The ids in every reflog, read without git, which gives up on one that
/// names a commit that's gone.
fn in_reflogs(dir: &Path) -> Result<HashSet<String>> {
    let mut ids = HashSet::new();
    for which in ["--absolute-git-dir", "--git-common-dir"] {
        let out = cli::read(dir, &["rev-parse", which])?;
        let out = String::from_utf8_lossy(&out);
        let mut next = vec![dir.join(out.trim_end_matches(['\n', '\r'])).join("logs")];
        while let Some(path) = next.pop() {
            if let Ok(entries) = std::fs::read_dir(&path) {
                next.extend(entries.flatten().map(|e| e.path()));
            } else if let Ok(log) = std::fs::read(&path) {
                // `<old id> <new id> <who and when>\t<what>`
                let log = String::from_utf8_lossy(&log);
                ids.extend(log.lines().flat_map(|line| {
                    line.split(' ')
                        .take(2)
                        .filter(|id| is_id(id))
                        .map(str::to_owned)
                }));
            }
        }
    }
    Ok(ids)
}

/// Whether a reflog's `text` is a commit's id, and not the zeros for none.
fn is_id(text: &str) -> bool {
    text.len() >= 40
        && text.bytes().all(|b| b.is_ascii_hexdigit())
        && text.bytes().any(|b| b != b'0')
}

/// Reads the commits at `ids` in [`FORMAT`], and none that they build on.
fn read_each<'a>(dir: &Path, ids: impl Iterator<Item = &'a str>) -> Result<Vec<u8>> {
    let ids: String = ids.map(|id| format!("{id}\n")).collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let args = [
        "log",
        "-z",
        "--no-walk",
        "--ignore-missing",
        "--stdin",
        FORMAT,
    ];
    cli::run(dir, Access::Read, &args, Some(ids.as_bytes()), &[])
}

/// Whether a commit is one `git stash` made: on top of the commit it was made
/// on, another with the index, and maybe one with new files. `indexes` are the
/// commits made for an index.
fn is_stash(e: &Entry, indexes: &HashSet<&str>) -> bool {
    could_be_stash(e) && indexes.contains(e.parents[1].as_str())
}

/// The commits that `git stash` made for what was staged.
fn index_commits(entries: &HashMap<String, Entry>) -> HashSet<&str> {
    let made = entries
        .iter()
        .filter(|(_, e)| e.summary.starts_with("index on "));
    made.map(|(id, _)| id.as_str()).collect()
}

fn could_be_stash(e: &Entry) -> bool {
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
    let index = format!("{id}^2");
    // Fails for a commit that isn't a merge.
    let Ok(log) = cli::read(dir, &["log", "-z", "--no-walk", FORMAT, id, &index]) else {
        bail!("that commit isn't a stash");
    };
    let text = String::from_utf8_lossy(&log);
    let entries: HashMap<String, Entry> = text.split('\0').filter_map(parse).collect();
    let Some((id, entry)) = entries
        .iter()
        .find(|(_, e)| is_stash(e, &index_commits(&entries)))
    else {
        bail!("that commit isn't a stash");
    };
    if stashes(dir)?.contains(id) {
        bail!("that stash is in the list already");
    }
    cli::write(
        dir,
        &["stash", "store", "-q", "-m", &entry.summary, id],
        None,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo;
    use crate::git::test_support::{commit, git, temp_repo};

    fn lost(dir: &Path, deep: bool) -> Result<Lost> {
        super::lost(dir, deep, &mut || true)
    }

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

    fn stash(dir: &Path, text: &str) {
        std::fs::write(dir.join("a.txt"), text).unwrap();
        git(dir, &["stash", "push", "-q", "-m", text.trim()]);
    }

    #[test]
    fn leaves_out_every_stash_still_in_the_list() {
        let dir = temp_repo("recover-stashes-kept");
        commit(&dir, "a.txt", "1\n", "one", 1);
        for text in ["first\n", "second\n", "third\n"] {
            stash(&dir, text);
        }
        for deep in [false, true] {
            assert_eq!(lost(&dir, deep).unwrap().commits, [], "{deep}");
        }
        let id = git(&dir, &["rev-parse", "stash@{1}"]);
        assert!(restore_stash(&dir, &id).is_err());
        git(&dir, &["stash", "drop", "-q", "stash@{1}"]);
        let found = lost(&dir, true).unwrap();
        assert_eq!(found.commits.len(), 1);
        assert_eq!(found.commits[0].id, id);
    }

    #[test]
    fn a_dropped_stash_does_not_hide_the_commit_it_was_made_on() {
        let dir = temp_repo("recover-under-stash");
        commit(&dir, "a.txt", "1\n", "one", 1);
        commit(&dir, "a.txt", "2\n", "lost work", 2);
        stash(&dir, "edited\n");
        git(&dir, &["stash", "drop", "-q"]);
        git(&dir, &["reset", "-q", "--hard", "HEAD~1"]);
        let found = lost(&dir, true).unwrap();
        let mut names: Vec<_> = found.commits.iter().map(|c| c.summary.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["On main: edited", "lost work"]);
    }

    #[test]
    fn a_merge_named_like_a_stash_is_not_one() {
        let dir = temp_repo("recover-merge");
        commit(&dir, "a.txt", "1\n", "one", 1);
        git(&dir, &["switch", "-q", "-c", "side"]);
        commit(&dir, "b.txt", "b\n", "side", 2);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "c.txt", "c\n", "main", 3);
        git(
            &dir,
            &["merge", "-q", "-m", "On Windows, fix paths", "side"],
        );
        let id = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["reset", "-q", "--hard", "HEAD~1"]);
        let found = lost(&dir, false).unwrap();
        assert!(!found.commits[0].stash);
        assert!(restore_stash(&dir, &id).is_err());
    }

    #[test]
    fn finds_what_it_can_in_a_damaged_repository() {
        let dir = temp_repo("recover-damaged");
        commit(&dir, "a.txt", "1\n", "one", 1);
        commit(&dir, "a.txt", "2\n", "gone", 2);
        let gone = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "3\n", "still here", 3);
        git(&dir, &["reset", "-q", "--hard", "HEAD~2"]);
        std::fs::write(dir.join(".git/refs/heads/bad"), "nonsense\n").unwrap();
        let object = dir.join(".git/objects").join(&gone[..2]).join(&gone[2..]);
        std::fs::remove_file(object).unwrap();
        for deep in [false, true] {
            let found = lost(&dir, deep).unwrap();
            let names: Vec<_> = found.commits.iter().map(|c| c.summary.as_str()).collect();
            assert_eq!(names, ["still here"], "{deep}");
        }
    }

    #[test]
    fn a_dropped_stash_shows_its_new_files() {
        let dir = temp_repo("recover-stash-new");
        commit(&dir, "a.txt", "1\n", "one", 1);
        std::fs::write(dir.join("new.txt"), "new\n").unwrap();
        git(&dir, &["stash", "push", "-q", "-u"]);
        let id = git(&dir, &["rev-parse", "stash@{0}"]);
        git(&dir, &["stash", "drop", "-q"]);
        let files = repo::commit_details(&dir, &id).unwrap().files.unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "new.txt");
    }

    #[test]
    fn a_deep_search_can_be_stopped() {
        let dir = temp_repo("recover-stop");
        commit(&dir, "a.txt", "1\n", "one", 1);
        let result = super::lost(&dir, true, &mut || false);
        // It may have been done before it was asked.
        assert!(result.is_ok() || result.unwrap_err().is::<cli::Cancelled>());
    }

    #[test]
    fn knows_a_stash_that_shares_its_index_with_one_thats_kept() {
        let dir = temp_repo("recover-shared-index");
        commit(&dir, "a.txt", "a\n", "first", 1_000);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        let tree = git(&dir, &["rev-parse", "HEAD^{tree}"]);
        let index = git(
            &dir,
            &["commit-tree", &tree, "-p", &base, "-m", "index on main: x"],
        );
        let make = |what: &str| {
            let args = ["commit-tree", &tree, "-p", &base, "-p", &index, "-m", what];
            git(&dir, &args)
        };
        let (dropped, kept) = (make("On main: dropped"), make("On main: kept"));
        git(&dir, &["stash", "store", "-m", "On main: kept", &kept]);
        let found = lost(&dir, true).unwrap().commits;
        let found: Vec<_> = found.iter().map(|c| (c.id.as_str(), c.stash)).collect();
        assert_eq!(found, [(dropped.as_str(), true)]);
    }
}
