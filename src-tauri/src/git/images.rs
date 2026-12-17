//! The two versions of an image a file diff compares, for showing them.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};

use super::cli::{self, Access};
use super::conflict;
use super::diff::{self, DiffSource, LfsObject};

/// Images larger than this aren't sent to the window.
const MAX_BYTES: u64 = 20 * 1024 * 1024;

/// An LFS pointer is never longer than this.
const MAX_POINTER: usize = 1024;

/// Which diff the image is from.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Source {
    /// A commit against its first parent.
    Commit {
        id: String,
    },
    /// One commit against another.
    Range {
        from: String,
        to: String,
    },
    Working {
        source: DiffSource,
    },
    /// Our side of a conflict and theirs, in that order.
    Conflict,
}

/// The file before and after. None where it doesn't exist.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Versions {
    pub old: Option<Version>,
    pub new: Option<Version>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    /// In bytes; of the large file when it's stored with Git LFS.
    pub size: u64,
    #[serde(flatten)]
    pub content: Content,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "state", content = "data")]
pub enum Content {
    /// The file, in base64.
    Ready(String),
    TooLarge,
    /// Stored with Git LFS, and not on this computer.
    NotDownloaded,
}

/// Reads both versions of `path`, which was `old_path` before if that's given.
pub fn versions(
    dir: &Path,
    path: &str,
    old_path: Option<&str>,
    source: &Source,
) -> Result<Versions> {
    let before = old_path.unwrap_or(path);
    let (old, new) = match source {
        Source::Commit { id } => (
            stored(dir, &format!("{id}^1:{before}"))?,
            stored(dir, &format!("{id}:{path}"))?,
        ),
        Source::Range { from, to } => (
            stored(dir, &format!("{from}:{before}"))?,
            stored(dir, &format!("{to}:{path}"))?,
        ),
        Source::Working { source } => match source {
            DiffSource::Staged => (
                stored(dir, &format!("HEAD:{before}"))?,
                stored(dir, &format!(":0:{path}"))?,
            ),
            DiffSource::Unstaged => (stored(dir, &format!(":0:{before}"))?, on_disk(dir, path)?),
            DiffSource::Untracked => (None, on_disk(dir, path)?),
        },
        Source::Conflict => {
            let side = |id: Option<String>| id.map_or(Ok(None), |id| stored(dir, &id));
            let (ours, theirs) = conflict::blobs(dir, path)?;
            (side(ours)?, side(theirs)?)
        }
    };
    Ok(Versions { old, new })
}

/// The version git has under `spec`, such as `HEAD:logo.png`.
fn stored(dir: &Path, spec: &str) -> Result<Option<Version>> {
    let ask = |args: &[&str]| -> Result<String> {
        let out = cli::run(dir, Access::Read, args, None, &[1])?;
        Ok(String::from_utf8_lossy(&out).trim().to_owned())
    };
    let id = ask(&["rev-parse", "-q", "--verify", spec])?;
    if id.is_empty() {
        return Ok(None);
    }
    let size = ask(&["cat-file", "-s", &id])?
        .parse()
        .context("git gave no size for the image")?;
    if size > MAX_BYTES {
        return Ok(Some(too_large(size)));
    }
    version(dir, cli::read(dir, &["cat-file", "blob", &id])?).map(Some)
}

/// The version in the working folder.
fn on_disk(dir: &Path, path: &str) -> Result<Option<Version>> {
    let file = dir.join(path);
    // A link counts as what it is, not as the file it leads to, as in git.
    let Ok(meta) = fs::symlink_metadata(&file) else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Ok(None);
    }
    if meta.len() > MAX_BYTES {
        return Ok(Some(too_large(meta.len())));
    }
    let bytes = fs::read(&file).with_context(|| format!("couldn't read {path}"))?;
    version(dir, bytes).map(Some)
}

/// `bytes`, or the large file they stand for if they're a Git LFS pointer.
fn version(dir: &Path, bytes: Vec<u8>) -> Result<Version> {
    if let Some(object) = pointer(&bytes) {
        return large_file(dir, &object);
    }
    Ok(ready(&bytes))
}

fn ready(bytes: &[u8]) -> Version {
    Version {
        size: bytes.len() as u64,
        content: Content::Ready(STANDARD.encode(bytes)),
    }
}

fn too_large(size: u64) -> Version {
    Version {
        size,
        content: Content::TooLarge,
    }
}

fn pointer(bytes: &[u8]) -> Option<LfsObject> {
    if bytes.len() > MAX_POINTER {
        return None;
    }
    let lines: Vec<&str> = std::str::from_utf8(bytes).ok()?.lines().collect();
    diff::lfs_pointer(&lines)
}

/// The file `object` stands for, if Git LFS has downloaded it. It's never
/// downloaded for this.
fn large_file(dir: &Path, object: &LfsObject) -> Result<Version> {
    let LfsObject { oid, size } = object;
    let file = lfs_storage(dir)?
        .join("objects")
        .join(&oid[..2])
        .join(&oid[2..4])
        .join(oid);
    let here = fs::metadata(&file).is_ok_and(|m| m.is_file() && m.len() == *size);
    if !here {
        return Ok(Version {
            size: *size,
            content: Content::NotDownloaded,
        });
    }
    if *size > MAX_BYTES {
        return Ok(too_large(*size));
    }
    let bytes = fs::read(&file).context("couldn't read the file Git LFS downloaded")?;
    Ok(ready(&bytes))
}

