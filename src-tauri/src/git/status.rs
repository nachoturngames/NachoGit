//! Working tree status: what's staged, what isn't, and what's in conflict.

use std::path::Path;

use anyhow::Result;
use serde::Serialize;

use super::bisect::{self, Bisect};
use super::cli;
use super::merge::{self, Operation};

#[derive(Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkingStatus {
    /// Changes in the index, relative to HEAD.
    pub staged: Vec<StatusEntry>,
    /// Changes in the working tree, relative to the index, plus untracked files.
    pub unstaged: Vec<StatusEntry>,
    /// Paths with unresolved merge conflicts.
    pub conflicted: Vec<StatusEntry>,
    /// The commit HEAD points at; None before the first commit.
    pub head_id: Option<String>,
    /// The checked-out branch; None when HEAD is detached.
    pub head_branch: Option<String>,
    /// The branch's upstream, e.g. `origin/main`; None when it has none.
    pub upstream: Option<String>,
    /// The upstream has no such branch, as of the last fetch: it was deleted
    /// there, or the remote was empty when it was cloned.
    pub upstream_gone: bool,
    /// The branch has no upstream, and there's no remote to push it to.
    pub no_remote: bool,
    /// Commits on the branch that its upstream doesn't have, as of the last fetch.
    pub ahead: u32,
    /// Commits on the upstream that the branch doesn't have, as of the last fetch.
    pub behind: u32,
    /// A merge or rebase stopped halfway, usually on conflicts.
    pub operation: Option<Operation>,
    /// A search for the commit that broke something.
    pub bisect: Option<Bisect>,
}

