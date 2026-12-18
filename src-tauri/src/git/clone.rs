//! Cloning a repository, through the `git` CLI so credential helpers and SSH
//! agents work as they do in a terminal.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};

use super::cli::{self, Access, Cancelled};

/// What git last reported while cloning.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Progress {
    /// Git's progress line, such as "Receiving objects:  45% (450/1000)".
    pub text: String,
    /// The percentage in that line, if it has one.
    pub percent: Option<u8>,
}

/// How many commits of each branch [`Amount::Latest`] gets.
const LATEST: &str = "--depth=50";

/// How much of a repository to clone.
#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Amount {
    #[default]
    Everything,
    /// Every commit, but only the files checked out. Git gets an older
    /// version of a file from the remote when something asks for it.
    FilesWhenNeeded,
    /// The latest commits of each branch. The rest can be fetched later (see
    /// [`deepen`]).
    Latest,
    /// Every commit, but only the files at the top are checked out; the
    /// folders to check out are picked afterwards (see [`super::sparse`]).
    SomeFolders,
}

impl Amount {
    fn args(self) -> &'static [&'static str] {
        match self {
            Amount::Everything => &[],
            Amount::FilesWhenNeeded => &["--filter=blob:none"],
            // Alone, --depth gets only the default branch, and keeps every
            // later fetch to it.
            Amount::Latest => &[LATEST, "--no-single-branch"],
            Amount::SomeFolders => &["--filter=blob:none", "--sparse"],
        }
    }
}

/// Gets the commits a clone of only the latest ones left out.
pub fn deepen(dir: &Path) -> Result<()> {
    if !is_shallow(dir)? {
        return Ok(());
    }
    // Says no to --all. The remote it was cloned from has the rest, and is
    // usually called origin; another may not have all of it.
    let remotes = cli::read(dir, &["remote"])?;
    let remotes = String::from_utf8_lossy(&remotes);
    let mut remotes: Vec<&str> = remotes.lines().collect();
    remotes.sort_by_key(|r| *r != "origin");
    if remotes.is_empty() {
        bail!("this repository has no remote to get the rest from");
    }
    let mut problem = None;
    for remote in remotes {
        let args = ["fetch", "--unshallow", remote];
        match cli::network(dir, Access::Write, &args) {
            Ok(_) if !is_shallow(dir)? => return Ok(()),
            Ok(_) => {}
            Err(e) => problem = problem.or(Some(e)),
        }
    }
    Err(problem.unwrap_or_else(|| {
        anyhow!("none of this repository's remotes has the rest of the history")
    }))
}

fn is_shallow(dir: &Path) -> Result<bool> {
    let out = cli::read(dir, &["rev-parse", "--is-shallow-repository"])?;
    Ok(out.trim_ascii() == b"true")
}

/// Clones `url` into a new folder `name` inside `parent`, reporting git's
/// progress as it goes, and returns the new repository's path. Setting
/// `cancel` stops the clone. On failure or cancel, a folder the clone
/// created is removed; an empty one that was already there is emptied again.
pub fn clone(
    url: &str,
    parent: &Path,
    name: &str,
    amount: Amount,
    mut progress: impl FnMut(Progress),
    cancel: &AtomicBool,
) -> Result<PathBuf> {
    let url = url.trim();
    if url.is_empty() {
        bail!("enter the URL of the repository to clone");
    }
    if url.starts_with('-') {
        bail!("{url} isn't a repository URL");
    }
    // Two clones into one folder would have the loser's cleanup delete the
    // winner's files, so the folder is claimed for this clone.
    let (_claim, dest, existed) = Claim::take(parent, name)?;
    let name = name.trim();

    let mut args = vec!["clone"];
    args.extend(amount.args());
    // `--` keeps a URL from being read as an option.
    args.extend(["--", url, name]);
    let mut last = None;
    let result = cli::network_watched(parent, Access::Write, &args, &mut |stderr| {
        if let Some(now) = last_progress(stderr)
            && last.as_ref() != Some(&now)
        {
            progress(now.clone());
            last = Some(now);
        }
        !cancel.load(Ordering::Relaxed)
    });
    cli::forget_partial(&dest);
    match result {
        Ok(_) => Ok(dest),
        Err(e) => {
            // Git doesn't clean up when it's killed, which a cancel comes to.
            // The folder was empty or new, so all that's in it is the clone's.
            let cleaned = if existed {
                empty_dir(&dest)
            } else {
                std::fs::remove_dir_all(&dest)
            };
            if let Err(rm) = cleaned {
                log::warn!("couldn't remove the partial clone {}: {rm}", dest.display());
            }
            if e.is::<Cancelled>() {
                bail!("the clone was cancelled");
            }
            Err(e)
        }
    }
}

