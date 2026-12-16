//! Noticing changes made to a repository by anything else: a terminal, an
//! editor, another git client.
//!
//! File events are noisy, so they're gathered until they pause, then boiled
//! down to a [`Change`]: whether what git records moved, and whether the
//! files or the index did. What can't change anything NachoGit shows is left
//! out: git's own bookkeeping, and ignored files, which a running dev server
//! rewrites all the time.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use notify::event::ModifyKind;
use notify::{Config, EventKind, EventKindMask, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;

use super::cli::{self, Access};
use super::submodule;

/// What changed since the last one.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Change {
    /// Refs, stashes, worktrees, submodules or settings may have changed.
    pub git: bool,
    /// The index, files in the working tree, or a merge or rebase in progress
    /// may have changed.
    pub files: bool,
}

impl Change {
    const EVERYTHING: Self = Self {
        git: true,
        files: true,
    };
}

/// Events are reported once none has come for this long…
const QUIET: Duration = Duration::from_millis(120);
/// …or once this long has passed since the first.
const MAX_WAIT: Duration = Duration::from_secs(1);

/// Beyond this many changed files at once, they're not checked against
/// `.gitignore`; some of them surely matter.
const MAX_CHECKED: usize = 500;

/// How many folders to watch one by one, where that's needed. Linux limits
/// how many a user may watch in all, across every program.
const MAX_FOLDERS: usize = 4096;

/// Watches a repository until dropped.
pub struct Watch {
    sender: Sender<Message>,
}

impl Drop for Watch {
    fn drop(&mut self) {
        let _ = self.sender.send(Message::Stop);
    }
}

enum Message {
    Event(notify::Result<notify::Event>),
    Stop,
}

/// Starts watching the repository at `root`, calling `on_change` from another
/// thread until the [`Watch`] is dropped or it returns false.
pub fn start(root: &Path, on_change: impl FnMut(Change) -> bool + Send + 'static) -> Result<Watch> {
    // Linux has no way to watch a folder and all it contains at once, only to
    // watch each folder, which would be ruinous for `node_modules`.
    start_with(root, cfg!(target_os = "linux"), on_change)
}

fn start_with(
    root: &Path,
    per_folder: bool,
    mut on_change: impl FnMut(Change) -> bool + Send + 'static,
) -> Result<Watch> {
    let mut places = Places::find(root)?;
    let (sender, receiver) = mpsc::channel();
    let events = sender.clone();
    let mut watcher = RecommendedWatcher::new(
        move |event| {
            let _ = events.send(Message::Event(event));
        },
        // Without reads, which NachoGit itself makes after every change.
        Config::default().with_event_kinds(EventKindMask::CORE),
    )
    .context("couldn't start watching for changes")?;

    let mut git_folders = HashSet::new();
    let mut folders = HashSet::new();
    if per_folder {
        places.watch_git_folders(&mut watcher, &mut git_folders)?;
        places.watch_new_folders(&mut watcher, &mut folders);
    } else {
        for place in places.roots() {
            watcher
                .watch(place, RecursiveMode::Recursive)
                .with_context(|| format!("couldn't watch {}", place.display()))?;
        }
    }

    std::thread::Builder::new()
        .name("repo-watch".to_owned())
        .spawn(move || {
            while let Some(batch) = next_batch(&receiver, &places) {
                let mut change = batch.change(&places);
                if per_folder {
                    match places.watch_git_folders(&mut watcher, &mut git_folders) {
                        Ok(false) => {}
                        // What was put there before it was watched went unseen.
                        Ok(true) => change = Change::EVERYTHING,
                        Err(e) => log::warn!("couldn't watch the git directory for changes: {e}"),
                    }
                }
                // As after another commit is checked out, or .gitmodules edited.
                if change == Change::EVERYTHING {
                    places.find_submodules();
                }
                if per_folder && change.files {
                    places.watch_new_folders(&mut watcher, &mut folders);
                }
                if change != Change::default() && !on_change(change) {
                    break;
                }
            }
        })
        .context("couldn't start watching for changes")?;
    Ok(Watch { sender })
}

