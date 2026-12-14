//! One file's past: the commits that changed it, following renames, and
//! blame, which commit last changed each of its lines.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli;
use super::index::refuse_lossy_name;
use super::repo::FileStatus;

/// The most commits a file's history lists.
const MAX_HISTORY: usize = 2_000;

/// The most lines blame shows; past this the file is cut short.
const MAX_BLAME_LINES: usize = 20_000;

/// The most file names `tracked_files` returns.
const MAX_FILES: usize = 100_000;

/// The files git tracks, for finding one by name.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TrackedFiles {
    pub files: Vec<String>,
    /// The repository tracks more files than are listed.
    pub truncated: bool,
}

/// The files in the index, in git's order. A name that isn't valid UTF-8 is
/// left out: history and blame can't be asked for it by name.
pub fn tracked_files(dir: &Path) -> Result<TrackedFiles> {
    let out = cli::read(dir, &["ls-files", "-z"])?;
    let mut files: Vec<String> = Vec::new();
    let mut truncated = false;
    for name in out.split(|&b| b == 0).filter(|n| !n.is_empty()) {
        let Ok(name) = std::str::from_utf8(name) else {
            continue;
        };
        // A conflicted file is listed once per stage.
        if files.last().is_some_and(|last| last == name) {
            continue;
        }
        if files.len() == MAX_FILES {
            truncated = true;
            break;
        }
        files.push(name.to_owned());
    }
    Ok(TrackedFiles { files, truncated })
}

/// The commits that changed a file, newest first.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileHistory {
    pub entries: Vec<HistoryEntry>,
    /// More commits changed the file than are listed.
    pub truncated: bool,
}

/// A commit that changed the file, and what the file was called in it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub summary: String,
    pub author: String,
    pub email: String,
    /// Author time, in seconds since the epoch.
    pub time: i64,
    /// The file's path in this commit.
    pub path: String,
    /// Its path before, when this commit renamed or copied it.
    pub old_path: Option<String>,
    pub status: FileStatus,
}

/// Which commit last changed each line of a file.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Blame {
    /// Each commit named by a line, once.
    pub commits: Vec<BlameCommit>,
    /// The file's lines in order; line numbers start at 1.
    pub lines: Vec<BlameLine>,
    /// The file has more lines than are shown.
    pub truncated: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommit {
    pub id: String,
    pub summary: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    /// Lines changed in the working folder and not committed yet.
    pub uncommitted: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    /// Index into `commits`.
    pub commit: usize,
    pub text: String,
}

/// The commits reachable from HEAD that changed `path`, following it back
/// through renames.
pub fn file_history(dir: &Path, path: &str) -> Result<FileHistory> {
    refuse_lossy_name(path)?;
    let count = format!("--max-count={}", MAX_HISTORY + 1);
    let out = match cli::read(
        dir,
        &[
            "log",
            "--follow",
            "-z",
            "-M",
            "--name-status",
            "--no-ext-diff",
            &count,
            "--format=%x1e%H%x1f%an%x1f%ae%x1f%at%x1f%s",
            "--",
            path,
        ],
    ) {
        Ok(out) => out,
        // No commits yet, so nothing has a history.
        Err(_) if cli::read(dir, &["rev-parse", "-q", "--verify", "HEAD"]).is_err() => {
            return Ok(FileHistory {
                entries: Vec::new(),
                truncated: false,
            });
        }
        Err(e) => return Err(e),
    };
    let mut entries = parse_log(&String::from_utf8_lossy(&out), path);
    let truncated = entries.len() > MAX_HISTORY;
    entries.truncate(MAX_HISTORY);
    Ok(FileHistory { entries, truncated })
}

