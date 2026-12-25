//! Every folder inside another at once: which are repositories, linked
//! worktrees or neither, what each has going on, and whether deleting it
//! would lose anything. Only reads. What can't be read or proven is never
//! called safe.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result};
use serde::Serialize;

use super::cli;
use super::merge;
use super::submodule;
use super::worktree::{self, WorktreeInfo};

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Survey {
    /// The folder looked in, with symlinks resolved.
    pub parent: String,
    /// By name.
    pub folders: Vec<Folder>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub path: String,
    pub name: String,
    pub kind: Kind,
    /// For a linked worktree, the path of its repository's main folder.
    pub main: Option<String>,
    /// The branch checked out; None when detached.
    pub branch: Option<String>,
    /// The commit checked out; None before the first one.
    pub head: Option<String>,
    /// Files changed, staged, in conflict or untracked.
    pub changes: usize,
    /// Commits no remote has, as of the last fetch: on any branch of a
    /// repository, or on what a worktree has checked out.
    pub unpushed: u32,
    /// When something was last committed, checked out or edited, in seconds.
    pub last_activity: Option<i64>,
    /// Whether it can go. Means nothing for a folder that isn't a repository.
    pub verdict: Verdict,
    /// Why, the most serious first.
    pub reasons: Vec<String>,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Repository,
    Worktree,
    /// It has a `.git` that git can't use.
    Broken,
    /// Not a repository.
    Plain,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    /// Everything in it is somewhere else too.
    Safe,
    /// Something in it may matter, or couldn't be told.
    Check,
    /// It has work that's nowhere else.
    Work,
}

/// How many folders to read at once. Each runs git, which has threads of its own.
const AT_ONCE: usize = 8;

/// How many ignored files and folders to look through in one folder.
const MAX_IGNORED: usize = 20_000;

/// Ignored folders that tools fill and can fill again.
const REBUILT: &[&str] = &[
    "node_modules",
    ".pnpm-store",
    "bin",
    "bin~",
    "obj",
    "obj~",
    "build",
    "dist",
    "out",
    "target",
    "coverage",
    "library",
    "temp",
    "logs",
    "intermediate",
    "deriveddatacache",
    "deriveddata",
    "pods",
    "venv",
    ".venv",
    "__pycache__",
    ".cache",
    ".gradle",
    ".godot",
    ".next",
    ".nuxt",
    ".turbo",
    ".vite",
    ".terraform",
];

/// Looks at each folder in `parent` whose name matches `filter`; see [`matches`].
/// Hidden folders and symlinks are left out.
pub fn survey(parent: &Path, filter: &str) -> Result<Survey> {
    let couldnt = || format!("couldn't look in {}", parent.display());
    let parent = parent.canonicalize().with_context(couldnt)?;
    let mut paths = Vec::new();
    for entry in fs::read_dir(&parent).with_context(couldnt)? {
        let entry = entry.with_context(couldnt)?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type().is_ok_and(|t| t.is_dir())
            && !name.starts_with('.')
            && matches(&name, filter)
        {
            paths.push(entry.path());
        }
    }
    paths.sort_by_key(|p| name_of(p).to_lowercase());

    let next = AtomicUsize::new(0);
    let found = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..AT_ONCE.min(paths.len()) {
            scope.spawn(|| {
                while let Some(path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let seen = look(path);
                    found.lock().unwrap_or_else(|e| e.into_inner()).push(seen);
                }
            });
        }
    });
    let mut seen = found.into_inner().unwrap_or_else(|e| e.into_inner());
    seen.sort_by_key(|s| s.folder.name.to_lowercase());
    explain_broken(&mut seen);
    Ok(Survey {
        parent: parent.display().to_string(),
        folders: seen.into_iter().map(|s| s.folder).collect(),
    })
}

/// Whether a folder's name matches `filter`, ignoring case: with `*` for any
/// characters, the whole name; without one, any part of it.
fn matches(name: &str, filter: &str) -> bool {
    let name = name.to_lowercase();
    let filter = filter.trim().to_lowercase();
    if !filter.contains('*') {
        return name.contains(&filter);
    }
    let parts: Vec<&str> = filter.split('*').collect();
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    let Some(mut rest) = name.strip_prefix(first) else {
        return false;
    };
    for part in &parts[1..parts.len() - 1] {
        let Some(at) = rest.find(part) else {
            return false;
        };
        rest = &rest[at + part.len()..];
    }
    rest.ends_with(last)
}