/// Waits for events and gathers them until they pause. None when it's time to stop.
fn next_batch(receiver: &Receiver<Message>, places: &Places) -> Option<Batch> {
    let mut batch = Batch::default();
    let mut message = receiver.recv().ok()?;
    let started = Instant::now();
    loop {
        match message {
            Message::Stop => return None,
            Message::Event(event) => batch.add(event, places),
        }
        let left = MAX_WAIT.saturating_sub(started.elapsed()).min(QUIET);
        message = match receiver.recv_timeout(left) {
            Ok(next) => next,
            Err(RecvTimeoutError::Timeout) => return Some(batch),
            Err(RecvTimeoutError::Disconnected) => return None,
        };
        // Under a steady stream of events the timeout above never comes.
        if started.elapsed() >= MAX_WAIT {
            if let Message::Stop = message {
                return None;
            }
            if let Message::Event(event) = message {
                batch.add(event, places);
            }
            return Some(batch);
        }
    }
}

/// What a run of events adds up to so far.
#[derive(Default)]
struct Batch {
    change: Change,
    /// Files in the working tree that matter only if git doesn't ignore them.
    maybe_ignored: HashSet<String>,
}

impl Batch {
    fn add(&mut self, event: notify::Result<notify::Event>, places: &Places) {
        let event = match event {
            Ok(event) => event,
            Err(e) => {
                log::warn!("watching for changes: {e}");
                self.everything();
                return;
            }
        };
        // Not every system leaves reads out when asked to.
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        // The system lost track of some events.
        if event.need_rescan() {
            self.everything();
            return;
        }
        // Adding, removing and renaming are told apart from this.
        let modified =
            matches!(event.kind, EventKind::Modify(kind) if !matches!(kind, ModifyKind::Name(_)));
        for path in &event.paths {
            let meaning = places.classify(path);
            // Windows also reports the folder something changed in, even when
            // that something is ignored. It gets an event of its own.
            if modified && meaning != Meaning::Nothing && is_folder(path) {
                continue;
            }
            match meaning {
                Meaning::Nothing => {}
                Meaning::Git => self.change.git = true,
                Meaning::Files => self.change.files = true,
                Meaning::Both => self.everything(),
                Meaning::File(file) => {
                    if self.maybe_ignored.len() < MAX_CHECKED {
                        self.maybe_ignored.insert(file);
                    } else {
                        self.change.files = true;
                    }
                }
            }
        }
    }

    fn everything(&mut self) {
        self.change = Change::EVERYTHING;
    }

    fn change(mut self, places: &Places) -> Change {
        if !self.change.files && !self.maybe_ignored.is_empty() {
            self.change.files = places.any_not_ignored(&self.maybe_ignored);
        }
        self.change
    }
}

/// What a change to one path can mean.
#[derive(Debug, PartialEq, Eq)]
enum Meaning {
    Nothing,
    Git,
    Files,
    Both,
    /// A file in the working tree, named from its root with `/` separators.
    File(String),
}

/// Where a repository keeps its things.
struct Places {
    /// The working tree; None for a bare repository.
    worktree: Option<PathBuf>,
    /// This worktree's own git directory.
    git_dir: PathBuf,
    /// The git directory shared by every worktree, the same unless this is a
    /// linked one.
    common_dir: PathBuf,
    /// Submodules' folders, from the root. Their files are their own business.
    submodules: Vec<PathBuf>,
}

impl Places {
    fn find(root: &Path) -> Result<Self> {
        // Events name real paths, so compare with those.
        let root = root.canonicalize()?;
        let ask = |args: &[&str]| -> Result<String> {
            let out = cli::read(&root, args)?;
            Ok(String::from_utf8_lossy(&out)
                .trim_end_matches(['\r', '\n'])
                .to_owned())
        };
        // Relative to `root` unless absolute, which join() leaves as it is.
        let dir = |args: &[&str]| -> Result<PathBuf> {
            let path = root.join(ask(args)?);
            Ok(path.canonicalize()?)
        };
        let git_dir = dir(&["rev-parse", "--absolute-git-dir"])?;
        let common_dir = dir(&["rev-parse", "--git-common-dir"])?;
        let bare = ask(&["rev-parse", "--is-inside-work-tree"])? != "true";
        let mut places = Self {
            worktree: (!bare).then_some(root),
            git_dir,
            common_dir,
            submodules: Vec::new(),
        };
        places.find_submodules();
        Ok(places)
    }