/// Where Git LFS keeps what it downloads: `lfs.storage`, or `lfs` in the git
/// folder that worktrees share.
fn lfs_storage(dir: &Path) -> Result<PathBuf> {
    let line = |out: Vec<u8>| {
        String::from_utf8_lossy(&out)
            .trim_end_matches(['\r', '\n'])
            .to_owned()
    };
    let git_dir = dir.join(line(cli::read(dir, &["rev-parse", "--git-common-dir"])?));
    let args = ["config", "--type=path", "--get", "lfs.storage"];
    let set = line(cli::run(dir, Access::Read, &args, None, &[1])?);
    Ok(git_dir.join(if set.is_empty() { "lfs" } else { &set }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};

    const OID: &str = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";

    fn working(source: DiffSource) -> Source {
        Source::Working { source }
    }

    #[test]
    fn reads_both_sides_of_each_diff() {
        let dir = temp_repo("images-sides");
        commit(&dir, "a.png", "one", "One", 1_000);
        let first = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["mv", "a.png", "b [1].png"]);
        commit(&dir, "b [1].png", "two!", "Two", 2_000);
        let second = git(&dir, &["rev-parse", "HEAD"]);
        fs::write(dir.join("b [1].png"), "three").unwrap();
        git(&dir, &["add", "."]);
        fs::write(dir.join("b [1].png"), "fourth").unwrap();

        let see = |path, old, source| {
            let v = versions(&dir, path, old, &source).unwrap();
            (v.old, v.new)
        };
        let is = |text: &str| Some(ready(text.as_bytes()));
        let of = |id: &str| Source::Commit { id: id.to_owned() };
        assert_eq!(see("a.png", None, of(&first)), (None, is("one")));
        let renamed = see("b [1].png", Some("a.png"), of(&second));
        assert_eq!(renamed, (is("one"), is("two!")));
        assert_eq!(see("a.png", None, of(&second)), (is("one"), None));
        let staged = see("b [1].png", None, working(DiffSource::Staged));
        assert_eq!(staged, (is("two!"), is("three")));
        let unstaged = see("b [1].png", None, working(DiffSource::Unstaged));
        assert_eq!(unstaged, (is("three"), is("fourth")));
        let untracked = see("b [1].png", None, working(DiffSource::Untracked));
        assert_eq!(untracked, (None, is("fourth")));
        fs::remove_file(dir.join("b [1].png")).unwrap();
        let deleted = see("b [1].png", None, working(DiffSource::Unstaged));
        assert_eq!(deleted, (is("three"), None));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_both_sides_of_a_conflict_even_once_resolved() {
        let dir = temp_repo("images-conflict");
        commit(&dir, "a.png", "\0one", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "a.png", "\0theirs", "feature", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "a.png", "\0ours", "main", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();
        let sides = Versions {
            old: Some(ready(b"\0ours")),
            new: Some(ready(b"\0theirs")),
        };
        let see = || versions(&dir, "a.png", None, &Source::Conflict).unwrap();
        assert_eq!(see(), sides);
        git(&dir, &["add", "a.png"]);
        assert_eq!(see(), sides);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn says_when_an_image_is_too_large() {
        let dir = temp_repo("images-large");
        let file = fs::File::create(dir.join("a.png")).unwrap();
        file.set_len(MAX_BYTES + 1).unwrap();
        let v = versions(&dir, "a.png", None, &working(DiffSource::Untracked)).unwrap();
        assert_eq!(v.new, Some(too_large(MAX_BYTES + 1)));
        git(&dir, &["add", "."]);
        let v = versions(&dir, "a.png", None, &working(DiffSource::Staged)).unwrap();
        assert_eq!(v.new, Some(too_large(MAX_BYTES + 1)));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn follows_lfs_pointers_to_what_was_downloaded() {
        let dir = temp_repo("images-lfs");
        let text =
            format!("version https://git-lfs.github.com/spec/v1\noid sha256:{OID}\nsize 5\n");
        commit(&dir, "a.png", &text, "One", 1_000);
        let see = || {
            let id = git(&dir, &["rev-parse", "HEAD"]);
            versions(&dir, "a.png", None, &Source::Commit { id })
                .unwrap()
                .new
                .unwrap()
        };
        let missing = Version {
            size: 5,
            content: Content::NotDownloaded,
        };
        assert_eq!(see(), missing);
        let put = |storage: &str, content: &str| {
            let folder = dir.join(storage).join("objects/4d/7a");
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join(OID), content).unwrap();
        };
        // Cut short, as by a download that stopped.
        put(".git/lfs", "hel");
        assert_eq!(see(), missing);
        put(".git/lfs", "hello");
        assert_eq!(see(), ready(b"hello"));
        git(&dir, &["config", "lfs.storage", "big"]);
        assert_eq!(see(), missing);
        put(".git/big", "howdy");
        assert_eq!(see(), ready(b"howdy"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn leaves_links_alone() {
        let dir = temp_repo("images-link");
        std::os::unix::fs::symlink("/etc/hosts", dir.join("a.png")).unwrap();
        let v = versions(&dir, "a.png", None, &working(DiffSource::Untracked)).unwrap();
        assert_eq!(v.new, None);
        let _ = fs::remove_dir_all(&dir);
    }
}