/// Parses `git log -z --name-status` with the format above. Each commit is
/// `\x1e` then its fields split by `\x1f` and ended by NUL, then a line
/// break and its file entries: a status, then one path, or two for a rename
/// or copy, each ended by NUL.
fn parse_log(text: &str, path: &str) -> Vec<HistoryEntry> {
    // The path the file had in the commit before (newer than) this one.
    let mut current = path.to_owned();
    let mut entries = Vec::new();
    for record in text.split('\x1e').skip(1) {
        let Some((head, files)) = record.split_once('\0') else {
            continue;
        };
        let mut fields = head.split('\x1f');
        let (Some(id), Some(author), Some(email), Some(time), Some(summary)) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            continue;
        };
        let mut parts = files.trim_start_matches('\n').split('\0');
        let (status, file, old_path) = match parts.next() {
            Some(code) if code.starts_with('R') || code.starts_with('C') => {
                let old = parts.next().unwrap_or_default().to_owned();
                let new = parts.next().unwrap_or_default().to_owned();
                let status = if code.starts_with('R') {
                    FileStatus::Renamed
                } else {
                    FileStatus::Copied
                };
                (status, new, Some(old))
            }
            Some(code) if !code.is_empty() => {
                let status = match code {
                    "A" => FileStatus::Added,
                    "D" => FileStatus::Deleted,
                    _ => FileStatus::Modified,
                };
                let file = parts.next().unwrap_or(current.as_str()).to_owned();
                (status, file, None)
            }
            // A merge lists no files; the file kept its name.
            _ => (FileStatus::Modified, current.clone(), None),
        };
        if let Some(old) = &old_path {
            current.clone_from(old);
        } else {
            current.clone_from(&file);
        }
        entries.push(HistoryEntry {
            id: id.to_owned(),
            summary: summary.to_owned(),
            author: author.to_owned(),
            email: email.to_owned(),
            time: time.parse().unwrap_or(0),
            path: file,
            old_path,
            status,
        });
    }
    entries
}

/// Blames `path` as it is in commit `rev`, or as it is in the working
/// folder when `rev` is None, uncommitted lines included.
pub fn blame(dir: &Path, path: &str, rev: Option<&str>) -> Result<Blame> {
    refuse_lossy_name(path)?;
    let mut args = vec!["blame", "--porcelain"];
    if let Some(rev) = rev {
        if rev.starts_with('-') {
            bail!("{rev} isn't a commit");
        }
        args.push(rev);
    }
    args.extend(["--", path]);
    let out = cli::read(dir, &args)?;
    let blame = parse_blame(&out)?;
    if blame.lines.iter().any(|l| l.text.contains('\0')) {
        bail!("{path} is a binary file, so it has no lines to blame");
    }
    Ok(blame)
}

/// Parses `git blame --porcelain`. Each group of lines starts with
/// `<commit> <old line> <new line> [<count>]`; the first time a commit
/// appears, `key value` headers about it follow; each line of the file
/// comes after a tab.
fn parse_blame(out: &[u8]) -> Result<Blame> {
    let mut commits: Vec<BlameCommit> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut lines = Vec::new();
    let mut current: Option<usize> = None;
    let mut truncated = false;

    for raw in out.split(|&b| b == b'\n') {
        if let Some(content) = raw.strip_prefix(b"\t") {
            let Some(commit) = current else {
                bail!("git blame gave a line before its commit");
            };
            if lines.len() == MAX_BLAME_LINES {
                truncated = true;
                break;
            }
            let content = content.strip_suffix(b"\r").unwrap_or(content);
            lines.push(BlameLine {
                commit,
                text: String::from_utf8_lossy(content).into_owned(),
            });
            continue;
        }
        let line = String::from_utf8_lossy(raw);
        let (first, rest) = line.split_once(' ').unwrap_or((&line, ""));
        if is_object_id(first) {
            let next = commits.len();
            let i = *index.entry(first.to_owned()).or_insert(next);
            if i == next {
                commits.push(BlameCommit {
                    id: first.to_owned(),
                    summary: String::new(),
                    author: String::new(),
                    email: String::new(),
                    time: 0,
                    uncommitted: first.bytes().all(|b| b == b'0'),
                });
            }
            current = Some(i);
            continue;
        }
        let Some(c) = current.and_then(|i| commits.get_mut(i)) else {
            continue;
        };
        match first {
            "author" => rest.clone_into(&mut c.author),
            "author-mail" => {
                c.email = rest
                    .trim_start_matches('<')
                    .trim_end_matches('>')
                    .to_owned();
            }
            "author-time" => c.time = rest.parse().unwrap_or(0),
            "summary" => rest.clone_into(&mut c.summary),
            _ => {}
        }
    }
    Ok(Blame {
        commits,
        lines,
        truncated,
    })
}