    /// Reads which folders are submodules, keeping the last answer if that fails.
    fn find_submodules(&mut self) {
        let Some(root) = &self.worktree else { return };
        match submodule::list(root) {
            Ok(list) => self.submodules = list.iter().map(|s| PathBuf::from(&s.path)).collect(),
            Err(e) => log::warn!("couldn't list submodules to watch for changes: {e:#}"),
        }
    }

    /// The folders that hold everything, none inside another.
    fn roots(&self) -> Vec<&Path> {
        let all: Vec<&Path> = [
            self.worktree.as_deref(),
            Some(self.common_dir.as_path()),
            Some(self.git_dir.as_path()),
        ]
        .into_iter()
        .flatten()
        .collect();
        let mut roots: Vec<&Path> = Vec::new();
        for (i, path) in all.iter().enumerate() {
            let covered = all
                .iter()
                .enumerate()
                .any(|(j, other)| path.starts_with(other) && (path != other || j < i));
            if !covered {
                roots.push(path);
            }
        }
        roots
    }

    /// Watches the few folders in the git directory that matter, for systems
    /// that watch folders one by one, leaving out those in `watched`, and adds
    /// them to it. Returns whether there were any. Commits made inside
    /// submodules go unnoticed there until something else changes or the
    /// window is focused.
    fn watch_git_folders(
        &self,
        watcher: &mut RecommendedWatcher,
        watched: &mut HashSet<PathBuf>,
    ) -> Result<bool> {
        // Git makes some of these only once they're needed, and may remove
        // them again, which takes the watch with it.
        watched.retain(|path| path.is_dir());
        let mut added = false;
        for (path, mode) in [
            (self.git_dir.clone(), RecursiveMode::NonRecursive),
            (self.common_dir.clone(), RecursiveMode::NonRecursive),
            (self.common_dir.join("info"), RecursiveMode::NonRecursive),
            (self.common_dir.join("refs"), RecursiveMode::Recursive),
            (self.common_dir.join("reftable"), RecursiveMode::Recursive),
            (self.common_dir.join("worktrees"), RecursiveMode::Recursive),
            (
                self.common_dir.join("logs/refs"),
                RecursiveMode::NonRecursive,
            ),
        ] {
            if !watched.contains(&path) && path.is_dir() {
                watcher.watch(&path, mode)?;
                watched.insert(path);
                added = true;
            }
        }
        Ok(added)
    }

    /// Watches each folder of the working tree that git doesn't ignore,
    /// leaving out those in `watched`, and adds them to it. Stops watching
    /// those that git ignores by now.
    fn watch_new_folders(&self, watcher: &mut RecommendedWatcher, watched: &mut HashSet<PathBuf>) {
        let Some(root) = &self.worktree else { return };
        let args = [
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ];
        let Ok(out) = cli::read(root, &args) else {
            return;
        };
        let mut folders = HashSet::from([PathBuf::new()]);
        for file in String::from_utf8_lossy(&out).split('\0') {
            for folder in Path::new(file).ancestors().skip(1) {
                if !folders.insert(folder.to_owned()) {
                    break;
                }
            }
        }
        folders.extend(self.untracked_folders(root));
        watched.retain(|folder| {
            let path = root.join(folder);
            // A folder that went away took its watch with it.
            if !path.is_dir() {
                return false;
            }
            if !folders.contains(folder)
                && let Err(e) = watcher.unwatch(&path)
            {
                log::debug!("couldn't stop watching {}: {e}", path.display());
            }
            folders.contains(folder)
        });
        let mut new: Vec<PathBuf> = folders.difference(watched).cloned().collect();
        new.sort_by_key(|f| f.components().count());
        for folder in new {
            if watched.len() >= MAX_FOLDERS {
                log::info!("watching only the first {MAX_FOLDERS} folders for changes");
                return;
            }
            let path = root.join(&folder);
            if !path.is_dir() {
                continue;
            }
            if let Err(e) = watcher.watch(&path, RecursiveMode::NonRecursive) {
                log::warn!("couldn't watch {} for changes: {e}", path.display());
                return;
            }
            watched.insert(folder);
        }
    }

