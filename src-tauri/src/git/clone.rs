//! Cloning a repository, through the `git` CLI so credential helpers and SSH
//! agents work as they do in a terminal.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli::{self, Access, Cancelled};

/// What git last reported while cloning.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Progress {
    /// Git's progress line, such as "Receiving objects:  45% (450/1000)".
    pub text: String,
    /// The percentage in that line, if it has one.
    pub percent: Option<u8>,
}

/// Clones `url` into a new folder `name` inside `parent`, reporting git's
/// progress as it goes, and returns the new repository's path. Setting
/// `cancel` stops the clone. On failure or cancel, a folder the clone
/// created is removed; an empty one that was already there is kept.
pub fn clone(
    url: &str,
    parent: &Path,
    name: &str,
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
    let (dest, existed) = check_target(parent, name)?;
    let name = name.trim();

    let mut last = None;
    let result = cli::network_watched(
        parent,
        Access::Write,
        // `--` keeps a URL from being read as an option.
        &["clone", "--", url, name],
        &mut |stderr| {
            if let Some(now) = last_progress(stderr)
                && last.as_ref() != Some(&now)
            {
                progress(now.clone());
                last = Some(now);
            }
            !cancel.load(Ordering::Relaxed)
        },
    );
    match result {
        Ok(_) => Ok(dest),
        Err(e) => {
            // Git removes what it made when it fails, but not when it's
            // killed, which a cancel can come to.
            if !existed
                && dest.exists()
                && let Err(rm) = std::fs::remove_dir_all(&dest)
            {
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
        Ok(_) => bail!(
            "{} already exists; choose another name or folder",
            dest.display()
        ),
    }
}

fn is_empty_dir(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none())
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
            |_| {},
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(dest, parent.join("copy"));
        assert_eq!(fs::read_to_string(dest.join("a.txt")).unwrap(), "hello\n");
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
        let err = clone(url, &parent, "taken", |_| {}, &none)
            .unwrap_err()
            .to_string();
        assert!(err.contains("already exists"), "{err}");
        assert!(parent.join("taken/keep.txt").exists());
        for bad in ["", "..", "a/b"] {
            assert!(clone(url, &parent, bad, |_| {}, &none).is_err(), "{bad:?}");
        }
        assert!(clone("--upload-pack=x", &parent, "x", |_| {}, &none).is_err());
        // An empty folder is fine, and kept.
        fs::create_dir(parent.join("empty")).unwrap();
        clone(url, &parent, "empty", |_| {}, &none).unwrap();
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
            |_| {},
            &none,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("git clone failed"), "{err}");
        assert!(!err.contains("Cloning into"), "{err}");
        assert!(!parent.join("nope").exists());

        let cancel = AtomicBool::new(true);
        let err = clone(src.to_str().unwrap(), &parent, "stopped", |_| {}, &cancel)
            .unwrap_err()
            .to_string();
        assert!(err.contains("cancelled"), "{err}");
        assert!(!parent.join("stopped").exists());
        let _ = fs::remove_dir_all(&src);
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
}