/// Checks that `name` can be cloned into inside `parent`: `parent` is a
/// folder and `name` is free there, or an empty folder. Returns the path and
/// whether it already exists.
pub fn check_target(parent: &Path, name: &str) -> Result<(PathBuf, bool)> {
    let name = name.trim();
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', '\0']) {
        bail!("{name:?} can't be a folder name; enter a name without slashes");
    }
    if !parent.is_dir() {
        bail!("{} isn't a folder", parent.display());
    }
    let dest = parent.join(name);
    match std::fs::symlink_metadata(&dest) {
        Err(_) => Ok((dest, false)),
        Ok(meta) if meta.is_dir() && is_empty_dir(&dest) => Ok((dest, true)),
        Ok(_) => Err(taken(&dest)),
    }
}

fn taken(dest: &Path) -> anyhow::Error {
    anyhow::anyhow!(
        "{} already exists; choose another name or folder",
        dest.display()
    )
}

fn is_empty_dir(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())
}

/// Removes everything inside `dir`, keeping `dir`.
fn empty_dir(dir: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            std::fs::remove_dir_all(entry.path())?;
        } else {
            std::fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// What identifies the folders clones are running into, so two can't
/// share one.
static CLAIMED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// A folder claimed for one clone until this is dropped.
struct Claim(Vec<String>);

impl Claim {
    /// Checks `name` in `parent` can be cloned into, makes it if it's new,
    /// and claims it. Returns the claim, the folder, and whether it was
    /// already there. Clones check and claim one at a time, so a folder
    /// another clone has taken, under any spelling, is refused here.
    fn take(parent: &Path, name: &str) -> Result<(Self, PathBuf, bool)> {
        let mut claimed = CLAIMED.lock().unwrap_or_else(|e| e.into_inner());
        let (dest, existed) = check_target(parent, name)?;
        if !existed {
            std::fs::create_dir(&dest).map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => taken(&dest),
                _ => anyhow::Error::new(e).context(format!("couldn't create {}", dest.display())),
            })?;
        }
        let keys = claim_keys(&dest);
        if keys.iter().any(|k| claimed.contains(k)) {
            if !existed {
                let _ = std::fs::remove_dir(&dest);
            }
            bail!("{} is already being cloned into", dest.display());
        }
        claimed.extend(keys.iter().cloned());
        Ok((Self(keys), dest, existed))
    }
}

/// Names for the folder `dest`: its path, lowercased because macOS and
/// Windows ignore case by default, and on Unix the folder itself (device
/// and inode), which also matches other spellings macOS treats as the
/// same name, such as an accented letter typed as one or two characters.
fn claim_keys(dest: &Path) -> Vec<String> {
    let path = dest
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .map_or_else(
            || dest.to_owned(),
            |p| p.join(dest.file_name().unwrap_or_default()),
        );
    let mut keys = vec![format!("path:{}", path.to_string_lossy().to_lowercase())];
    #[cfg(unix)]
    if let Ok(meta) = std::fs::metadata(dest) {
        use std::os::unix::fs::MetadataExt;
        keys.push(format!("file:{}:{}", meta.dev(), meta.ino()));
    }
    // Windows resolves a path to the folder's name as stored on disk.
    #[cfg(not(unix))]
    if let Ok(real) = dest.canonicalize() {
        keys.push(format!("real:{}", real.to_string_lossy().to_lowercase()));
    }
    keys
}

impl Drop for Claim {
    fn drop(&mut self) {
        CLAIMED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|k| !self.0.contains(k));
    }
}