/// Where a worktree is, written like the folders of a [`Survey`].
fn real(worktree: &WorktreeInfo) -> PathBuf {
    worktree::canonical(Path::new(&worktree.path))
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

/// A folder, and the worktrees of its repository when it's the main one.
struct Seen {
    folder: Folder,
    worktrees: Vec<WorktreeInfo>,
}

fn look(path: &Path) -> Seen {
    let mut folder = Folder {
        path: path.display().to_string(),
        name: name_of(path),
        kind: Kind::Plain,
        main: None,
        branch: None,
        head: None,
        changes: 0,
        unpushed: 0,
        last_activity: None,
        verdict: Verdict::Check,
        reasons: Vec::new(),
    };
    // Asked of the folder itself: git would also find a repository around it.
    let bare = is_bare(path);
    if !bare && let Err(e) = fs::symlink_metadata(path.join(".git")) {
        if e.kind() != ErrorKind::NotFound {
            folder.kind = Kind::Broken;
            folder.reasons.push(format!("Couldn't look in it: {e}"));
        }
        return Seen {
            folder,
            worktrees: Vec::new(),
        };
    }
    let mut why = Why::default();
    let worktrees = match inspect(path, bare, &mut folder, &mut why) {
        Ok(worktrees) => worktrees,
        Err(e) => {
            log::warn!("couldn't read {}: {e:#}", path.display());
            folder.kind = Kind::Broken;
            why.0.clear();
            why.check(broken_link(path).unwrap_or_else(|| format!("Git can't read it: {e:#}")));
            Vec::new()
        }
    };
    (folder.verdict, folder.reasons) = why.sum_up();
    Seen { folder, worktrees }
}

fn is_bare(path: &Path) -> bool {
    path.join("HEAD").is_file() && path.join("objects").is_dir() && path.join("refs").is_dir()
}

/// What keeps a folder from being safe to delete.
#[derive(Default)]
struct Why(Vec<(Verdict, String)>);

impl Why {
    fn work(&mut self, reason: String) {
        self.0.push((Verdict::Work, reason));
    }

    fn check(&mut self, reason: String) {
        self.0.push((Verdict::Check, reason));
    }

    fn safe(&mut self, reason: String) {
        self.0.push((Verdict::Safe, reason));
    }

    /// The most serious of them, and their text. Why it would be safe is left
    /// out when it isn't.
    fn sum_up(mut self) -> (Verdict, Vec<String>) {
        // Stable, so those equally serious stay in order.
        self.0
            .sort_by_key(|(verdict, _)| std::cmp::Reverse(*verdict));
        let worst = self.0.first().map_or(Verdict::Check, |(v, _)| *v);
        let reasons = self
            .0
            .into_iter()
            .filter(|(v, _)| *v != Verdict::Safe || worst == Verdict::Safe)
            .map(|(_, reason)| reason)
            .collect();
        (worst, reasons)
    }
}

/// Fills in `folder` and `why`. Returns the repository's worktrees if this is
/// its main folder.
fn inspect(
    path: &Path,
    bare: bool,
    folder: &mut Folder,
    why: &mut Why,
) -> Result<Vec<WorktreeInfo>> {
    let git_dir = merge::git_dir(path)?;
    let worktrees = worktree::list(path)?;
    // Only a linked worktree's own git directory says where the shared one is.
    let linked = git_dir.join("commondir").is_file();
    folder.kind = if linked {
        Kind::Worktree
    } else {
        Kind::Repository
    };

    let files = if bare {
        why.check("A bare repository, with no files checked out".to_owned());
        folder.head = worktrees.first().and_then(|w| w.head.clone());
        Files::default()
    } else {
        let files = read_files(path)?;
        folder.branch = files.branch.clone();
        folder.head = files.head.clone();
        files
    };
    folder.changes = files.changed.len();
    if folder.changes > 0 {
        why.work(count(folder.changes, "uncommitted change"));
    }
    if let Some(operation) = merge::in_progress_in(&git_dir)? {
        why.work(format!("A {} isn't finished", operation.kind.noun()));
    }
    // `git am` leaves this, which isn't one of those.
    if git_dir.join("rebase-apply/applying").is_file() {
        why.work("Patches are still being applied".to_owned());
    }
    if git_dir.join("BISECT_LOG").is_file() {
        why.work("A bisect isn't finished".to_owned());
    }

    if linked {
        let main = worktrees.first().context("git lists no main worktree")?;
        folder.main = Some(real(main).display().to_string());
        inspect_worktree(path, &name_of(Path::new(&main.path)), folder, why)?;
        if let Some(reason) = worktrees
            .iter()
            .find(|w| w.current)
            .and_then(|w| w.locked.as_ref())
        {
            why.check(if reason.is_empty() {
                "Locked".to_owned()
            } else {
                format!("Locked: {reason}")
            });
        }
    } else {
        inspect_repository(path, bare, folder, why)?;
    }

    // Worktrees that stop working, or go too, when this folder does.
    let depend: Vec<String> = worktrees
        .iter()
        .filter(|w| !w.current && !w.main && Path::new(&w.path).exists())
        .filter(|w| !linked || real(w).starts_with(path))
        .map(|w| name_of(Path::new(&w.path)))
        .collect();
    if !depend.is_empty() {
        why.check(format!(
            "{} need{} it: {}",
            count(depend.len(), "worktree"),
            if depend.len() == 1 { "s" } else { "" },
            some_of(&depend)
        ));
    }

    if !bare {
        inspect_ignored(path, &files.ignored, &worktrees, why);
        let hidden = hidden_changes(path)?;
        if !hidden.is_empty() {
            why.check(format!(
                "Git was told not to look for changes in {}",
                some_of(&hidden)
            ));
        }
        // One that was removed or deinitialized leaves its repository behind.
        let kept = match fs::read_dir(git_dir.join("modules")) {
            Ok(mut entries) => entries.next().is_some(),
            Err(e) => e.kind() != ErrorKind::NotFound,
        };
        if kept
            || submodule::list(path)?
                .iter()
                .any(|s| s.checked_out.is_some())
        {
            why.check("Has submodules, which may have work of their own".to_owned());
        }
    }

    folder.last_activity = last_activity(path, &git_dir, &files, folder.head.as_deref());
    Ok(if linked { Vec::new() } else { worktrees })
}

/// A worktree's commits stay in its repository as long as a branch has them.
fn inspect_worktree(path: &Path, main: &str, folder: &mut Folder, why: &mut Why) -> Result<()> {
    let Some(head) = folder.head.as_deref() else {
        why.safe("Nothing was committed".to_owned());
        return Ok(());
    };
    folder.unpushed = commits(path, &[head, "--not", "--remotes"])?;
    if folder.branch.is_some() {
        why.safe(match folder.unpushed {
            0 => format!("Its branch stays in {main}"),
            n => format!(
                "Its branch stays in {main}, with {}",
                count(n as usize, "unpushed commit")
            ),
        });
        return Ok(());
    }
    let contains = format!("--contains={head}");
    let args = ["for-each-ref", "--count=1", &contains];
    let places = ["refs/heads", "refs/remotes", "refs/tags"];
    if lines(path, &[&args[..], &places[..]].concat())?.is_empty() {
        why.work("Its commit is on no branch".to_owned());
    } else {
        why.safe(format!("Its commit is also on a branch in {main}"));
    }
    Ok(())
}

/// A repository takes every branch, tag and stash with it.
fn inspect_repository(path: &Path, bare: bool, folder: &mut Folder, why: &mut Why) -> Result<()> {
    let head = folder.head.as_deref();
    let tips: Vec<&str> = head.into_iter().chain(["--branches"]).collect();
    folder.unpushed = commits(path, &[&tips[..], &["--not", "--remotes"]].concat())?;

    // `git stash` won't run in a bare one, which can't stash anything.
    if !bare {
        let stashes = lines(path, &["stash", "list", "--format=%H"])?.len();
        if stashes > 0 {
            why.work(count_of(stashes, "stash", "stashes"));
        }
    }

    let mains = main_branches(path)?;
    let mut unpushed = Vec::new();
    let mut unmerged = Vec::new();
    for branch in branches_outside(path, &mains)? {
        let tip = format!("refs/heads/{branch}");
        if folder.unpushed > 0 && commits(path, &[&tip, "--not", "--remotes"])? > 0 {
            unpushed.push(branch);
        } else {
            unmerged.push(branch);
        }
    }
    if folder.unpushed > 0 {
        let what = count(folder.unpushed as usize, "unpushed commit");
        why.work(if unpushed.is_empty() {
            format!("{what} on no branch")
        } else {
            format!("{what}: {}", some_of(&unpushed))
        });
    }
    if mains.is_empty() {
        if head.is_some() || !unmerged.is_empty() {
            why.check("No remote's main branch is known, to compare with".to_owned());
        }
    } else {
        if !unmerged.is_empty() {
            why.check(format!("Not in {}: {}", mains[0], some_of(&unmerged)));
        }
        if let (Some(head), None) = (head, &folder.branch) {
            let mut args = vec![head, "--not"];
            args.extend(mains.iter().map(String::as_str));
            if folder.unpushed == 0 && commits(path, &args)? > 0 {
                why.check(format!("The commit checked out isn't in {}", mains[0]));
            }
        }
    }
    let mut tags = vec!["--tags", "--not", "--remotes", "--branches"];
    tags.extend(head);
    let tagged = commits(path, &tags)?;
    if tagged > 0 {
        why.check(format!("{} only on tags", count(tagged as usize, "commit")));
    }
    if has_local_remote(path)? {
        why.check("Its remote is a folder on this computer".to_owned());
    }
    why.safe(match (head, mains.first()) {
        (Some(_), Some(main)) => format!("Every branch is in {main}"),
        _ => "Nothing was committed".to_owned(),
    });
    Ok(())
}

/// The branch each remote calls its main one, such as `origin/main`. Not
/// guessed when there's no record of it: `main` may be nobody's main branch.
fn main_branches(path: &Path) -> Result<Vec<String>> {
    let format = "--format=%(symref:short)";
    let mut mains = lines(path, &["for-each-ref", format, "refs/remotes/*/HEAD"])?;
    mains.retain(|m| !m.is_empty());
    // origin's first, for the text.
    mains.sort_by_key(|m| !m.starts_with("origin/"));
    Ok(mains)
}

/// The local branches with commits that none of `mains` has.
fn branches_outside(path: &Path, mains: &[String]) -> Result<Vec<String>> {
    let list = |extra: Option<String>| {
        let mut args = vec!["for-each-ref", "--format=%(refname)"];
        args.extend(extra.as_deref());
        args.push("refs/heads");
        lines(path, &args)
    };
    let mut outside = list(None)?;
    for main in mains {
        let not_in: HashSet<String> = list(Some(format!("--no-merged=refs/remotes/{main}")))?
            .into_iter()
            .collect();
        outside.retain(|b| not_in.contains(b));
    }
    Ok(outside
        .into_iter()
        .map(|b| b.strip_prefix("refs/heads/").unwrap_or(&b).to_owned())
        .collect())
}

/// Whether a remote is a folder rather than a server. What's pushed there may
/// go with the next folder deleted.
fn has_local_remote(path: &Path) -> Result<bool> {
    for remote in lines(path, &["remote"])? {
        // As git uses them, after any `insteadOf`. Pushing can go elsewhere.
        for args in [
            &["remote", "get-url", "--all", &remote][..],
            &["remote", "get-url", "--push", "--all", &remote],
        ] {
            if lines(path, args)?.iter().any(|url| is_local(url)) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn is_local(url: &str) -> bool {
    if url.contains("://") {
        return url.starts_with("file://");
    }
    // `host:path` is a server, unless the host is a Windows drive.
    match url.split_once(':') {
        Some((host, _)) => host.len() == 1 || host.contains(['/', '\\']),
        None => true,
    }
}

/// What `git status` says of a folder's files.
#[derive(Default)]
struct Files {
    branch: Option<String>,
    head: Option<String>,
    changed: Vec<String>,
    /// Ignored files, and ignored folders with a `/` at the end.
    ignored: Vec<String>,
}

fn read_files(path: &Path) -> Result<Files> {
    let out = cli::read(
        path,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
            "--ignored=matching",
            // Work left in a submodule goes with the folder too.
            "--ignore-submodules=none",
        ],
    )?;
    Ok(parse_files(&String::from_utf8_lossy(&out)))
}

fn parse_files(out: &str) -> Files {
    let mut files = Files::default();
    let mut records = out.split('\0');
    while let Some(record) = records.next() {
        // How many fields come before the path.
        let before = match record.as_bytes().first() {
            Some(b'#') => {
                if let Some(id) = record.strip_prefix("# branch.oid ") {
                    files.head = (id != "(initial)").then(|| id.to_owned());
                } else if let Some(name) = record.strip_prefix("# branch.head ") {
                    files.branch = (name != "(detached)").then(|| name.to_owned());
                }
                continue;
            }
            Some(b'!') => {
                files.ignored.extend(record.get(2..).map(str::to_owned));
                continue;
            }
            Some(b'1') => 8,
            Some(b'2') => {
                // The path it had before.
                records.next();
                9
            }
            Some(b'u') => 10,
            Some(b'?') => 1,
            _ => continue,
        };
        let name = record.splitn(before + 1, ' ').last().unwrap_or(record);
        files.changed.push(name.to_owned());
    }
    files
}

/// Tracked files git was told to take for unchanged, whose edits its status leaves out.
fn hidden_changes(path: &Path) -> Result<Vec<String>> {
    let out = cli::read(path, &["ls-files", "-v", "-z"])?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter_map(|entry| entry.split_once(' '))
        .filter(|(tag, file)| {
            // `S` is also what a sparse checkout leaves out, which isn't there.
            tag.starts_with(|c: char| c.is_ascii_lowercase())
                || (*tag == "S" && !is_missing(&path.join(file)))
        })
        .map(|(_, file)| file.to_owned())
        .collect())
}

/// Whether nothing is there, not even a symlink that leads nowhere.
fn is_missing(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err_and(|e| e.kind() == ErrorKind::NotFound)
}

/// Ignored files are the ones git deletes without a word, so says which look
/// like more than something a tool made.
fn inspect_ignored(path: &Path, ignored: &[String], worktrees: &[WorktreeInfo], why: &mut Why) {
    let mut kept = Vec::new();
    let mut repositories = Vec::new();
    let mut folders: Vec<PathBuf> = Vec::new();
    let shown = |p: &Path| {
        let inside = p.strip_prefix(path).unwrap_or(p);
        inside.display().to_string()
    };
    for entry in ignored {
        match entry.strip_suffix('/') {
            Some(folder) => folders.push(path.join(folder)),
            None if matters(&name_of(Path::new(entry))) => kept.push(entry.clone()),
            None => {}
        }
    }
    let mut left = MAX_IGNORED;
    let mut unread = false;
    'look: while let Some(folder) = folders.pop() {
        if REBUILT.contains(&name_of(&folder).to_lowercase().as_str()) {
            continue;
        }
        if folder.join(".git").exists() || is_bare(&folder) {
            // This repository's own worktrees are counted apart.
            if !worktrees.iter().any(|w| real(w) == folder) {
                repositories.push(shown(&folder));
            }
            continue;
        }
        let Ok(entries) = fs::read_dir(&folder) else {
            unread = true;
            continue;
        };
        for entry in entries {
            if left == 0 {
                unread = true;
                break 'look;
            }
            left -= 1;
            let Ok(entry) = entry else {
                unread = true;
                continue;
            };
            let file = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => folders.push(file),
                Ok(_) if matters(&name_of(&file)) => kept.push(shown(&file)),
                Ok(_) => {}
                Err(_) => unread = true,
            }
        }
    }
    if !repositories.is_empty() {
        repositories.sort();
        why.check(format!(
            "Has another repository in it: {}",
            some_of(&repositories)
        ));
    }
    if !kept.is_empty() {
        kept.sort();
        why.check(format!("Ignored by git: {}", some_of(&kept)));
    }
    if unread {
        why.check("Has more ignored files than could be looked through".to_owned());
    }
}

