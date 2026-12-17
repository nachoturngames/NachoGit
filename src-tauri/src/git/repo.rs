//! Reading repositories: refs, history and commit details.

use std::collections::{BinaryHeap, HashMap, HashSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use gix::ObjectId;
use gix::bstr::ByteSlice;
use serde::Serialize;

use super::cli;
use super::graph::{self, GraphData};
use super::lfs::{self, LfsInfo, LfsState};
use super::remotes::{self, RemoteInfo};
use super::submodule::{self, SubmoduleInfo};
use super::worktree::{self, WorktreeInfo};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoSnapshot {
    /// Absolute path of the working tree (or git dir, for bare repositories).
    pub path: String,
    /// Display name: the folder name.
    pub name: String,
    /// Short name of the checked-out branch; None when HEAD is detached.
    pub head_branch: Option<String>,
    /// Commit HEAD points at; None in a repository with no commits.
    pub head_id: Option<String>,
    pub refs: Vec<RefInfo>,
    pub stashes: Vec<StashInfo>,
    pub remotes: Vec<RemoteInfo>,
    /// Every worktree of the repository, the main one first.
    pub worktrees: Vec<WorktreeInfo>,
    /// The repository's submodules, by path. Nested ones aren't listed.
    pub submodules: Vec<SubmoduleInfo>,
    /// Whether the repository stores large files with Git LFS, and whether
    /// `git-lfs` is ready to handle them.
    pub lfs: LfsInfo,
    /// Only the latest commits were cloned, so the oldest ones here aren't the
    /// first; see [`super::clone::deepen`].
    pub shallow: bool,
    pub commits: Vec<CommitRow>,
    /// Lines of the commit graph. Node positions are on each [`CommitRow`].
    pub graph: GraphData,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RefInfo {
    /// Full name, e.g. `refs/heads/main`.
    pub name: String,
    /// Short name, e.g. `main` or `origin/main`.
    pub short: String,
    pub kind: RefKind,
    /// The commit this ref points at, after peeling tags.
    pub target: String,
    /// For a local branch, the branch it pulls from, e.g. `origin/main`, even
    /// if that's gone. None without an upstream.
    pub upstream: Option<String>,
    /// For a remote-tracking branch, the branch it follows on its remote,
    /// which checking it out names the local branch after. None when no
    /// fetch refspec maps to it.
    pub branch: Option<String>,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RefKind {
    Local,
    Remote,
    Tag,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StashInfo {
    /// `stash@{n}`.
    pub name: String,
    pub id: String,
    /// The commit it was made on.
    pub base: String,
    pub message: String,
}

/// One row of the commit list: a commit, or a stash. Kept small: a big repository sends one of
/// these per commit.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRow {
    pub id: String,
    pub summary: String,
    pub author: String,
    /// Author time, seconds since the Unix epoch.
    pub time: i64,
    /// Graph column of this commit's node.
    pub col: u16,
    /// Color index of this commit's node.
    pub color: u16,
    /// Whether this commit has more than one parent.
    pub merge: bool,
    /// Whether it's a stash put in beside the commits. One that a branch or
    /// tag is on is a commit like any other.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub stash: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetails {
    pub id: String,
    pub parents: Vec<String>,
    pub author: Person,
    pub committer: Person,
    pub message: String,
    /// Whether it's signed, which isn't to say the signature is any good.
    pub signed: bool,
    /// Changes against the first parent (or against nothing, for a root
    /// commit). None when the first parent isn't available locally, as at the
    /// boundary of a shallow clone.
    pub files: Option<Vec<FileChange>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub name: String,
    pub email: String,
    pub time: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub status: FileStatus,
    /// Previous path, for renames and copies.
    pub old_path: Option<String>,
    /// The commit that has the change, when it's not the one asked about: a
    /// stash keeps new files in a commit apart.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
}

fn open(path: &Path) -> Result<gix::Repository> {
    let mut repo = gix::discover(path)
        .with_context(|| format!("{} is not inside a Git repository", path.display()))?;
    repo.object_cache_size_if_unset(64 * 1024 * 1024);
    Ok(repo)
}

fn root_dir(repo: &gix::Repository) -> PathBuf {
    let dir = repo.workdir().unwrap_or_else(|| repo.git_dir());
    dir.canonicalize().unwrap_or_else(|_| dir.to_owned())
}

/// The root of the repository `path` is in, as `load` reports it, so a
/// subfolder or a symlink names the same repository as its root.
pub fn root(path: &Path) -> Result<PathBuf> {
    Ok(root_dir(&open(path)?))
}

/// The refs, stashes and remotes of a repository, as [`load`] gives them.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefList {
    pub refs: Vec<RefInfo>,
    pub stashes: Vec<StashInfo>,
    pub remotes: Vec<RemoteInfo>,
}

/// Reads just the refs, stashes and remotes, to tell whether anything moved without
/// reading the history again.
pub fn list_refs(path: &Path) -> Result<RefList> {
    let repo = open(path)?;
    Ok(RefList {
        refs: read_refs(&repo)?,
        stashes: read_stashes(&root_dir(&repo)),
        remotes: remotes::list(&repo),
    })
}

/// Reads everything the main window needs to show a repository.
pub fn load(path: &Path) -> Result<RepoSnapshot> {
    let repo = open(path)?;
    let root = root_dir(&repo);

    let head_branch = repo
        .head_name()
        .ok()
        .flatten()
        .map(|name| name.shorten().to_str_lossy().into_owned());
    let head_id = repo.head_id().ok().map(|id| id.detach());

    let refs = read_refs(&repo)?;

    // Like stashes, a failure here shouldn't stop the repository from opening.
    let worktrees = worktree::list(&root).unwrap_or_else(|e| {
        log::warn!("couldn't list worktrees: {e:#}");
        Vec::new()
    });

    let mut tips: Vec<ObjectId> = refs
        .iter()
        .filter_map(|r| ObjectId::from_hex(r.target.as_bytes()).ok())
        .collect();
    tips.extend(head_id);
    // Another worktree may be on a detached commit no ref reaches; without it
    // its row in the sidebar would lead nowhere.
    tips.extend(
        worktrees
            .iter()
            .filter_map(|w| w.head.as_deref())
            .filter_map(|id| ObjectId::from_hex(id.as_bytes()).ok()),
    );

    let history = read_history(&repo, tips)?;
    let mut layout = graph::layout(&history.parents);
    let stashes = read_stashes(&root);
    let beside = place_stashes(&repo, &stashes, &history.commits);
    let rows: Vec<usize> = beside.iter().map(|(row, _)| *row).collect();
    graph::insert_beside(&mut layout, &rows);
    let graph_data = graph::compress(&layout);
    let added: HashSet<ObjectId> = beside.iter().map(|(_, c)| c.id).collect();

    let commits = insert_at(history.commits, beside)
        .into_iter()
        .zip(layout.rows)
        .map(|(c, row)| CommitRow {
            id: c.id.to_string(),
            summary: c.summary,
            author: c.author,
            time: c.author_time,
            col: row.col,
            color: row.color,
            // Counted from the commit itself: at a shallow boundary its parents
            // aren't in the graph, but it's still a merge.
            merge: c.parent_count > 1,
            stash: added.contains(&c.id),
        })
        .collect();

    Ok(RepoSnapshot {
        name: root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root.display().to_string()),
        path: root.display().to_string(),
        head_branch,
        head_id: head_id.map(|id| id.to_string()),
        refs,
        stashes,
        remotes: remotes::list(&repo),
        shallow: repo.is_shallow().unwrap_or(false),
        worktrees,
        // Like stashes, a failure here shouldn't stop the repository from opening.
        submodules: submodule::list(&root).unwrap_or_else(|e| {
            log::warn!("couldn't list submodules: {e:#}");
            Vec::new()
        }),
        // Like stashes, a failure here shouldn't stop the repository from opening.
        lfs: lfs::info(&root).unwrap_or_else(|e| {
            log::warn!("couldn't read how the repository uses LFS: {e:#}");
            LfsInfo {
                patterns: Vec::new(),
                state: LfsState::Unused,
            }
        }),
        commits,
        graph: graph_data,
    })
}

/// Every remote's fetch refspecs.
fn fetch_specs(repo: &gix::Repository) -> Vec<String> {
    let config = repo.config_snapshot();
    let Some(sections) = config.plumbing().sections_by_name("remote") else {
        return Vec::new();
    };
    sections
        .flat_map(|section| section.values("fetch"))
        .map(|spec| spec.to_str_lossy().into_owned())
        .collect()
}

/// The branch the remote-tracking ref `full` follows, as `git checkout`
/// works it out: by the most specific fetch refspec mapping to it.
fn remote_branch(specs: &[String], full: &str) -> Option<String> {
    specs
        .iter()
        .filter_map(|spec| {
            let (src, dst) = super::refspec::sides(spec)?;
            let (specificity, source) = super::refspec::map(dst, src, full)?;
            let branch = source.strip_prefix("refs/heads/")?;
            (!branch.is_empty()).then(|| (specificity, branch.to_owned()))
        })
        .max_by_key(|(specificity, _)| *specificity)
        .map(|(_, branch)| branch)
}

fn read_refs(repo: &gix::Repository) -> Result<Vec<RefInfo>> {
    use gix::refs::Category;

    let specs = fetch_specs(repo);
    let mut out = Vec::new();
    for reference in repo.references()?.all()? {
        // A single unreadable ref shouldn't stop the repository from opening.
        let Ok(mut reference) = reference else {
            continue;
        };
        let name = reference.name();
        let kind = match name.category() {
            Some(Category::LocalBranch) => RefKind::Local,
            Some(Category::RemoteBranch) => RefKind::Remote,
            Some(Category::Tag) => RefKind::Tag,
            _ => continue,
        };
        let full = name.as_bstr().to_str_lossy().into_owned();
        let short = name.shorten().to_str_lossy().into_owned();
        // `origin/HEAD` is a pointer to the remote's default branch, not a branch.
        if kind == RefKind::Remote && short.ends_with("/HEAD") {
            continue;
        }
        let upstream = (kind == RefKind::Local)
            .then(|| reference.remote_tracking_ref_name(gix::remote::Direction::Fetch))
            .flatten()
            .and_then(Result::ok)
            .map(|name| name.shorten().to_str_lossy().into_owned());
        let Ok(id) = reference.peel_to_id() else {
            continue;
        };
        let branch = (kind == RefKind::Remote)
            .then(|| remote_branch(&specs, &full))
            .flatten();
        out.push(RefInfo {
            name: full,
            short,
            kind,
            target: id.to_string(),
            upstream,
            branch,
        });
    }
    Ok(out)
}

struct RawCommit {
    id: ObjectId,
    summary: String,
    author: String,
    author_time: i64,
    commit_time: i64,
    /// Parents recorded in the commit, including any not available locally.
    parent_count: usize,
}

struct History {
    /// Commits in topological order, newest first.
    commits: Vec<RawCommit>,
    /// Row indices of each commit's parents.
    parents: Vec<Vec<usize>>,
}

/// Loads every commit reachable from `tips`, ordered like `git log --date-order`:
/// children always come before their parents, and otherwise newer commits
/// (by committer time) come first.
fn read_history(repo: &gix::Repository, tips: Vec<ObjectId>) -> Result<History> {
    let mut index: HashMap<ObjectId, usize> = HashMap::new();
    let mut raw: Vec<RawCommit> = Vec::new();
    let mut raw_parents: Vec<Vec<ObjectId>> = Vec::new();

    let mut stack = tips;
    while let Some(id) = stack.pop() {
        if index.contains_key(&id) {
            continue;
        }
        // A missing object (the boundary of a shallow clone) or one that isn't
        // a commit (a tag pointing at a tree or blob) ends the walk there.
        // Anything else, such as a corrupt object, fails the load.
        let Some(commit) = find_commit_if_present(repo, id)? else {
            continue;
        };
        let decoded = commit.decode()?;
        let parents: Vec<ObjectId> = decoded.parents().collect();
        let author = decoded.author().ok();
        let committer_time = decoded.committer().map(|c| c.seconds()).unwrap_or(0);

        index.insert(id, raw.len());
        raw.push(RawCommit {
            id,
            summary: decoded.message().summary().to_str_lossy().into_owned(),
            author: author
                .map(|a| a.name.trim().to_str_lossy().into_owned())
                .unwrap_or_default(),
            author_time: author.map(|a| a.seconds()).unwrap_or(committer_time),
            commit_time: committer_time,
            parent_count: parents.len(),
        });
        stack.extend(parents.iter().copied());
        raw_parents.push(parents);
    }

    let parent_idx: Vec<Vec<usize>> = raw_parents
        .iter()
        .map(|ps| ps.iter().filter_map(|p| index.get(p).copied()).collect())
        .collect();

    // Kahn's algorithm, always taking the newest commit whose children are all placed.
    let n = raw.len();
    let mut pending_children = vec![0u32; n];
    for ps in &parent_idx {
        for &p in ps {
            pending_children[p] += 1;
        }
    }
    let mut ready: BinaryHeap<(i64, usize)> = (0..n)
        .filter(|&i| pending_children[i] == 0)
        .map(|i| (raw[i].commit_time, i))
        .collect();
    let mut order = Vec::with_capacity(n);
    while let Some((_, i)) = ready.pop() {
        order.push(i);
        for &p in &parent_idx[i] {
            pending_children[p] -= 1;
            if pending_children[p] == 0 {
                ready.push((raw[p].commit_time, p));
            }
        }
    }
    debug_assert_eq!(order.len(), n, "commit graph has a cycle");

    let mut row_of = vec![0usize; n];
    for (row, &i) in order.iter().enumerate() {
        row_of[i] = row;
    }
    let parents = order
        .iter()
        .map(|&i| parent_idx[i].iter().map(|&p| row_of[p]).collect())
        .collect();

    let mut slots: Vec<Option<RawCommit>> = raw.into_iter().map(Some).collect();
    let commits = order
        .iter()
        .map(|&i| slots[i].take().expect("each commit is placed once"))
        .collect();

    Ok(History { commits, parents })
}

/// The stashes as rows for the commit list, each with the index of the commit
/// to go above, in that order. That's the one it was made on, or if that isn't
/// there, the first one older than it. Git keeps a stash as a merge with
/// commits for the index and new files, which are left out.
fn place_stashes(
    repo: &gix::Repository,
    stashes: &[StashInfo],
    commits: &[RawCommit],
) -> Vec<(usize, RawCommit)> {
    if stashes.is_empty() {
        return Vec::new();
    }
    let rows: HashMap<ObjectId, usize> =
        commits.iter().enumerate().map(|(i, c)| (c.id, i)).collect();
    let mut seen = HashSet::new();
    // Whether it's above its own commit, which those that aren't go before.
    let mut placed: Vec<(usize, bool, RawCommit)> = stashes
        .iter()
        .filter_map(|stash| {
            let id = ObjectId::from_hex(stash.id.as_bytes()).ok()?;
            // A ref to it makes it a commit like any other.
            if rows.contains_key(&id) || !seen.insert(id) {
                return None;
            }
            let commit = find_commit_if_present(repo, id).ok()??;
            let decoded = commit.decode().ok()?;
            let author = decoded.author().ok()?;
            let time = author.seconds();
            let base = ObjectId::from_hex(stash.base.as_bytes()).ok();
            let base = base.and_then(|base| rows.get(&base).copied());
            let row = base
                .or_else(|| commits.iter().position(|c| c.commit_time <= time))
                .unwrap_or(commits.len());
            let commit = RawCommit {
                id,
                summary: stash.message.clone(),
                author: author.name.trim().to_str_lossy().into_owned(),
                author_time: time,
                commit_time: time,
                parent_count: 1,
            };
            Some((row, base.is_some(), commit))
        })
        .collect();
    // It's stable, so those on one commit stay newest first.
    placed.sort_by_key(|(row, attached, _)| (*row, *attached));
    placed
        .into_iter()
        .map(|(row, _, commit)| (row, commit))
        .collect()
}

/// Puts each of `extra`, sorted by index, before the item with that index.
fn insert_at<T>(items: Vec<T>, extra: Vec<(usize, T)>) -> Vec<T> {
    let mut out = Vec::with_capacity(items.len() + extra.len());
    let mut extra = extra.into_iter().peekable();
    for (i, item) in items.into_iter().enumerate() {
        while let Some((_, e)) = extra.next_if(|(at, _)| *at <= i) {
            out.push(e);
        }
        out.push(item);
    }
    out.extend(extra.map(|(_, e)| e));
    out
}

fn read_stashes(root: &Path) -> Vec<StashInfo> {
    // A failure here (say, git missing) shouldn't stop the repository from opening.
    let Ok(out) = cli::read(root, &["stash", "list", "--format=%gd%x1f%H%x1f%P%x1f%gs"]) else {
        return Vec::new();
    };
    String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(4, '\x1f');
            Some(StashInfo {
                name: parts.next()?.to_owned(),
                id: parts.next()?.to_owned(),
                base: parts.next()?.split(' ').next()?.to_owned(),
                message: parts.next().unwrap_or_default().to_owned(),
            })
        })
        .collect()
}