#[cfg(test)]
impl WorkingStatus {
    pub fn is_clean(&self) -> bool {
        self.staged.is_empty() && self.unstaged.is_empty() && self.conflicted.is_empty()
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StatusEntry {
    pub path: String,
    /// The path before a rename or copy.
    pub old_path: Option<String>,
    pub status: ChangeKind,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    /// File type changed, e.g. a file became a symlink.
    Typechange,
    Untracked,
    Conflicted,
}

impl ChangeKind {
    fn from_code(code: u8) -> Option<Self> {
        Some(match code {
            b'A' => Self::Added,
            b'M' => Self::Modified,
            b'D' => Self::Deleted,
            b'R' => Self::Renamed,
            b'C' => Self::Copied,
            b'T' => Self::Typechange,
            _ => return None,
        })
    }
}

pub fn read(dir: &Path) -> Result<WorkingStatus> {
    let out = cli::read(
        dir,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=dirty",
        ],
    )?;
    let mut status = parse(&String::from_utf8_lossy(&out));
    let git_dir = merge::git_dir(dir)?;
    status.operation = merge::in_progress_in(&git_dir)?;
    status.bisect = bisect::state_in(dir, &git_dir)?;
    status.no_remote = status.head_branch.is_some()
        && status.upstream.is_none()
        && cli::read(dir, &["remote"])?.is_empty();
    Ok(status)
}

/// Parses `git status --porcelain=v2 -z` output.
fn parse(out: &str) -> WorkingStatus {
    let mut status = WorkingStatus::default();
    let mut records = out.split('\0').filter(|r| !r.is_empty());

    while let Some(record) = records.next() {
        let kind = record.as_bytes()[0];
        match kind {
            // Headers: `# branch.oid <id|(initial)>`, `# branch.head <name|(detached)>`,
            // and with an upstream `# branch.upstream <name>` and, if it exists,
            // `# branch.ab +A -B`.
            b'#' => {
                if let Some(id) = record.strip_prefix("# branch.oid ") {
                    status.head_id = (id != "(initial)").then(|| id.to_owned());
                } else if let Some(name) = record.strip_prefix("# branch.head ") {
                    status.head_branch = (name != "(detached)").then(|| name.to_owned());
                } else if let Some(name) = record.strip_prefix("# branch.upstream ") {
                    status.upstream = Some(name.to_owned());
                    status.upstream_gone = true;
                } else if let Some(ab) = record.strip_prefix("# branch.ab ") {
                    status.upstream_gone = false;
                    let mut counts = ab.split(' ');
                    let mut count = |sign: char| {
                        counts
                            .next()
                            .and_then(|c| c.strip_prefix(sign))
                            .and_then(|c| c.parse().ok())
                            .unwrap_or(0)
                    };
                    status.ahead = count('+');
                    status.behind = count('-');
                }
            }
            // Ordinary change: `1 XY sub mH mI mW hH hI path`
            // Rename or copy:  `2 XY sub mH mI mW hH hI Xscore path\0origPath`
            b'1' | b'2' => {
                let fields = if kind == b'1' { 9 } else { 10 };
                let parts: Vec<&str> = record.splitn(fields, ' ').collect();
                if parts.len() < fields {
                    continue;
                }
                let xy = parts[1].as_bytes();
                let path = parts[fields - 1].to_owned();
                let old_path = if kind == b'2' {
                    records.next().map(str::to_owned)
                } else {
                    None
                };
                if let Some(change) = ChangeKind::from_code(xy[0]) {
                    status.staged.push(StatusEntry {
                        path: path.clone(),
                        old_path: old_path.clone(),
                        status: change,
                    });
                }
                if let Some(change) = ChangeKind::from_code(xy[1]) {
                    // In the working tree a rename shows on the index side
                    // only, so the worktree entry is about the new path.
                    status.unstaged.push(StatusEntry {
                        path,
                        old_path: None,
                        status: change,
                    });
                }
            }
            // Unmerged: `u XY sub m1 m2 m3 mW h1 h2 h3 path`
            b'u' => {
                if let Some(path) = record.splitn(11, ' ').nth(10) {
                    status.conflicted.push(StatusEntry {
                        path: path.to_owned(),
                        old_path: None,
                        status: ChangeKind::Conflicted,
                    });
                }
            }
            // Untracked: `? path`
            b'?' => {
                if let Some(path) = record.get(2..) {
                    status.unstaged.push(StatusEntry {
                        path: path.to_owned(),
                        old_path: None,
                        status: ChangeKind::Untracked,
                    });
                }
            }
            _ => {}
        }
    }

    for list in [
        &mut status.staged,
        &mut status.unstaged,
        &mut status.conflicted,
    ] {
        list.sort_by(|a, b| a.path.cmp(&b.path));
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{bare_remote, clone_of, commit, git, temp_repo};

    fn entry(path: &str, status: ChangeKind) -> StatusEntry {
        StatusEntry {
            path: path.into(),
            old_path: None,
            status,
        }
    }

    #[test]
    fn parses_every_record_kind() {
        let out = [
            "# branch.oid 0123abcd",
            "# branch.head main",
            "# branch.upstream origin/main",
            "# branch.ab +2 -15",
            "1 M. N... 100644 100644 100644 aaa bbb staged.txt",
            "1 .M N... 100644 100644 100644 aaa aaa unstaged.txt",
            "1 MM N... 100644 100644 100644 aaa bbb both.txt",
            "1 A. N... 000000 100644 100644 000 bbb new file.txt",
            "1 .D N... 100644 100644 000000 aaa aaa gone.txt",
            "2 R. N... 100644 100644 100644 aaa aaa R100 after.txt",
            "before.txt",
            "u UU N... 100644 100644 100644 100644 a b c conflict.txt",
            "? untracked.txt",
        ]
        .join("\0");

        let s = parse(&out);
        assert_eq!(
            s.staged,
            [
                StatusEntry {
                    path: "after.txt".into(),
                    old_path: Some("before.txt".into()),
                    status: ChangeKind::Renamed
                },
                entry("both.txt", ChangeKind::Modified),
                entry("new file.txt", ChangeKind::Added),
                entry("staged.txt", ChangeKind::Modified),
            ]
        );
        assert_eq!(
            s.unstaged,
            [
                entry("both.txt", ChangeKind::Modified),
                entry("gone.txt", ChangeKind::Deleted),
                entry("unstaged.txt", ChangeKind::Modified),
                entry("untracked.txt", ChangeKind::Untracked),
            ]
        );
        assert_eq!(
            s.conflicted,
            [entry("conflict.txt", ChangeKind::Conflicted)]
        );
        assert_eq!(s.head_id.as_deref(), Some("0123abcd"));
        assert_eq!(s.head_branch.as_deref(), Some("main"));
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert_eq!((s.ahead, s.behind), (2, 15));
        assert!(!s.upstream_gone);
    }

    #[test]
    fn tells_a_missing_upstream_and_a_missing_remote_apart() {
        let alone = temp_repo("status-alone");
        commit(&alone, "a.txt", "1\n", "base", 1_000);
        let s = read(&alone).unwrap();
        assert!(s.no_remote && s.upstream.is_none() && !s.upstream_gone);

        // Cloning an empty repository sets up the upstream before it exists.
        let server = bare_remote("status-server");
        let dir = clone_of(&server, "status-clone");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        let s = read(&dir).unwrap();
        assert_eq!(s.upstream.as_deref(), Some("origin/main"));
        assert!(s.upstream_gone && !s.no_remote);

        git(&dir, &["push", "-q", "origin", "main"]);
        assert!(!read(&dir).unwrap().upstream_gone);

        git(&dir, &["switch", "-q", "--no-track", "-c", "topic"]);
        let s = read(&dir).unwrap();
        assert!(s.upstream.is_none() && !s.upstream_gone && !s.no_remote);
    }

    #[test]
    fn unborn_and_detached_heads_have_no_id_or_branch() {
        let s = parse("# branch.oid (initial)\0# branch.head (detached)\0");
        assert_eq!((s.head_id, s.head_branch), (None, None));
    }

    #[test]
    fn empty_output_is_clean() {
        assert!(parse("").is_clean());
    }
}