/// Whether an ignored file's name says that it holds settings, secrets or
/// data that nothing would make again.
fn matters(name: &str) -> bool {
    let name = name.to_lowercase();
    const NAMES: &[&str] = &[
        ".env",
        ".envrc",
        ".npmrc",
        ".netrc",
        "id_rsa",
        "id_ed25519",
        "google-services.json",
        "googleservice-info.plist",
    ];
    const STARTS: &[&str] = &[".env.", "credentials.", "secrets."];
    const ENDS: &[&str] = &[
        ".env",
        ".tfvars",
        ".tfvars.json",
        ".tfstate",
        ".tfstate.backup",
        ".pem",
        ".key",
        ".p8",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".mobileprovision",
        ".kdbx",
        ".sqlite",
        ".sqlite3",
        ".db",
    ];
    NAMES.contains(&name.as_str())
        || STARTS.iter().any(|s| name.starts_with(s))
        || ENDS.iter().any(|s| name.ends_with(s))
        || name.contains(".local.")
}

/// The latest of the last time HEAD moved and the last edit not committed yet.
fn last_activity(path: &Path, git_dir: &Path, files: &Files, head: Option<&str>) -> Option<i64> {
    let moved = fs::read_to_string(git_dir.join("logs/HEAD"))
        .ok()
        .and_then(|log| reflog_time(log.lines().next_back()?))
        .or_else(|| {
            let args = ["log", "-1", "--format=%ct", head?, "--"];
            lines(path, &args).ok()?.first()?.parse().ok()
        });
    let edited = files.changed.iter().take(500).filter_map(|file| {
        let modified = fs::symlink_metadata(path.join(file))
            .ok()?
            .modified()
            .ok()?;
        let since = modified.duration_since(UNIX_EPOCH).ok()?;
        i64::try_from(since.as_secs()).ok()
    });
    edited.chain(moved).max()
}