/// Looks up a commit, returning None when the object isn't in the repository
/// or isn't a commit. Read errors are passed on.
fn find_commit_if_present(repo: &gix::Repository, id: ObjectId) -> Result<Option<gix::Commit<'_>>> {
    Ok(repo
        .try_find_object(id)?
        .and_then(|object| object.try_into_commit().ok()))
}

/// Full message, people and changed files for one commit.
pub fn commit_details(path: &Path, id: &str) -> Result<CommitDetails> {
    let repo = open(path)?;
    let id = ObjectId::from_hex(id.as_bytes()).context("invalid commit id")?;
    let commit = repo.find_commit(id)?;
    let decoded = commit.decode()?;
    let parents: Vec<ObjectId> = decoded.parents().collect();

    let person = |sig: Option<gix::actor::SignatureRef<'_>>| match sig {
        Some(s) => Person {
            name: s.name.trim().to_str_lossy().into_owned(),
            email: s.email.trim().to_str_lossy().into_owned(),
            time: s.seconds(),
        },
        None => Person {
            name: String::new(),
            email: String::new(),
            time: 0,
        },
    };
    let author = person(decoded.author().ok());
    let committer = person(decoded.committer().ok());
    // The name stands for any kind of signature: SSH and X.509 ones too.
    let signed = decoded.extra_headers().pgp_signature().is_some();
    let message = decoded.message.to_str_lossy().trim_end().to_owned();

    let new_tree = commit.tree()?;
    let mut files = match parents.first() {
        None => Some(changed_files(&repo, None, &new_tree)?),
        // At a shallow boundary the parent is recorded but its objects aren't here.
        Some(&p) => match find_commit_if_present(&repo, p)? {
            Some(parent) => Some(changed_files(&repo, Some(&parent.tree()?), &new_tree)?),
            None => None,
        },
    };
    // New files are in a stash's third parent, which has nothing else.
    // Told by what git calls it, so that of a dropped stash is found as well.
    if let (Some(files), [_, _, new]) = (&mut files, parents.as_slice())
        && let Some(new_files) = find_commit_if_present(&repo, *new)?
        && new_files.parent_ids().next().is_none()
        && new_files.message_raw()?.starts_with(b"untracked files on ")
    {
        let tree = new_files.tree()?;
        files.extend(changed_files(&repo, None, &tree)?.into_iter().map(|file| {
            let commit = Some(new.to_string());
            FileChange { commit, ..file }
        }));
        files.sort_by(|a, b| a.path.cmp(&b.path));
    }

    Ok(CommitDetails {
        id: id.to_string(),
        parents: parents.iter().map(ToString::to_string).collect(),
        author,
        committer,
        message,
        signed,
        files,
    })
}