/// The last progress line in the end of git's stderr. Git redraws a line
/// with carriage returns, so the line is whatever follows the last one.
fn last_progress(stderr: &[u8]) -> Option<Progress> {
    let text = String::from_utf8_lossy(stderr);
    let line = text
        .split(['\r', '\n'])
        .map(str::trim)
        .rfind(|l| !l.is_empty())?;
    let line = line.strip_prefix("remote:").map_or(line, str::trim_start);
    let percent = line.find('%').and_then(|end| {
        let digits = line[..end]
            .bytes()
            .rev()
            .take_while(u8::is_ascii_digit)
            .count();
        line[end - digits..end].parse::<u8>().ok()
    });
    Some(Progress {
        text: line.to_owned(),
        percent: percent.filter(|p| *p <= 100),
    })
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use crate::git::{diff, repo};

    fn source(name: &str) -> PathBuf {
        let dir = temp_repo(name);
        commit(&dir, "a.txt", "hello\n", "first", 1_000);
        dir
    }

    #[test]
    fn clones_into_a_new_folder() {
        let src = source("clone-src");
        let parent = temp_repo("clone-parent");
        let dest = clone(
            src.to_str().unwrap(),
            &parent,
            "copy",
            Amount::Everything,
            |_| {},
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(dest, parent.join("copy"));
        // Windows runners check out with CRLF line endings.
        let text = fs::read_to_string(dest.join("a.txt")).unwrap();
        assert_eq!(text.replace("\r\n", "\n"), "hello\n");
        assert_eq!(git(&dest, &["log", "--format=%s"]).trim(), "first");
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn refuses_a_folder_in_use_and_bad_names() {
        let src = source("clone-src-taken");
        let parent = temp_repo("clone-parent-taken");
        fs::create_dir(parent.join("taken")).unwrap();
        fs::write(parent.join("taken/keep.txt"), "keep\n").unwrap();
        let none = AtomicBool::new(false);
        let url = src.to_str().unwrap();
        let err = clone(url, &parent, "taken", Amount::Everything, |_| {}, &none)
            .unwrap_err()
            .to_string();
        assert!(err.contains("already exists"), "{err}");
        assert!(parent.join("taken/keep.txt").exists());
        for bad in ["", "..", "a/b"] {
            assert!(
                clone(url, &parent, bad, Amount::Everything, |_| {}, &none).is_err(),
                "{bad:?}"
            );
        }
        assert!(
            clone(
                "--upload-pack=x",
                &parent,
                "x",
                Amount::Everything,
                |_| {},
                &none
            )
            .is_err()
        );
        // An empty folder is fine, and kept.
        fs::create_dir(parent.join("empty")).unwrap();
        clone(url, &parent, "empty", Amount::Everything, |_| {}, &none).unwrap();
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn a_failed_or_cancelled_clone_leaves_nothing_behind() {
        let src = source("clone-src-cancel");
        let parent = temp_repo("clone-parent-cancel");
        let none = AtomicBool::new(false);
        let err = clone(
            parent.join("missing").to_str().unwrap(),
            &parent,
            "nope",
            Amount::Everything,
            |_| {},
            &none,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("git clone failed"), "{err}");
        assert!(!err.contains("Cloning into"), "{err}");
        assert!(!parent.join("nope").exists());

        let cancel = AtomicBool::new(true);
        let err = clone(
            src.to_str().unwrap(),
            &parent,
            "stopped",
            Amount::Everything,
            |_| {},
            &cancel,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("cancelled"), "{err}");
        assert!(!parent.join("stopped").exists());

        // A folder that was already there is kept, and emptied again.
        fs::create_dir(parent.join("kept")).unwrap();
        let err = clone(
            src.to_str().unwrap(),
            &parent,
            "kept",
            Amount::Everything,
            |_| {},
            &cancel,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("cancelled"), "{err}");
        assert!(is_empty_dir(&parent.join("kept")));
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn one_folder_is_cloned_into_once_at_a_time() {
        let parent = temp_repo("clone-parent-claim");
        let missing = parent.join("missing");
        let url = missing.to_str().unwrap();
        let none = AtomicBool::new(false);
        let busy = |name: &str| {
            let err = clone(url, &parent, name, Amount::Everything, |_| {}, &none)
                .unwrap_err()
                .to_string();
            assert!(err.contains("already being cloned"), "{name:?}: {err}");
        };
        let (claim, dest, existed) = Claim::take(&parent, "busy").unwrap();
        assert!(!existed && dest.is_dir());
        busy("busy");
        busy("BUSY");
        drop(claim);
        assert!(Claim::take(&parent, "busy").is_ok());

        // An accented letter as one character or as a letter and a
        // combining accent: one folder on macOS, two on most Linux disks.
        let (claim, ..) = Claim::take(&parent, "caf\u{e9}").unwrap();
        if parent.join("cafe\u{301}").exists() {
            busy("cafe\u{301}");
        }
        drop(claim);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn reads_the_last_progress_line() {
        let p = last_progress(
            b"Cloning into 'x'...\nremote: Counting objects: 100% (5/5), done.\n\
              Receiving objects:  12% (1/8)\rReceiving objects:  45% (4/8), 1.00 MiB | 2 MiB/s\r",
        )
        .unwrap();
        assert_eq!(p.text, "Receiving objects:  45% (4/8), 1.00 MiB | 2 MiB/s");
        assert_eq!(p.percent, Some(45));
        let p = last_progress(b"remote: Enumerating objects: 5, done.\n").unwrap();
        assert_eq!(p.text, "Enumerating objects: 5, done.");
        assert_eq!(p.percent, None);
        assert_eq!(last_progress(b""), None);
    }

    /// Clones `src` as from a server: git copies everything from a path.
    fn clone_some(src: &Path, parent: &Path, amount: Amount) -> PathBuf {
        git(src, &["config", "uploadpack.allowFilter", "true"]);
        git(src, &["config", "uploadpack.allowAnySHA1InWant", "true"]);
        let url = format!("file://{}", src.display());
        let none = AtomicBool::new(false);
        clone(&url, parent, "copy", amount, |_| {}, &none).unwrap()
    }

    #[test]
    fn clones_the_latest_commits_and_gets_the_rest_later() {
        let src = temp_repo("clone-src-shallow");
        for i in 0..55 {
            commit(&src, "a.txt", &format!("{i}\n"), "change", 1_000 + i);
        }
        git(&src, &["branch", "other", "HEAD~1"]);
        let parent = temp_repo("clone-parent-shallow");
        let dest = clone_some(&src, &parent, Amount::Latest);
        let snapshot = repo::load(&dest).unwrap();
        assert!(snapshot.shallow);
        assert!(snapshot.commits.len() < 55, "{}", snapshot.commits.len());
        assert!(snapshot.refs.iter().any(|r| r.short == "origin/other"));

        deepen(&dest).unwrap();
        let snapshot = repo::load(&dest).unwrap();
        assert!(!snapshot.shallow);
        assert_eq!(snapshot.commits.len(), 55);
        // Nothing left to get.
        deepen(&dest).unwrap();
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn older_files_come_when_they_are_needed() {
        let src = temp_repo("clone-src-partial");
        let text: String = (0..40).map(|i| format!("line {i}\n")).collect();
        commit(&src, "a.txt", &text, "first", 1_000);
        // Renamed and changed, which takes both versions to see.
        git(&src, &["mv", "a.txt", "b.txt"]);
        commit(&src, "b.txt", &format!("{text}more\n"), "second", 2_000);
        commit(&src, "b.txt", &format!("{text}other\n"), "third", 3_000);
        let parent = temp_repo("clone-parent-partial");
        let dest = clone_some(&src, &parent, Amount::FilesWhenNeeded);
        let missing = || {
            let args = ["rev-list", "--objects", "--all", "--missing=print"];
            let out = git(&dest, &args);
            out.lines().filter(|l| l.starts_with('?')).count()
        };
        assert_eq!(missing(), 2);

        let snapshot = repo::load(&dest).unwrap();
        assert_eq!(snapshot.commits.len(), 3);
        assert!(!snapshot.shallow);
        let second = &snapshot.commits[1].id;
        // Listed as far as they're known, without asking the remote.
        let files = || repo::commit_details(&dest, second).unwrap().files.unwrap();
        assert_eq!(files().len(), 2, "{:?}", files());
        assert_eq!(missing(), 2);

        diff::commit_file(&dest, second, "b.txt", Some("a.txt"), false).unwrap();
        assert_eq!(missing(), 0);
        assert_eq!(files().len(), 1, "{:?}", files());
        assert_eq!(files()[0].old_path.as_deref(), Some("a.txt"));
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn gets_the_rest_from_the_remote_that_has_it() {
        let src = temp_repo("clone-src-remotes");
        for i in 0..55 {
            commit(&src, "a.txt", &format!("{i}\n"), "change", 1_000 + i);
        }
        let parent = temp_repo("clone-parent-remotes");
        let dest = clone_some(&src, &parent, Amount::Latest);
        git(&dest, &["remote", "rename", "origin", "upstream"]);
        // A fork with nothing in it.
        let fork = temp_repo("clone-fork-remotes");
        let url = format!("file://{}", fork.display());
        git(&dest, &["remote", "add", "origin", &url]);
        deepen(&dest).unwrap();
        assert!(!repo::load(&dest).unwrap().shallow);
    }

    #[test]
    fn some_folders_checks_out_only_the_top_files() {
        let src = temp_repo("clone-src-sparse");
        fs::create_dir_all(src.join("art")).unwrap();
        fs::write(src.join("art/big.bin"), "big").unwrap();
        commit(&src, "README", "hi\n", "First", 1_000);
        let parent = temp_repo("clone-parent-sparse");
        let dest = clone_some(&src, &parent, Amount::SomeFolders);
        assert!(dest.join("README").exists());
        assert!(!dest.join("art/big.bin").exists());
        let sparse = repo::load(&dest).unwrap().sparse.unwrap();
        assert!(sparse.cone);
        assert!(sparse.folders.is_empty());
        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&parent);
    }
}
