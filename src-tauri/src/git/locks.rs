//! Git LFS file locks: telling everyone else that a file that can't be merged,
//! such as a texture, is being changed. They live on the remote, so listing
//! them, taking one and giving it back all need a connection.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::cli::{self, Access};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Lock {
    pub id: String,
    /// From the top of the repository, with slashes.
    pub path: String,
    /// Who holds it, as the remote calls them.
    pub owner: Option<String>,
    /// When it was taken, as in `2026-12-16T10:00:00Z`.
    pub locked_at: Option<String>,
    /// It's the user's own.
    pub ours: bool,
}

/// What `git lfs locks --verify --json` prints.
#[derive(Deserialize)]
struct Listed {
    ours: Option<Vec<RawLock>>,
    theirs: Option<Vec<RawLock>>,
}

#[derive(Deserialize)]
struct RawLock {
    id: String,
    path: String,
    owner: Option<Owner>,
    locked_at: Option<String>,
}

#[derive(Deserialize)]
struct Owner {
    name: String,
}

/// Every lock on the remote. Asks for no password: nobody may be waiting on it.
pub fn list(dir: &Path) -> Result<Vec<Lock>> {
    let args = ["lfs", "locks", "--verify", "--json"];
    let out = cli::network_unattended(dir, Access::Read, &args, &mut |_| true)?;
    parse(&out)
}

fn parse(out: &[u8]) -> Result<Vec<Lock>> {
    let listed: Listed =
        serde_json::from_slice(out).context("couldn't read the list of locked files")?;
    let lock = |raw: RawLock, ours| Lock {
        id: raw.id,
        // Elsewhere, a name can have one.
        path: if cfg!(windows) {
            raw.path.replace('\\', "/")
        } else {
            raw.path
        },
        owner: raw.owner.map(|o| o.name).filter(|n| !n.is_empty()),
        locked_at: raw.locked_at,
        ours,
    };
    let mut locks: Vec<Lock> = listed
        .ours
        .unwrap_or_default()
        .into_iter()
        .map(|raw| lock(raw, true))
        .chain(
            listed
                .theirs
                .unwrap_or_default()
                .into_iter()
                .map(|raw| lock(raw, false)),
        )
        .collect();
    locks.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(locks)
}

/// Locks `file`, so nobody else can push a change to it.
pub fn lock(dir: &Path, file: &str) -> Result<()> {
    // A name can start or end with a space, so it's taken as it is.
    if file.trim().is_empty() {
        bail!("enter the path of the file to lock");
    }
    cli::network(dir, Access::Write, &["lfs", "lock", "--", file])?;
    Ok(())
}

/// Gives back lock `id`. With `force`, someone else's too, or one on a file
/// that still has changes that aren't committed.
pub fn unlock(dir: &Path, id: &str, force: bool) -> Result<()> {
    let id = format!("--id={id}");
    let mut args = vec!["lfs", "unlock", &id];
    if force {
        args.push("--force");
    }
    cli::network(dir, Access::Write, &args)?;
    Ok(())
}

/// The files stored with LFS: the ones that may need a lock.
pub fn lockable(dir: &Path) -> Result<Vec<String>> {
    let args = [
        "--no-literal-pathspecs",
        "ls-files",
        "-z",
        "--",
        ":(attr:filter=lfs)",
    ];
    let out = cli::read(dir, &args)?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|f| !f.is_empty())
        .map(str::to_owned)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, temp_repo};

    #[test]
    fn reads_whose_locks_they_are() {
        let out = br#"{"ours":[{"id":"7","path":"b.psd","owner":{"name":"Ana"},
            "locked_at":"2026-12-16T10:00:00Z"}],
            "theirs":[{"id":"3","path":"art/a.psd","owner":{"name":"Bo"},
            "locked_at":"2026-12-15T10:00:00Z"}]}"#;
        let locks = parse(out).unwrap();
        let shown: Vec<_> = locks
            .iter()
            .map(|l| (l.path.as_str(), l.owner.as_deref(), l.ours))
            .collect();
        assert_eq!(
            shown,
            [
                ("art/a.psd", Some("Bo"), false),
                ("b.psd", Some("Ana"), true)
            ]
        );
        // Nobody holds any.
        assert_eq!(parse(br#"{"ours":null,"theirs":[]}"#).unwrap(), []);
        assert!(parse(b"not json").is_err());
    }

    #[test]
    fn lists_the_files_stored_with_lfs() {
        let dir = temp_repo("lockable");
        commit(&dir, ".gitattributes", "*.psd filter=lfs\n", "attrs", 1);
        commit(&dir, "art.psd", "x\n", "art", 2);
        commit(&dir, "notes.txt", "x\n", "notes", 3);
        assert_eq!(lockable(&dir).unwrap(), ["art.psd"]);
        assert!(lock(&dir, " ").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