/// Files that differ between two commits, given by their ids.
pub fn changed_between(path: &Path, from: &str, to: &str) -> Result<Vec<FileChange>> {
    let repo = open(path)?;
    let tree = |id: &str| -> Result<gix::Tree<'_>> {
        let id = ObjectId::from_hex(id.as_bytes()).context("invalid commit id")?;
        Ok(repo.find_commit(id)?.tree()?)
    };
    changed_files(&repo, Some(&tree(from)?), &tree(to)?)
}

/// Files that differ between two trees; a missing `old_tree` means everything was added.
fn changed_files(
    repo: &gix::Repository,
    old_tree: Option<&gix::Tree<'_>>,
    new_tree: &gix::Tree<'_>,
) -> Result<Vec<FileChange>> {
    // Renames at 50% similarity, like git's default, plus copies whose source
    // was modified in the same commit, like `git show -C`.
    let similar = gix::diff::Rewrites {
        copies: Some(gix::diff::rewrites::Copies::default()),
        ..Default::default()
    };
    let error = match tree_changes(repo, old_tree, new_tree, similar) {
        Ok(files) => return Ok(files),
        Err(e) => e,
    };
    let Some(old) = old_tree else {
        return Err(error);
    };
    // Telling what was renamed takes the files themselves, and a clone made
    // without them has to get them from its remote, which only git does.
    changed_files_by_git(&root_dir(repo), old.id, new_tree.id).or_else(|e| {
        log::warn!("couldn't compare files that may not be here: {e:#}");
        let same = gix::diff::Rewrites {
            copies: None,
            percentage: None,
            ..Default::default()
        };
        tree_changes(repo, old_tree, new_tree, same)
    })
}