    /// Folders with nothing tracked in them, empty ones included: git lists
    /// files, so it doesn't mention those. The first file put in one would go
    /// unseen.
    fn untracked_folders(&self, root: &Path) -> Vec<PathBuf> {
        let args = [
            "ls-files",
            "-z",
            "--others",
            "--exclude-standard",
            "--directory",
        ];
        let Ok(out) = cli::read(root, &args) else {
            return Vec::new();
        };
        // Only the topmost ones, ending in "/". Go through what's in them.
        let mut level: Vec<String> = String::from_utf8_lossy(&out)
            .split('\0')
            .filter_map(|path| path.strip_suffix('/').map(str::to_owned))
            .collect();
        let mut found = Vec::new();
        while !level.is_empty() && found.len() < MAX_FOLDERS {
            // Another repository's files are its own business.
            level.retain(|folder| !root.join(folder).join(".git").exists());
            let inside: HashSet<String> = level
                .iter()
                .flat_map(|folder| {
                    let entries = root.join(folder).read_dir().into_iter().flatten().flatten();
                    entries
                        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
                        .map(move |e| format!("{folder}/{}", e.file_name().to_string_lossy()))
                })
                .collect();
            found.extend(level.iter().map(PathBuf::from));
            let Ok(ignored) = ignored(root, &inside) else {
                break;
            };
            level = inside.difference(&ignored).cloned().collect();
        }
        found
    }

    fn classify(&self, path: &Path) -> Meaning {
        if let Ok(inside) = path.strip_prefix(&self.git_dir) {
            return classify_git(inside, true);
        }
        if let Ok(inside) = path.strip_prefix(&self.common_dir) {
            return classify_git(inside, false);
        }
        let Some(inside) = self
            .worktree
            .as_ref()
            .and_then(|root| path.strip_prefix(root).ok())
        else {
            return Meaning::Nothing;
        };
        // Another repository's git directory, or a submodule's files.
        if inside.components().any(|c| c.as_os_str() == ".git")
            || self.submodules.iter().any(|s| inside.starts_with(s))
        {
            return Meaning::Nothing;
        }
        let parts: Vec<_> = inside
            .components()
            .filter_map(|c| match c {
                Component::Normal(part) => Some(part.to_string_lossy()),
                _ => None,
            })
            .collect();
        match parts.last().map(AsRef::as_ref) {
            None => Meaning::Nothing,
            // These decide which submodules and LFS files there are, and what's ignored.
            Some(".gitmodules" | ".gitattributes" | ".gitignore") => Meaning::Both,
            Some(_) => Meaning::File(parts.join("/")),
        }
    }

    /// Whether any of `files` isn't ignored. Also true when git can't say.
    fn any_not_ignored(&self, files: &HashSet<String>) -> bool {
        let Some(root) = &self.worktree else {
            return false;
        };
        ignored(root, files).map_or(true, |ignored| ignored.len() < files.len())
    }
}

/// Those of `paths`, named from `root` with `/` separators, that git ignores.
fn ignored(root: &Path, paths: &HashSet<String>) -> Result<HashSet<String>> {
    if paths.is_empty() {
        return Ok(HashSet::new());
    }
    // "./" keeps a name starting with ":" from being read as a pattern.
    let input: String = paths.iter().map(|f| format!("./{f}\0")).collect();
    let out = cli::run(
        root,
        Access::Read,
        &["check-ignore", "-z", "--stdin"],
        Some(input.as_bytes()),
        &[1],
    )?;
    Ok(String::from_utf8_lossy(&out)
        .split_terminator('\0')
        .map(|path| path.strip_prefix("./").unwrap_or(path).to_owned())
        .collect())
}

/// Whether `path` is a folder itself, rather than a link to one.
fn is_folder(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| m.is_dir())
}