/// When a reflog line was written: `<old> <new> <name> <<email>> <seconds> <zone>\t<message>`.
fn reflog_time(line: &str) -> Option<i64> {
    let (who, _) = line.split_once('\t').unwrap_or((line, ""));
    who.rsplit(' ').nth(1)?.parse().ok()
}

/// What's wrong with a linked worktree whose repository isn't where its
/// `.git` file says.
fn broken_link(path: &Path) -> Option<String> {
    let text = fs::read_to_string(path.join(".git")).ok()?;
    // From the folder the file is in, when it's relative.
    let target = without_dots(&path.join(text.trim().strip_prefix("gitdir:")?.trim()));
    if target.exists() {
        return None;
    }
    // `<repository>/.git/worktrees/<name>`
    let repository = target
        .ancestors()
        .find(|p| p.file_name().is_some_and(|n| n == ".git"))
        .and_then(Path::parent)
        .unwrap_or(&target);
    Some(if repository.exists() {
        format!("{} no longer knows it", name_of(repository))
    } else {
        format!("Its repository, {}, is gone", repository.display())
    })
}

/// Works out each `..` by name alone, as what it leads to may be gone.
fn without_dots(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

/// A repository that was moved or renamed still knows its worktrees, though
/// they don't find it: says so, with the branch it has them on.
fn explain_broken(seen: &mut [Seen]) {
    let known: Vec<(PathBuf, String, Option<String>)> = seen
        .iter()
        .flat_map(|s| {
            let owner = &s.folder.name;
            let linked = s.worktrees.iter().filter(|w| !w.main);
            linked.map(move |w| (real(w), owner.clone(), w.branch.clone()))
        })
        .collect();
    for broken in seen.iter_mut().filter(|s| s.folder.kind == Kind::Broken) {
        let folder = &mut broken.folder;
        if let Some((_, owner, branch)) = known
            .iter()
            .find(|(path, ..)| *path == Path::new(&folder.path))
        {
            folder.branch = branch.clone();
            folder.reasons.push(format!(
                "“git worktree repair” in {owner} can link it again"
            ));
        }
    }
}

fn commits(path: &Path, revs: &[&str]) -> Result<u32> {
    let args = [&["rev-list", "--count"], revs, &["--"]].concat();
    let out = cli::read(path, &args)?;
    let text = String::from_utf8_lossy(&out);
    text.trim()
        .parse()
        .with_context(|| format!("git counted {text:?} commits"))
}

fn lines(path: &Path, args: &[&str]) -> Result<Vec<String>> {
    let out = cli::read(path, args)?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect())
}