/// [`changed_files`] as `git diff-tree` sees it.
fn changed_files_by_git(dir: &Path, old: ObjectId, new: ObjectId) -> Result<Vec<FileChange>> {
    let (old, new) = (old.to_string(), new.to_string());
    let args = [
        "diff-tree",
        "-r",
        "-z",
        "-M",
        "-C",
        "--name-status",
        &old,
        &new,
    ];
    let out = cli::network(dir, cli::Access::Read, &args)?;
    let text = String::from_utf8_lossy(&out);
    let mut fields = text.split('\0').map(str::to_owned);
    let mut files = Vec::new();
    while let Some(status) = fields.next().filter(|s| !s.is_empty()) {
        let first = fields.next().context("git left out a file's path")?;
        let mut file = FileChange {
            path: first,
            status: FileStatus::Modified,
            old_path: None,
            commit: None,
        };
        match status.as_bytes()[0] {
            b'A' => file.status = FileStatus::Added,
            b'D' => file.status = FileStatus::Deleted,
            // With how alike they are, as in R087, and the new path.
            kind @ (b'R' | b'C') => {
                let path = fields.next().context("git left out a file's path")?;
                file.old_path = Some(std::mem::replace(&mut file.path, path));
                file.status = match kind {
                    b'R' => FileStatus::Renamed,
                    _ => FileStatus::Copied,
                };
            }
            _ => {}
        }
        files.push(file);
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

fn tree_changes(
    repo: &gix::Repository,
    old_tree: Option<&gix::Tree<'_>>,
    new_tree: &gix::Tree<'_>,
    rewrites: gix::diff::Rewrites,
) -> Result<Vec<FileChange>> {
    use gix::object::tree::diff::ChangeDetached as Change;

    let mut options = gix::diff::Options::default();
    options.track_rewrites(Some(rewrites));
    let changes = repo.diff_tree_to_tree(old_tree, Some(new_tree), options)?;

    let mut files: Vec<FileChange> = changes
        .into_iter()
        .filter_map(|change| {
            let path = |p: &gix::bstr::BString| p.to_str_lossy().into_owned();
            match change {
                Change::Addition {
                    entry_mode,
                    location,
                    ..
                } if !entry_mode.is_tree() => Some(FileChange {
                    path: path(&location),
                    status: FileStatus::Added,
                    old_path: None,
                    commit: None,
                }),
                Change::Deletion {
                    entry_mode,
                    location,
                    ..
                } if !entry_mode.is_tree() => Some(FileChange {
                    path: path(&location),
                    status: FileStatus::Deleted,
                    old_path: None,
                    commit: None,
                }),
                Change::Modification {
                    entry_mode,
                    location,
                    ..
                } if !entry_mode.is_tree() => Some(FileChange {
                    path: path(&location),
                    status: FileStatus::Modified,
                    old_path: None,
                    commit: None,
                }),
                Change::Rewrite {
                    entry_mode,
                    location,
                    source_location,
                    copy,
                    ..
                } if !entry_mode.is_tree() => Some(FileChange {
                    path: path(&location),
                    status: if copy {
                        FileStatus::Copied
                    } else {
                        FileStatus::Renamed
                    },
                    old_path: Some(path(&source_location)),
                    commit: None,
                }),
                _ => None,
            }
        })
        .collect();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, git_at, temp_repo};
    use std::fs;

    #[test]
    fn history_includes_a_detached_worktree_commit() {
        let dir = temp_repo("load-worktree-head");
        commit(&dir, "a.txt", "1", "base", 1_000);
        // Named for this process, like the repository, so parallel runs
        // don't share it.
        let other = dir.with_file_name(format!(
            "{}-other",
            dir.file_name().unwrap().to_string_lossy()
        ));
        let _ = fs::remove_dir_all(&other);
        git(
            &dir,
            &["worktree", "add", "-q", "--detach", other.to_str().unwrap()],
        );
        commit(&other, "b.txt", "1", "only in the other worktree", 2_000);

        let snap = load(&dir).unwrap();
        let summaries: Vec<&str> = snap.commits.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(summaries, ["only in the other worktree", "base"]);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn shows_stashes_above_the_commits_they_were_made_on() {
        let dir = temp_repo("load-stashes");
        commit(&dir, "a.txt", "1", "base", 1_000);
        let stash = |message: &str, when| {
            git_at(
                &dir,
                &["stash", "push", "-q", "-u", "-m", message],
                Some(when),
            );
        };
        fs::write(dir.join("a.txt"), "2").unwrap();
        fs::write(dir.join("new.txt"), "n").unwrap();
        stash("first", 5_000);
        fs::write(dir.join("a.txt"), "3").unwrap();
        stash("second", 6_000);
        commit(&dir, "a.txt", "4", "later", 2_000);
        // Made on a commit that's amended away after.
        commit(&dir, "a.txt", "5", "gone", 3_000);
        fs::write(dir.join("a.txt"), "6").unwrap();
        stash("orphan", 3_500);
        git(&dir, &["reset", "-q", "--hard", "HEAD~"]);

        let snap = load(&dir).unwrap();
        let rows: Vec<_> = snap
            .commits
            .iter()
            .map(|c| (c.summary.as_str(), c.col, c.merge))
            .collect();
        assert_eq!(
            rows,
            [
                ("On main: orphan", 1, false),
                ("later", 0, false),
                ("On main: second", 1, false),
                ("On main: first", 1, false),
                ("base", 0, false),
            ]
        );
        assert_eq!(snap.stashes[2].base, snap.commits[4].id);
        assert_eq!(snap.graph.runs, [0, 1, 4, 0]);
        let stashes: Vec<_> = snap.commits.iter().map(|c| c.stash).collect();
        assert_eq!(stashes, [true, false, true, true, false]);

        let details = commit_details(&dir, &snap.commits[3].id).unwrap();
        let new = format!("{}^3", snap.commits[3].id);
        let new = git(&dir, &["rev-parse", &new]);
        let files: Vec<_> = details
            .files
            .iter()
            .flatten()
            .map(|f| (f.path.as_str(), f.status, f.commit.as_deref()))
            .collect();
        assert_eq!(
            files,
            [
                ("a.txt", FileStatus::Modified, None),
                ("new.txt", FileStatus::Added, Some(&*new)),
            ]
        );

        // With a tag on it, it's in the history already.
        git(&dir, &["tag", "kept", &snap.commits[3].id]);
        let again = load(&dir).unwrap();
        let same: Vec<_> = again
            .commits
            .iter()
            .filter(|c| c.id == snap.commits[3].id)
            .map(|c| (c.stash, c.merge))
            .collect();
        assert_eq!(same, [(false, true)]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_refs_with_the_branch_each_pulls_from() {
        let dir = temp_repo("list-refs");
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        git(
            &dir,
            &["remote", "add", "origin", "https://example.com/x.git"],
        );
        git(&dir, &["update-ref", "refs/remotes/origin/dev", "HEAD"]);
        git(&dir, &["branch", "--track", "work", "origin/dev"]);
        let list = list_refs(&dir).unwrap();
        let upstream = |short: &str| {
            let found = list.refs.iter().find(|r| r.short == short).unwrap();
            found.upstream.clone()
        };
        assert_eq!(upstream("work").as_deref(), Some("origin/dev"));
        assert_eq!(upstream("main"), None);
        assert_eq!(upstream("origin/dev"), None);
        assert!(list.stashes.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn loads_branches_merge_and_tags() {
        let dir = temp_repo("load");
        commit(&dir, "a.txt", "1", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "b.txt", "1", "feature work", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "a.txt", "2", "main work", 3_000);
        git_at(
            &dir,
            &["merge", "-q", "--no-ff", "-m", "merge feature", "feature"],
            Some(4_000),
        );
        git_at(&dir, &["tag", "-a", "v1", "-m", "release"], Some(4_000));

        let snap = load(&dir).unwrap();
        assert_eq!(snap.head_branch.as_deref(), Some("main"));
        let summaries: Vec<&str> = snap.commits.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(summaries.len(), 4);
        assert_eq!(summaries[0], "merge feature");
        assert!(snap.commits[0].merge);
        assert!(!snap.commits[1].merge);
        assert_eq!(summaries[3], "base");
        assert_eq!(snap.graph.width, 2);
        assert_eq!(snap.head_id.as_deref(), Some(snap.commits[0].id.as_str()));

        let short: Vec<(&str, RefKind)> = snap
            .refs
            .iter()
            .map(|r| (r.short.as_str(), r.kind))
            .collect();
        assert!(short.contains(&("main", RefKind::Local)));
        assert!(short.contains(&("feature", RefKind::Local)));
        assert!(short.contains(&("v1", RefKind::Tag)));
        // The annotated tag is peeled to the commit it marks.
        let tag = snap.refs.iter().find(|r| r.short == "v1").unwrap();
        assert_eq!(tag.target, snap.commits[0].id);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn opens_from_a_subdirectory() {
        let dir = temp_repo("subdir");
        fs::create_dir_all(dir.join("nested")).unwrap();
        commit(&dir, "nested/x.txt", "x", "first", 1_000);
        let snap = load(&dir.join("nested")).unwrap();
        assert_eq!(snap.commits.len(), 1);
        assert_eq!(PathBuf::from(&snap.path), dir.canonicalize().unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn empty_repository_has_no_commits() {
        let dir = temp_repo("empty");
        let snap = load(&dir).unwrap();
        assert!(snap.commits.is_empty());
        assert_eq!(snap.head_id, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn details_list_changed_files() {
        let dir = temp_repo("details");
        commit(&dir, "keep.txt", "k", "base", 1_000);
        fs::write(dir.join("gone.txt"), "g").unwrap();
        commit(&dir, "keep.txt", "k", "add gone", 2_000);
        fs::remove_file(dir.join("gone.txt")).unwrap();
        commit(
            &dir,
            "keep.txt",
            "k2",
            "edit and delete\n\nlonger body",
            3_000,
        );

        let snap = load(&dir).unwrap();
        let details = commit_details(&dir, &snap.commits[0].id).unwrap();
        assert_eq!(details.message, "edit and delete\n\nlonger body");
        assert_eq!(details.author.name, "Ana");
        assert_eq!(details.author.time, 3_000);
        assert_eq!(details.parents, [snap.commits[1].id.clone()]);
        assert_eq!(
            details.files.unwrap(),
            [
                FileChange {
                    path: "gone.txt".into(),
                    status: FileStatus::Deleted,
                    old_path: None,
                    commit: None,
                },
                FileChange {
                    path: "keep.txt".into(),
                    status: FileStatus::Modified,
                    old_path: None,
                    commit: None,
                },
            ]
        );

        // A root commit lists everything as added.
        let root = commit_details(&dir, &snap.commits[2].id).unwrap();
        let root_files = root.files.unwrap();
        assert_eq!(root_files.len(), 1);
        assert_eq!(root_files[0].status, FileStatus::Added);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn details_detect_renames_and_copies() {
        let dir = temp_repo("rewrites");
        let body: String = (0..40).map(|i| format!("line {i}\n")).collect();
        fs::write(dir.join("a.txt"), &body).unwrap();
        commit(&dir, "old.txt", &body.replace("line", "row"), "base", 1_000);
        // Rename old.txt, and copy a.txt to b.txt while editing a.txt.
        fs::rename(dir.join("old.txt"), dir.join("new.txt")).unwrap();
        fs::write(dir.join("b.txt"), &body).unwrap();
        commit(&dir, "a.txt", &format!("{body}extra\n"), "rewrite", 2_000);

        let snap = load(&dir).unwrap();
        let files = commit_details(&dir, &snap.commits[0].id)
            .unwrap()
            .files
            .unwrap();
        let find = |p: &str| files.iter().find(|f| f.path == p).unwrap();
        assert_eq!(find("a.txt").status, FileStatus::Modified);
        assert_eq!(find("b.txt").status, FileStatus::Copied);
        assert_eq!(find("b.txt").old_path.as_deref(), Some("a.txt"));
        assert_eq!(find("new.txt").status, FileStatus::Renamed);
        assert_eq!(find("new.txt").old_path.as_deref(), Some("old.txt"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_parent_is_an_error_not_a_boundary() {
        let dir = temp_repo("corrupt");
        commit(&dir, "a.txt", "1", "first", 1_000);
        let first = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "2", "second", 2_000);
        // Overwrite the first commit's loose object with garbage.
        let object = dir.join(".git/objects").join(&first[..2]).join(&first[2..]);
        let mut perms = fs::metadata(&object).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&object, perms).unwrap();
        fs::write(&object, b"not a zlib stream").unwrap();

        assert!(load(&dir).is_err());
        let head = git(&dir, &["rev-parse", "HEAD"]);
        assert!(commit_details(&dir, &head).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shallow_boundary_commit_still_has_details() {
        let src = temp_repo("shallow-src");
        commit(&src, "a.txt", "1", "first", 1_000);
        commit(&src, "a.txt", "2", "second", 2_000);
        let dir =
            std::env::temp_dir().join(format!("nachogit-test-shallow-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let url = format!("file://{}", src.display());
        git(
            &std::env::temp_dir(),
            &["clone", "-q", "--depth", "1", &url, dir.to_str().unwrap()],
        );

        let snap = load(&dir).unwrap();
        assert_eq!(snap.commits.len(), 1);
        let details = commit_details(&dir, &snap.commits[0].id).unwrap();
        assert_eq!(details.message, "second");
        assert_eq!(details.parents.len(), 1);
        assert_eq!(details.files, None);

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&src);
    }

    #[test]
    fn shallow_merge_tip_is_still_a_merge() {
        let src = temp_repo("shallow-merge-src");
        commit(&src, "a.txt", "1", "base", 1_000);
        git(&src, &["switch", "-q", "-c", "side"]);
        commit(&src, "b.txt", "1", "side", 2_000);
        git(&src, &["switch", "-q", "main"]);
        commit(&src, "a.txt", "2", "main", 3_000);
        git_at(
            &src,
            &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
            Some(4_000),
        );
        let dir = std::env::temp_dir().join(format!(
            "nachogit-test-shallow-merge-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let url = format!("file://{}", src.display());
        git(
            &std::env::temp_dir(),
            &["clone", "-q", "--depth", "1", &url, dir.to_str().unwrap()],
        );

        let snap = load(&dir).unwrap();
        assert_eq!(snap.commits.len(), 1);
        assert!(snap.commits[0].merge);
        // Neither parent is here, so the graph draws no lines to them.
        assert_eq!(snap.graph.width, 1);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&src);
    }

    /// Times loading a big repository. Run with
    /// `NACHOGIT_BENCH_REPO=/path/to/repo cargo test --release bench -- --ignored --nocapture`.
    #[test]
    #[ignore = "needs NACHOGIT_BENCH_REPO pointing at a large repository"]
    fn bench_load_large_repo() {
        let Some(path) = std::env::var_os("NACHOGIT_BENCH_REPO") else {
            return;
        };
        let start = std::time::Instant::now();
        let snap = load(Path::new(&path)).unwrap();
        let loaded = start.elapsed();
        let json = serde_json::to_vec(&snap).unwrap();
        println!(
            "{} commits, {} refs, graph width {}, {} runs, {} bends, loaded in {loaded:?}, {:.1} MB of JSON in {:?} total",
            snap.commits.len(),
            snap.refs.len(),
            snap.graph.width,
            snap.graph.runs.len() / 4,
            snap.graph.bends.len() / 4,
            json.len() as f64 / 1e6,
            start.elapsed()
        );
    }

    #[test]
    fn lists_stashes() {
        let dir = temp_repo("stash");
        commit(&dir, "a.txt", "1", "base", 1_000);
        fs::write(dir.join("a.txt"), "dirty").unwrap();
        git(&dir, &["stash", "push", "-q", "-m", "wip thing"]);
        let snap = load(&dir).unwrap();
        assert_eq!(snap.stashes.len(), 1);
        assert_eq!(snap.stashes[0].name, "stash@{0}");
        assert!(snap.stashes[0].message.contains("wip thing"));
        let _ = fs::remove_dir_all(&dir);
    }
}