/// What a change to `path` in the git directory can mean. `own` says whether
/// it's this worktree's own git directory, or the one it shares with others.
fn classify_git(path: &Path, own: bool) -> Meaning {
    let parts: Vec<_> = path
        .components()
        .map(|c| c.as_os_str().to_string_lossy())
        .collect();
    let parts: Vec<&str> = parts.iter().map(AsRef::as_ref).collect();
    // Git writes the new contents here first, then renames it into place.
    if parts.last().is_some_and(|name| name.ends_with(".lock")) {
        return Meaning::Nothing;
    }
    match parts.as_slice() {
        ["HEAD"] => Meaning::Both,
        ["index"] if own => Meaning::Files,
        [
            "MERGE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "rebase-merge" | "rebase-apply",
            ..,
        ] if own => Meaning::Files,
        ["packed-refs"] | ["refs" | "reftable", ..] | ["logs", "refs", "stash"] => Meaning::Git,
        ["config" | "config.worktree"] | ["info", "exclude" | "attributes"] => Meaning::Both,
        // Another worktree was added, removed, locked or moved to another commit.
        ["worktrees"] | ["worktrees", _] | ["worktrees", _, "HEAD" | "locked" | "gitdir"] => {
            Meaning::Git
        }
        // A submodule moved to another commit.
        ["modules", .., "HEAD"] => Meaning::Both,
        _ => Meaning::Nothing,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    const GIT: Change = Change {
        git: true,
        files: false,
    };

    /// Collects changes until none has come for a while.
    struct Seen {
        _watch: Watch,
        changes: Receiver<Change>,
    }

    impl Seen {
        fn start(dir: &Path, per_folder: bool) -> Self {
            let (send, changes) = mpsc::channel();
            let watch = start_with(dir, per_folder, move |c| send.send(c).is_ok()).unwrap();
            let seen = Seen {
                _watch: watch,
                changes,
            };
            // Events from just before the start can still arrive.
            seen.settle();
            seen
        }

        fn settle(&self) -> Change {
            let mut all = Change::default();
            while let Ok(c) = self.changes.recv_timeout(Duration::from_millis(1500)) {
                all.git |= c.git;
                all.files |= c.files;
            }
            all
        }
    }

    fn sees_what_matters(name: &str, per_folder: bool) {
        let dir = temp_repo(name);
        fs::write(dir.join(".gitignore"), "node_modules/\n*.log\n").unwrap();
        fs::create_dir_all(dir.join("src")).unwrap();
        commit(&dir, "src/a.txt", "1\n", "one", 1_000);
        fs::create_dir_all(dir.join("node_modules/x")).unwrap();
        let seen = Seen::start(&dir, per_folder);

        // Ignored files, and reading the repository as NachoGit does.
        fs::write(dir.join("node_modules/x/y.js"), "1").unwrap();
        fs::write(dir.join("src/dev.log"), "1").unwrap();
        git(&dir, &["--no-optional-locks", "status"]);
        assert_eq!(seen.settle(), Change::default());

        fs::write(dir.join("src/a.txt"), "2\n").unwrap();
        assert!(seen.settle().files);

        // A branch made elsewhere doesn't move HEAD or touch a file.
        git(&dir, &["branch", "other/topic"]);
        assert_eq!(seen.settle(), GIT);

        git(&dir, &["commit", "-q", "-am", "two"]);
        let change = seen.settle();
        assert!(change.git && change.files, "{change:?}");

        // Files in a folder that's new.
        fs::create_dir_all(dir.join("new/deep")).unwrap();
        fs::write(dir.join("new/deep/b.txt"), "1\n").unwrap();
        assert!(seen.settle().files);
        fs::write(dir.join("new/deep/b.txt"), "2\n").unwrap();
        assert!(seen.settle().files);

        drop(seen);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sees_what_matters_watching_the_whole_tree() {
        // Recursive watches exist everywhere, though on Linux they cost more.
        sees_what_matters("watch-tree", false);
    }

    #[test]
    fn sees_what_matters_watching_folder_by_folder() {
        sees_what_matters("watch-folders", true);
    }

    #[test]
    fn a_folder_matters_when_it_comes_or_goes_not_when_modified() {
        use notify::event::{CreateKind, RenameMode};
        let dir = temp_repo("watch-modified-folder");
        fs::create_dir_all(dir.join("src")).unwrap();
        commit(&dir, "src/a.txt", "1\n", "one", 1_000);
        let places = Places::find(&dir).unwrap();
        let root = places.worktree.clone().unwrap();
        let change = |kind: EventKind, path: &str| {
            let mut batch = Batch::default();
            let event = notify::Event::new(kind).add_path(root.join(path));
            batch.add(Ok(event), &places);
            batch.change(&places)
        };
        let files = Change {
            git: false,
            files: true,
        };

        // As Windows reports a folder when something in it was written.
        let modified = EventKind::Modify(ModifyKind::Any);
        assert_eq!(change(modified, "src"), Change::default());
        assert_eq!(change(modified, ".git/refs/heads"), Change::default());
        assert_eq!(change(modified, "src/a.txt"), files);
        assert_eq!(change(modified, ".git/refs/heads/main"), GIT);

        let renamed = EventKind::Modify(ModifyKind::Name(RenameMode::To));
        assert_eq!(change(renamed, "src"), files);
        assert_eq!(change(EventKind::Create(CreateKind::Folder), "src"), files);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sees_folders_that_start_empty_or_stop_being_ignored() {
        let dir = temp_repo("watch-empty");
        fs::write(dir.join(".gitignore"), "node_modules/\n").unwrap();
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        fs::create_dir_all(dir.join("notes/deep")).unwrap();
        fs::create_dir_all(dir.join("notes/node_modules/x")).unwrap();
        let seen = Seen::start(&dir, true);

        fs::write(dir.join("notes/deep/b.txt"), "1\n").unwrap();
        assert!(seen.settle().files);
        fs::write(dir.join("notes/node_modules/x/y.js"), "1").unwrap();
        assert_eq!(seen.settle(), Change::default());

        // Made while watching, and only used later.
        fs::create_dir_all(dir.join("later")).unwrap();
        seen.settle();
        fs::write(dir.join("later/c.txt"), "1\n").unwrap();
        assert!(seen.settle().files);

        // Ignored from a file in the git directory.
        fs::create_dir_all(dir.join(".git/info")).unwrap();
        seen.settle();
        fs::write(dir.join(".git/info/exclude"), "later/\n").unwrap();
        assert!(seen.settle().files);
        fs::write(dir.join("later/c.txt"), "2\n").unwrap();
        assert_eq!(seen.settle(), Change::default());
        fs::write(dir.join(".git/info/exclude"), "").unwrap();
        assert!(seen.settle().files);
        fs::write(dir.join("later/c.txt"), "3\n").unwrap();
        assert!(seen.settle().files);

        drop(seen);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_folder_that_stops_being_a_submodule_counts_again() {
        let dir = temp_repo("watch-submodule");
        let lib = temp_repo("watch-submodule-lib");
        commit(&lib, "x.txt", "1\n", "lib", 1_000);
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        let url = lib.to_str().unwrap();
        git(
            &dir,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                url,
                "vendor/ui",
            ],
        );
        git(&dir, &["commit", "-q", "-m", "with a submodule"]);
        let seen = Seen::start(&dir, cfg!(target_os = "linux"));
        let file = dir.join("vendor/ui/x.txt");
        fs::write(&file, "2\n").unwrap();
        assert_eq!(seen.settle(), Change::default());

        git(&dir, &["rm", "-q", "-f", "vendor/ui"]);
        fs::create_dir_all(dir.join("vendor/ui")).unwrap();
        fs::write(&file, "3\n").unwrap();
        seen.settle();
        fs::write(&file, "4\n").unwrap();
        assert!(seen.settle().files);

        drop(seen);
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&lib);
    }

    #[test]
    fn a_linked_worktree_sees_refs_moved_from_the_main_one() {
        let dir = temp_repo("watch-linked");
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        let linked = dir.with_extension("linked");
        let _ = fs::remove_dir_all(&linked);
        git(
            &dir,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "side",
                linked.to_str().unwrap(),
            ],
        );
        let seen = Seen::start(&linked, cfg!(target_os = "linux"));
        commit(&dir, "a.txt", "2\n", "two", 2_000);
        assert_eq!(seen.settle(), GIT);
        git(&linked, &["switch", "-q", "--detach"]);
        assert!(seen.settle().git);
        drop(seen);
        let _ = fs::remove_dir_all(&linked);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tells_gits_bookkeeping_from_what_it_records() {
        use Meaning::*;
        for (path, own, shared) in [
            ("HEAD", Both, Both),
            ("HEAD.lock", Nothing, Nothing),
            ("index", Files, Nothing),
            ("refs/heads/main", Git, Git),
            ("refs/remotes/origin/a/b", Git, Git),
            ("refs/heads/main.lock", Nothing, Nothing),
            ("logs/HEAD", Nothing, Nothing),
            ("logs/refs/stash", Git, Git),
            ("objects/ab/cdef", Nothing, Nothing),
            ("FETCH_HEAD", Nothing, Nothing),
            ("rebase-merge/msgnum", Files, Nothing),
            ("worktrees/x/HEAD", Git, Git),
            ("worktrees/x/index", Nothing, Nothing),
            ("modules/libs/ui/HEAD", Both, Both),
            ("", Nothing, Nothing),
        ] {
            assert_eq!(classify_git(Path::new(path), true), own, "{path}");
            assert_eq!(classify_git(Path::new(path), false), shared, "{path}");
        }
    }
}