fn count(n: usize, what: &str) -> String {
    count_of(n, what, &format!("{what}s"))
}

fn count_of(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The first few of `names`, and how many more there are.
fn some_of(names: &[String]) -> String {
    const SHOWN: usize = 2;
    let shown = names[..names.len().min(SHOWN)].join(", ");
    match names.len().saturating_sub(SHOWN) {
        0 => shown,
        more => format!("{shown} and {more} more"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{bare_remote, commit, git};

    /// An empty folder to survey.
    fn parent(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nachogit-test-folders-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    /// A clone in `parent` of a server with one commit on main.
    fn cloned(parent: &Path, name: &str) -> PathBuf {
        let server = bare_remote(&format!("folders-{}-{name}", name_of(parent)));
        let dir = parent.join(name);
        git(parent, &["clone", "-q", server.to_str().unwrap(), name]);
        git(&dir, &["checkout", "-q", "-B", "main"]);
        commit(&dir, "a.txt", "1", "first", 1_000);
        push(&dir, "main");
        git(&dir, &["remote", "set-head", "origin", "main"]);
        elsewhere(&dir);
        dir
    }

    /// Pushes to the folder standing in for a server.
    fn push(dir: &Path, branch: &str) {
        let real = git(dir, &["config", "--default", "", "test.server"]);
        if !real.is_empty() {
            git(dir, &["remote", "set-url", "origin", &real]);
        }
        git(dir, &["push", "-q", "-u", "origin", branch]);
        elsewhere(dir);
    }

    /// Makes the remote look like it's on another computer.
    fn elsewhere(dir: &Path) {
        let url = git(dir, &["remote", "get-url", "origin"]);
        if !url.starts_with("https:") {
            git(dir, &["config", "test.server", &url]);
            let there = "https://example.com/x.git";
            git(dir, &["remote", "set-url", "origin", there]);
        }
    }

    fn one(parent: &Path, name: &str) -> Folder {
        let found = survey(parent, "").unwrap().folders;
        found.into_iter().find(|f| f.name == name).unwrap()
    }

    #[test]
    fn filters_by_name() {
        for (filter, hit) in [
            ("", true),
            ("  ", true),
            ("mobile", true),
            ("acme*", true),
            ("*alt", true),
            ("a*mobile*t", true),
            ("*", true),
            ("mobile*", false),
            ("*mobile", false),
            ("acme-mobile-alt*alt", false),
            ("nacho", false),
        ] {
            assert_eq!(matches("Acme-Mobile-Alt", filter), hit, "{filter:?}");
        }
    }

    #[test]
    fn tells_repositories_worktrees_and_plain_folders_apart() {
        let dir = parent("kinds");
        let repo = cloned(&dir, "repo");
        git(&repo, &["worktree", "add", "-q", "-b", "side", "../tree"]);
        fs::create_dir_all(dir.join("plain/sub")).unwrap();
        fs::create_dir(dir.join(".hidden")).unwrap();
        fs::write(dir.join("file"), "").unwrap();

        let found = survey(&dir, "").unwrap();
        assert_eq!(found.parent, dir.display().to_string());
        let kinds: Vec<_> = found
            .folders
            .iter()
            .map(|f| (f.name.as_str(), f.kind, f.branch.as_deref()))
            .collect();
        assert_eq!(
            kinds,
            [
                ("plain", Kind::Plain, None),
                ("repo", Kind::Repository, Some("main")),
                ("tree", Kind::Worktree, Some("side")),
            ]
        );
        assert_eq!(found.folders[2].main, Some(repo.display().to_string()));
        assert_eq!(survey(&dir, "tr*").unwrap().folders.len(), 1);
        assert!(survey(&dir.join("missing"), "").is_err());
    }

    #[test]
    fn a_plain_folder_inside_a_repository_is_plain() {
        let dir = parent("inside");
        git(&dir, &["init", "-q"]);
        fs::create_dir(dir.join("src")).unwrap();
        assert_eq!(one(&dir, "src").kind, Kind::Plain);
    }

    #[test]
    fn a_merged_clone_is_safe_and_reading_it_changes_nothing() {
        let dir = parent("safe");
        let repo = cloned(&dir, "repo");
        git(&repo, &["branch", "old"]);
        let index = || fs::metadata(repo.join(".git/index")).unwrap().modified();
        let before = index().unwrap();
        // Would have git refresh the index, were it let to.
        fs::write(repo.join("a.txt"), "1").unwrap();

        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Safe, "{:?}", found.reasons);
        assert_eq!(found.reasons, ["Every branch is in origin/main"]);
        assert_eq!((found.changes, found.unpushed), (0, 0));
        assert!(found.last_activity.is_some());
        assert_eq!(index().unwrap(), before);
    }

    #[test]
    fn work_that_is_nowhere_else() {
        let dir = parent("work");
        let repo = cloned(&dir, "repo");
        git(&repo, &["checkout", "-q", "-b", "mine"]);
        commit(&repo, "b.txt", "1", "mine", 2_000);
        // On a branch that isn't the one checked out.
        git(&repo, &["checkout", "-q", "main"]);
        fs::write(repo.join("a.txt"), "2").unwrap();
        git(&repo, &["stash", "-q"]);
        fs::write(repo.join("a.txt"), "3").unwrap();
        fs::write(repo.join("new file.txt"), "").unwrap();

        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Work);
        assert_eq!((found.changes, found.unpushed), (2, 1));
        assert_eq!(
            found.reasons,
            [
                "2 uncommitted changes",
                "1 stash",
                "1 unpushed commit: mine"
            ]
        );
        // The edits are newer than the commits.
        assert!(found.last_activity.unwrap() > 1_000_000);
    }

    #[test]
    fn a_pushed_branch_needs_checking_until_it_is_merged() {
        let dir = parent("pushed");
        let repo = cloned(&dir, "repo");
        git(&repo, &["checkout", "-q", "-b", "feature/x"]);
        commit(&repo, "b.txt", "1", "x", 2_000);
        push(&repo, "feature/x");
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Check);
        assert_eq!(found.reasons, ["Not in origin/main: feature/x"]);

        // Deleted on the server, and noticed by a fetch: it's only here now.
        git(
            &repo,
            &["update-ref", "-d", "refs/remotes/origin/feature/x"],
        );
        assert_eq!(one(&dir, "repo").verdict, Verdict::Work);

        git(&repo, &["checkout", "-q", "main"]);
        git(&repo, &["merge", "-q", "feature/x"]);
        push(&repo, "main");
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
    }

    #[test]
    fn a_clone_whose_worktrees_need_it() {
        let dir = parent("needed");
        let repo = cloned(&dir, "repo");
        git(&repo, &["worktree", "add", "-q", "-b", "side", "../tree"]);
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Check);
        assert_eq!(found.reasons, ["1 worktree needs it: tree"]);

        // One whose folder is gone doesn't.
        fs::remove_dir_all(dir.join("tree")).unwrap();
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
    }

    #[test]
    fn a_worktree_leaves_its_branch_behind() {
        let dir = parent("tree");
        let repo = cloned(&dir, "repo");
        git(&repo, &["worktree", "add", "-q", "-b", "side", "../tree"]);
        let tree = dir.join("tree");
        assert_eq!(one(&dir, "tree").reasons, ["Its branch stays in repo"]);

        commit(&tree, "b.txt", "1", "side", 2_000);
        let found = one(&dir, "tree");
        assert_eq!((found.verdict, found.unpushed), (Verdict::Safe, 1));
        assert_eq!(
            found.reasons,
            ["Its branch stays in repo, with 1 unpushed commit"]
        );

        // A stash is the repository's, not the worktree's.
        fs::write(tree.join("b.txt"), "2").unwrap();
        assert_eq!(one(&dir, "tree").verdict, Verdict::Work);
        git(&tree, &["stash", "-q"]);
        assert_eq!(one(&dir, "tree").verdict, Verdict::Safe);
        assert_eq!(one(&dir, "repo").verdict, Verdict::Work);

        git(&repo, &["worktree", "lock", "--reason", "usb", "../tree"]);
        assert_eq!(one(&dir, "tree").reasons, ["Locked: usb"]);
    }

    #[test]
    fn a_detached_worktree_is_safe_only_if_a_branch_has_its_commit() {
        let dir = parent("detached");
        let repo = cloned(&dir, "repo");
        git(&repo, &["worktree", "add", "-q", "--detach", "../tree"]);
        assert_eq!(one(&dir, "tree").verdict, Verdict::Safe);
        commit(&dir.join("tree"), "b.txt", "1", "only here", 2_000);
        let found = one(&dir, "tree");
        assert_eq!(found.verdict, Verdict::Work);
        assert_eq!(found.reasons, ["Its commit is on no branch"]);
    }

    #[test]
    fn a_detached_clone_with_a_commit_of_its_own() {
        let dir = parent("detached-clone");
        let repo = cloned(&dir, "repo");
        git(&repo, &["checkout", "-q", "--detach"]);
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
        commit(&repo, "b.txt", "1", "only here", 2_000);
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Work);
        assert_eq!(found.reasons, ["1 unpushed commit on no branch"]);
    }

    #[test]
    fn ignored_files_that_matter() {
        let dir = parent("ignored");
        let repo = cloned(&dir, "repo");
        let ignore = "node_modules/\n*.log\n.env\nprivate/\n";
        commit(&repo, ".gitignore", ignore, "ignore", 2_000);
        push(&repo, "main");
        fs::create_dir_all(repo.join("node_modules/pkg")).unwrap();
        fs::write(repo.join("node_modules/pkg/.env"), "").unwrap();
        fs::write(repo.join("debug.log"), "").unwrap();
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);

        fs::create_dir_all(repo.join("private/deep")).unwrap();
        fs::write(repo.join("private/deep/prod.tfvars"), "").unwrap();
        fs::write(repo.join(".env"), "").unwrap();
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Check);
        let deep = Path::new("private/deep/prod.tfvars");
        let deep = deep.components().collect::<PathBuf>();
        let expected = format!("Ignored by git: .env, {}", deep.display());
        assert_eq!(found.reasons, [expected]);
        assert_eq!(found.changes, 0);

        fs::remove_dir_all(repo.join("private")).unwrap();
        fs::remove_file(repo.join(".env")).unwrap();
        fs::create_dir(repo.join("private")).unwrap();
        git(&repo.join("private"), &["init", "-q", "other"]);
        let reasons = one(&dir, "repo").reasons;
        assert!(reasons[0].starts_with("Has another repository in it: private"));
    }

    #[test]
    fn a_bare_repository_in_an_ignored_folder() {
        let dir = parent("ignored-bare");
        let repo = cloned(&dir, "repo");
        commit(&repo, ".gitignore", "backups/\n", "ignore", 2_000);
        push(&repo, "main");
        fs::create_dir(repo.join("backups")).unwrap();
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
        git(
            &repo.join("backups"),
            &["init", "-q", "--bare", "archive.git"],
        );
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Check);
        assert!(found.reasons[0].starts_with("Has another repository in it: backups"));
        assert!(found.reasons[0].ends_with("archive.git"));
    }

    #[test]
    fn a_submodule_that_is_no_longer_checked_out() {
        let dir = parent("submodule");
        let repo = cloned(&dir, "repo");
        let library = bare_remote("folders-submodule-library");
        let seed = dir.join("seed");
        git(&dir, &["init", "-q", "seed"]);
        commit(&seed, "a.txt", "1", "first", 1_000);
        git(
            &seed,
            &["push", "-q", library.to_str().unwrap(), "HEAD:main"],
        );
        let allow = "protocol.file.allow=always";
        let url = library.to_str().unwrap();
        git(
            &repo,
            &[
                "-c",
                allow,
                "submodule",
                "add",
                "-q",
                "-b",
                "main",
                url,
                "lib",
            ],
        );
        git(&repo, &["commit", "-q", "-m", "add lib"]);
        push(&repo, "main");
        let expected = ["Has submodules, which may have work of their own"];
        assert_eq!(one(&dir, "repo").reasons, expected);

        // Its commits stay in `.git/modules`.
        git(&repo, &["submodule", "deinit", "-q", "-f", "lib"]);
        assert_eq!(one(&dir, "repo").reasons, expected);
        fs::remove_dir_all(repo.join(".git/modules")).unwrap();
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
    }

    #[test]
    fn a_main_branch_is_not_guessed() {
        let dir = parent("no-main");
        let repo = cloned(&dir, "repo");
        git(&repo, &["remote", "set-head", "origin", "--delete"]);
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Check);
        assert_eq!(
            found.reasons,
            ["No remote's main branch is known, to compare with"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_looked_in() {
        use std::os::unix::fs::PermissionsExt;
        let dir = parent("unreadable");
        let shut = dir.join("shut");
        fs::create_dir(&shut).unwrap();
        fs::set_permissions(&shut, fs::Permissions::from_mode(0o000)).unwrap();
        // Root can look in anyway.
        let locked = fs::read_dir(&shut).is_err();
        let found = one(&dir, "shut");
        fs::set_permissions(&shut, fs::Permissions::from_mode(0o755)).unwrap();
        if locked {
            assert_eq!((found.kind, found.verdict), (Kind::Broken, Verdict::Check));
            assert!(found.reasons[0].starts_with("Couldn't look in it"));
        }
        assert_eq!(one(&dir, "shut").kind, Kind::Plain);
    }

    #[cfg(unix)]
    #[test]
    fn an_overlooked_symlink_that_leads_nowhere() {
        let dir = parent("hidden-link");
        let repo = cloned(&dir, "repo");
        let link = repo.join("link");
        std::os::unix::fs::symlink("nowhere", &link).unwrap();
        git(&repo, &["add", "link"]);
        git(&repo, &["commit", "-q", "-m", "link"]);
        push(&repo, "main");
        git(&repo, &["update-index", "--skip-worktree", "link"]);
        fs::remove_file(&link).unwrap();
        // As a sparse checkout has it.
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
        std::os::unix::fs::symlink("elsewhere", &link).unwrap();
        let found = one(&dir, "repo");
        assert_eq!((found.verdict, found.changes), (Verdict::Check, 0));
    }

    #[test]
    fn edits_git_was_told_to_overlook() {
        let dir = parent("hidden");
        let repo = cloned(&dir, "repo");
        git(&repo, &["update-index", "--assume-unchanged", "a.txt"]);
        fs::write(repo.join("a.txt"), "secret").unwrap();
        let found = one(&dir, "repo");
        assert_eq!((found.verdict, found.changes), (Verdict::Check, 0));
        git(&repo, &["update-index", "--no-assume-unchanged", "a.txt"]);
        git(&repo, &["update-index", "--skip-worktree", "a.txt"]);
        assert_eq!(one(&dir, "repo").verdict, Verdict::Check);
    }

    #[test]
    fn commits_only_a_tag_has() {
        let dir = parent("tag");
        let repo = cloned(&dir, "repo");
        git(&repo, &["checkout", "-q", "--detach"]);
        commit(&repo, "b.txt", "1", "tagged", 2_000);
        git(&repo, &["tag", "v1"]);
        git(&repo, &["checkout", "-q", "main"]);
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Check);
        assert_eq!(found.reasons, ["1 commit only on tags"]);
    }

    #[test]
    fn repositories_with_nowhere_to_push() {
        let dir = parent("local");
        git(&dir, &["init", "-q", "empty"]);
        let found = one(&dir, "empty");
        assert_eq!(found.verdict, Verdict::Safe, "{:?}", found.reasons);
        assert_eq!(found.reasons, ["Nothing was committed"]);

        commit(&dir.join("empty"), "a.txt", "1", "first", 1_000);
        let found = one(&dir, "empty");
        assert_eq!((found.verdict, found.unpushed), (Verdict::Work, 1));

        // Pushed only to a folder beside it, which may be deleted next.
        let repo = cloned(&dir, "repo");
        git(&repo, &["remote", "set-url", "origin", "../empty"]);
        let found = one(&dir, "repo");
        assert_eq!(found.reasons, ["Its remote is a folder on this computer"]);

        // Nor when that's only where its address leads, or where it pushes.
        let expected = ["Its remote is a folder on this computer"];
        git(&repo, &["remote", "set-url", "origin", "mirror:repo.git"]);
        assert_eq!(one(&dir, "repo").verdict, Verdict::Safe);
        git(&repo, &["config", "url./backups/.insteadOf", "mirror:"]);
        assert_eq!(one(&dir, "repo").reasons, expected);
        git(&repo, &["config", "--unset", "url./backups/.insteadOf"]);
        git(
            &repo,
            &["remote", "set-url", "--push", "origin", "../empty"],
        );
        assert_eq!(one(&dir, "repo").reasons, expected);

        git(&dir, &["init", "-q", "--bare", "bare.git"]);
        let found = one(&dir, "bare.git");
        assert_eq!(
            (found.kind, found.verdict),
            (Kind::Repository, Verdict::Check)
        );
    }

    #[test]
    fn local_remotes() {
        for url in ["/a/b", "../b", "file:///a", "C:\\a", "C:/a", "./a:b", "b"] {
            assert!(is_local(url), "{url}");
        }
        for url in [
            "git@github.com:a/b.git",
            "https://x.org/a",
            "ssh://h/a",
            "host:a",
        ] {
            assert!(!is_local(url), "{url}");
        }
    }

    #[test]
    fn a_merge_in_the_middle() {
        let dir = parent("merge");
        let repo = cloned(&dir, "repo");
        let head = git(&repo, &["rev-parse", "HEAD"]);
        fs::write(repo.join(".git/MERGE_HEAD"), head).unwrap();
        let found = one(&dir, "repo");
        assert_eq!(found.verdict, Verdict::Work);
        assert_eq!(found.reasons, ["A merge isn't finished"]);
    }

    #[test]
    fn a_worktree_whose_repository_was_renamed() {
        let dir = parent("renamed");
        let repo = cloned(&dir, "before");
        git(&repo, &["worktree", "add", "-q", "-b", "side", "../tree"]);
        fs::rename(&repo, dir.join("after")).unwrap();

        let found = one(&dir, "tree");
        assert_eq!((found.kind, found.verdict), (Kind::Broken, Verdict::Check));
        assert_eq!(found.branch.as_deref(), Some("side"));
        assert_eq!(found.reasons.len(), 2);
        assert!(found.reasons[0].ends_with("before, is gone"), "{found:?}");
        assert!(found.reasons[1].contains("in after"), "{found:?}");

        // What it says to do works.
        git(&dir.join("after"), &["worktree", "repair"]);
        assert_eq!(one(&dir, "tree").verdict, Verdict::Safe);
    }

    #[test]
    fn a_relative_link_is_from_the_worktree() {
        let dir = parent("relative");
        cloned(&dir, "repo");
        let tree = dir.join("tree");
        fs::create_dir(&tree).unwrap();
        let link = |to: &str| fs::write(tree.join(".git"), format!("gitdir: {to}\n")).unwrap();
        link("../repo/.git/worktrees/tree");
        assert_eq!(one(&dir, "tree").reasons, ["repo no longer knows it"]);
        link("../moved/.git/worktrees/tree");
        let gone = dir.join("moved").display().to_string();
        assert_eq!(
            one(&dir, "tree").reasons,
            [format!("Its repository, {gone}, is gone")]
        );
    }

    #[test]
    fn a_broken_repository_does_not_stop_the_rest() {
        let dir = parent("broken");
        cloned(&dir, "good");
        fs::create_dir_all(dir.join("bad/.git")).unwrap();
        let found = survey(&dir, "").unwrap().folders;
        assert_eq!(found[0].kind, Kind::Broken);
        assert_eq!(found[0].verdict, Verdict::Check);
        assert!(found[0].reasons[0].starts_with("Git can't read it"));
        assert_eq!(found[1].verdict, Verdict::Safe);
    }

    /// Prints what's in the folders of NACHOGIT_FOLDERS, such as `~/code/app*`.
    #[test]
    #[ignore = "reads the folders named by NACHOGIT_FOLDERS"]
    fn survey_real_folders() {
        let named = PathBuf::from(std::env::var_os("NACHOGIT_FOLDERS").unwrap());
        let start = std::time::Instant::now();
        let found = survey(named.parent().unwrap(), &name_of(&named)).unwrap();
        println!("{} folders in {:?}", found.folders.len(), start.elapsed());
        for f in found.folders {
            println!(
                "{:?} {:?} {} | {:?} | {} changed, {} unpushed | {:?}",
                f.verdict, f.kind, f.name, f.branch, f.changes, f.unpushed, f.reasons
            );
        }
    }

    #[test]
    fn reads_the_time_of_a_reflog_line() {
        let line = "0000 1111 Ana Lopez <ana@example.com> 1700000000 -0800\tcommit: a > b 12";
        assert_eq!(reflog_time(line), Some(1_700_000_000));
        assert_eq!(reflog_time("nonsense"), None);
    }
}