/// A full SHA-1 or SHA-256 object id.
fn is_object_id(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    fn head(dir: &Path) -> String {
        git(dir, &["rev-parse", "HEAD"]).trim().to_owned()
    }

    #[test]
    fn lists_tracked_files_once_each() {
        let dir = temp_repo("tracked-files");
        commit(&dir, "b.txt", "b\n", "one", 1);
        fs::create_dir_all(dir.join("sub")).unwrap();
        commit(&dir, "sub/a b.txt", "a\n", "two", 2);
        fs::write(dir.join("untracked.txt"), "u\n").unwrap();
        let got = tracked_files(&dir).unwrap();
        assert_eq!(got.files, ["b.txt", "sub/a b.txt"]);
        assert!(!got.truncated);
    }

    #[test]
    fn parses_a_log_with_a_rename() {
        let text = "\x1ec3\x1fAna\x1fa@x\x1f30\x1ffour\0\nM\0g.txt\0\
                    \x1ec2\x1fAna\x1fa@x\x1f20\x1frename\0\nR100\0f.txt\0g.txt\0\
                    \x1ec1\x1fBo\x1fb@x\x1f10\x1fone\0\nA\0f.txt\0";
        let entries = parse_log(text, "g.txt");
        let got: Vec<_> = entries
            .iter()
            .map(|e| {
                (
                    e.id.as_str(),
                    e.path.as_str(),
                    e.old_path.as_deref(),
                    e.status,
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("c3", "g.txt", None, FileStatus::Modified),
                ("c2", "g.txt", Some("f.txt"), FileStatus::Renamed),
                ("c1", "f.txt", None, FileStatus::Added),
            ]
        );
        assert_eq!(entries[2].author, "Bo");
        assert_eq!(entries[2].time, 10);
    }

    #[test]
    fn a_merge_with_no_files_keeps_the_name() {
        let text =
            "\x1em\x1fAna\x1fa@x\x1f30\x1fMerge\0\x1ec1\x1fBo\x1fb@x\x1f10\x1fone\0\nA\0f.txt\0";
        let entries = parse_log(text, "f.txt");
        assert_eq!(entries[0].path, "f.txt");
        assert_eq!(entries[0].status, FileStatus::Modified);
        assert_eq!(entries.len(), 2);
    }

    #[test]
    fn history_follows_a_rename() {
        let dir = temp_repo("history-rename");
        commit(&dir, "f.txt", "a\nb\n", "one", 1_000);
        commit(&dir, "f.txt", "a\nb\nc\n", "two", 2_000);
        git(&dir, &["mv", "f.txt", "g.txt"]);
        git(&dir, &["commit", "-q", "-m", "rename"]);
        commit(&dir, "g.txt", "a\nB\nc\n", "four", 4_000);
        commit(&dir, "other.txt", "x\n", "unrelated", 5_000);

        let h = file_history(&dir, "g.txt").unwrap();
        assert!(!h.truncated);
        let got: Vec<_> = h
            .entries
            .iter()
            .map(|e| (e.summary.as_str(), e.path.as_str(), e.old_path.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                ("four", "g.txt", None),
                ("rename", "g.txt", Some("f.txt")),
                ("two", "f.txt", None),
                ("one", "f.txt", None),
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_of_a_new_repository_is_empty() {
        let dir = temp_repo("history-empty");
        fs::write(dir.join("f.txt"), "x\n").unwrap();
        let h = file_history(&dir, "f.txt").unwrap();
        assert!(h.entries.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn blame_names_each_lines_commit_and_uncommitted_lines() {
        let dir = temp_repo("blame-basic");
        commit(&dir, "f.txt", "a\nb\n", "one", 1_000);
        let one = head(&dir);
        commit(&dir, "f.txt", "a\nB\nc\n", "two", 2_000);
        let two = head(&dir);
        fs::write(dir.join("f.txt"), "a\nB\nc\nd\n").unwrap();

        let b = blame(&dir, "f.txt", None).unwrap();
        let got: Vec<_> = b
            .lines
            .iter()
            .map(|l| (l.text.as_str(), b.commits[l.commit].summary.as_str()))
            .collect();
        assert_eq!(got[..3], [("a", "one"), ("B", "two"), ("c", "two")]);
        let last = &b.commits[b.lines[3].commit];
        assert!(last.uncommitted && b.lines[3].text == "d");
        assert_eq!(b.commits.len(), 3);
        assert_eq!(b.commits[b.lines[0].commit].id, one);
        assert_eq!(b.commits[b.lines[0].commit].time, 1_000);
        assert!(!b.truncated);

        // At a commit: that version, with no uncommitted lines.
        let b = blame(&dir, "f.txt", Some(&one)).unwrap();
        assert_eq!(b.lines.len(), 2);
        assert!(b.commits.iter().all(|c| !c.uncommitted && c.id == one));
        let b = blame(&dir, "f.txt", Some(&two)).unwrap();
        assert_eq!(b.lines.len(), 3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn blame_refuses_what_it_cant_show() {
        let dir = temp_repo("blame-refused");
        commit(&dir, "b.bin", "a\0b\n", "binary", 1_000);
        let err = blame(&dir, "b.bin", None).unwrap_err().to_string();
        assert!(err.contains("binary"), "{err}");
        fs::write(dir.join("new.txt"), "x\n").unwrap();
        assert!(blame(&dir, "new.txt", None).is_err());
        assert!(blame(&dir, "b.bin", Some("--reverse")).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
