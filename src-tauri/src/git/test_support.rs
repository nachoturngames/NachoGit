//! Helpers for tests that need real repositories.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Runs git in `dir` with a fixed identity, ignoring the user's config so
/// tests are repeatable. `when` pins author and committer dates.
pub fn git_at(dir: &Path, args: &[&str], when: Option<u32>) -> String {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args([
            "-c",
            "init.defaultBranch=main",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .env("GIT_AUTHOR_NAME", "Ana")
        .env("GIT_AUTHOR_EMAIL", "ana@example.com")
        .env("GIT_COMMITTER_NAME", "Ana")
        .env("GIT_COMMITTER_EMAIL", "ana@example.com")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1");
    if let Some(when) = when {
        let date = format!("@{when} +0000");
        cmd.env("GIT_AUTHOR_DATE", &date)
            .env("GIT_COMMITTER_DATE", &date);
    }
    let out = cmd.output().expect("git runs");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

pub fn git(dir: &Path, args: &[&str]) -> String {
    git_at(dir, args, None)
}

pub fn commit(dir: &Path, file: &str, contents: &str, msg: &str, when: u32) {
    fs::write(dir.join(file), contents).unwrap();
    git(dir, &["add", "-A"]);
    git_at(dir, &["commit", "-q", "-m", msg], Some(when));
}

fn fresh_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("nachogit-test-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    dir
}

/// Code under test runs plain `git` with the user's own config, so pin what
/// matters per repository: an identity (CI has none), no signing, hooks in
/// the usual place even if a global core.hooksPath is set, pulls that merge
/// rather than following a global pull.rebase, and files checked out as
/// committed even where the system config sets core.autocrlf (as Windows
/// runners do).
fn pin_config(dir: &Path) {
    for (key, value) in [
        ("user.name", "Ana"),
        ("user.email", "ana@example.com"),
        ("commit.gpgsign", "false"),
        ("core.hooksPath", ".git/hooks"),
        ("pull.rebase", "false"),
        ("push.default", "simple"),
        ("core.autocrlf", "false"),
    ] {
        git(dir, &["config", key, value]);
    }
}

pub fn temp_repo(name: &str) -> PathBuf {
    let dir = fresh_dir(name);
    fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q"]);
    pin_config(&dir);
    dir
}

/// An empty bare repository standing in for a server.
pub fn bare_remote(name: &str) -> PathBuf {
    let dir = fresh_dir(name);
    fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q", "--bare"]);
    dir
}

/// A clone of `remote`, set up like [`temp_repo`].
pub fn clone_of(remote: &Path, name: &str) -> PathBuf {
    let dir = fresh_dir(name);
    let parent = dir.parent().unwrap().to_owned();
    git(
        &parent,
        &[
            "clone",
            "-q",
            remote.to_str().unwrap(),
            dir.to_str().unwrap(),
        ],
    );
    pin_config(&dir);
    dir
}
