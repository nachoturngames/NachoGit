//! Git LFS: whether a repository stores large files with it, whether
//! `git-lfs` is there to handle them, and tracking new file patterns.
//! Everything that changes something goes through `git lfs`.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Serialize;

use super::cli::{self, Access};

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LfsInfo {
    /// Patterns the top-level `.gitattributes` stores with LFS (`filter=lfs`).
    pub patterns: Vec<String>,
    pub state: LfsState,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LfsState {
    /// The repository doesn't use LFS. `git-lfs` isn't looked for.
    Unused,
    /// It uses LFS, and `git-lfs` is installed and set up.
    Ready,
    /// It uses LFS, but `git-lfs` isn't installed: large files are checked
    /// out as small pointer files, and committing them stores them as is.
    NotInstalled,
    /// `git-lfs` is installed, but its filter isn't in git's config
    /// (`git lfs install` hasn't been run), so the same happens.
    NotSetUp,
}

pub const NOT_INSTALLED: &str = "Git LFS isn't installed. Install it from https://git-lfs.com, \
     then reopen the repository.";

/// How the repository at `root` uses LFS. Only runs `git lfs` when the
/// repository uses it, so opening other repositories costs nothing.
pub fn info(root: &Path) -> Result<LfsInfo> {
    let patterns = match std::fs::read_to_string(root.join(".gitattributes")) {
        Ok(text) => lfs_patterns(&text),
        Err(_) => Vec::new(),
    };
    let state = if patterns.is_empty() {
        LfsState::Unused
    } else if !installed(root) {
        LfsState::NotInstalled
    } else if !filter_configured(root)? {
        LfsState::NotSetUp
    } else {
        LfsState::Ready
    };
    Ok(LfsInfo { patterns, state })
}

/// The patterns in a `.gitattributes` file that set `filter=lfs`, directly
/// or through a macro (`[attr]lfs filter=lfs ...`, then `*.psd lfs`).
fn lfs_patterns(text: &str) -> Vec<String> {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .collect();
    // Macros that set it, including through other macros.
    let macros: Vec<(&str, Vec<&str>)> = lines
        .iter()
        .filter_map(|line| line.strip_prefix("[attr]"))
        .filter_map(|def| {
            let mut words = def.split_whitespace();
            Some((words.next()?, words.collect()))
        })
        .collect();
    let mut lfs_macros: Vec<&str> = Vec::new();
    loop {
        let before = lfs_macros.len();
        for (name, attrs) in &macros {
            if !lfs_macros.contains(name) && sets_lfs(attrs.iter().copied(), &lfs_macros) {
                lfs_macros.push(name);
            }
        }
        if lfs_macros.len() == before {
            break;
        }
    }
    lines
        .iter()
        .filter(|line| !line.starts_with("[attr]"))
        .filter_map(|line| {
            let (pattern, attrs) = split_pattern(line)?;
            sets_lfs(attrs.split_whitespace(), &lfs_macros).then_some(pattern)
        })
        .collect()
}

/// Whether `attrs` set `filter=lfs`, themselves or by naming one of `macros`.
fn sets_lfs<'a>(mut attrs: impl Iterator<Item = &'a str>, macros: &[&str]) -> bool {
    attrs.any(|a| a == "filter=lfs" || macros.contains(&a))
}

/// A `.gitattributes` line's pattern, which may be in double quotes, and
/// the rest of the line.
fn split_pattern(line: &str) -> Option<(String, &str)> {
    if let Some(rest) = line.strip_prefix('"') {
        let mut pattern = String::new();
        let mut chars = rest.char_indices();
        while let Some((i, c)) = chars.next() {
            match c {
                '"' => return Some((pattern, &rest[i + 1..])),
                '\\' => pattern.extend(chars.next().map(|(_, c)| c)),
                c => pattern.push(c),
            }
        }
        return None;
    }
    let (pattern, attrs) = line.split_once(char::is_whitespace)?;
    Some((pattern.to_owned(), attrs))
}

/// Whether `git lfs` runs.
fn installed(dir: &Path) -> bool {
    cli::read(dir, &["lfs", "version"]).is_ok()
}

/// Whether git's config hands files to LFS's filter.
fn filter_configured(dir: &Path) -> Result<bool> {
    for key in ["filter.lfs.process", "filter.lfs.smudge"] {
        // Exit code 1: not set.
        let out = cli::run(dir, Access::Read, &["config", "--get", key], None, &[1])?;
        if !String::from_utf8_lossy(&out).trim().is_empty() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Stores files matching `pattern` with LFS from their next commit, by
/// adding it to `.gitattributes`, which is left to commit. Files already
/// committed stay as they are. With `lockable`, git-lfs keeps them read-only
/// while they aren't locked, so nobody changes one without a lock.
pub fn track(root: &Path, pattern: &str, lockable: bool) -> Result<()> {
    let pattern = pattern.trim();
    if pattern.is_empty() {
        bail!("enter a pattern, such as *.psd");
    }
    if pattern.starts_with('-') {
        bail!("a pattern can't start with '-'");
    }
    if pattern.contains(['\n', '\r']) {
        bail!("a pattern must be on one line");
    }
    if !installed(root) {
        bail!(NOT_INSTALLED);
    }
    // git-lfs rewrites backslashes in a pattern (doubling them, or turning
    // them into `/` on Windows), so a file's own name, its glob characters
    // escaped, goes through `--filename`, which escapes them itself.
    let mut args = vec!["lfs", "track"];
    if lockable {
        args.push("--lockable");
    }
    let name = literal(pattern);
    match &name {
        Some(name) => args.extend(["--filename", name]),
        None => args.push(pattern),
    }
    cli::write(root, &args, None)?;
    Ok(())
}

/// The one file name `pattern` matches, with `\[`, `\]`, `\*`, `\?` and `\\`
/// unescaped; None if it has an unescaped glob character.
fn literal(pattern: &str) -> Option<String> {
    let mut name = String::new();
    let mut chars = pattern.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if matches!(chars.peek(), Some('[' | ']' | '*' | '?' | '\\')) => {
                name.extend(chars.next());
            }
            '[' | ']' | '*' | '?' => return None,
            c => name.push(c),
        }
    }
    Some(name)
}

/// Sets LFS up for the user's account (`git lfs install`, which adds its
/// filter to the global config and its hooks to this repository), then
/// downloads this repository's large files in place of their pointers.
pub fn set_up(root: &Path) -> Result<()> {
    if !installed(root) {
        bail!(NOT_INSTALLED);
    }
    cli::write(root, &["lfs", "install"], None)?;
    // Set up from here on, so the banner offering this is gone; say how to
    // try the download again.
    pull(root).context(
        "Git LFS is set up, but downloading the large files failed. \
         Try again with \"Download Git LFS files\" in the command palette",
    )
}

/// Downloads the large files of the commit checked out, in place of their
/// pointers.
pub fn pull(root: &Path) -> Result<()> {
    if !installed(root) {
        bail!(NOT_INSTALLED);
    }
    // git-lfs keeps quiet when it isn't writing to a terminal, and the idle
    // timeout would take a long, quiet download for a hung one.
    cli::network(
        root,
        Access::Write,
        &["-c", "lfs.forceprogress=true", "lfs", "pull"],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    /// Tests that need `git-lfs` skip where it isn't installed; CI has it.
    fn lfs_installed() -> bool {
        let ok = std::process::Command::new("git")
            .args(["lfs", "version"])
            .output()
            .is_ok_and(|o| o.status.success());
        if !ok {
            eprintln!("git-lfs isn't installed; skipping");
        }
        ok
    }

    #[test]
    fn reads_lfs_patterns_from_gitattributes() {
        let text = "# Large files\n\
            *.psd filter=lfs diff=lfs merge=lfs -text\n\
            *.txt text eol=lf\n\
            \"art/big file.bin\" filter=lfs diff=lfs merge=lfs -text\n\
            [attr]lfs filter=lfs diff=lfs merge=lfs -text\n\
            *.zip -filter=lfs\n\
            \"bad\n\
            \n\
            assets/** filter=lfs\n\
            *.mov lfs\n\
            [attr]huge lfs\n\
            *.iso huge\n\
            *.md other\n";
        assert_eq!(
            lfs_patterns(text),
            ["*.psd", "art/big file.bin", "assets/**", "*.mov", "*.iso"]
        );
    }

    #[test]
    fn a_repository_without_lfs_is_unused() {
        let dir = temp_repo("lfs-unused");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let info = info(&dir).unwrap();
        assert_eq!(info.state, LfsState::Unused);
        assert!(info.patterns.is_empty());
        assert_eq!(repo::load(&dir).unwrap().lfs.state, LfsState::Unused);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_repository_using_lfs_says_what_is_missing() {
        let dir = temp_repo("lfs-used");
        commit(
            &dir,
            ".gitattributes",
            "*.psd filter=lfs diff=lfs merge=lfs -text\n",
            "track psd",
            1_000,
        );
        let info = info(&dir).unwrap();
        assert_eq!(info.patterns, ["*.psd"]);
        if !lfs_installed() {
            assert_eq!(info.state, LfsState::NotInstalled);
            let err = track(&dir, "*.zip", false).unwrap_err().to_string();
            assert!(err.contains("isn't installed"), "{err}");
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        // The test's config has no filter, whatever the machine's says.
        git(&dir, &["config", "filter.lfs.process", ""]);
        git(&dir, &["config", "filter.lfs.smudge", ""]);
        assert_eq!(super::info(&dir).unwrap().state, LfsState::NotSetUp);
        git(
            &dir,
            &["config", "filter.lfs.process", "git-lfs filter-process"],
        );
        assert_eq!(super::info(&dir).unwrap().state, LfsState::Ready);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_a_literal_file_name() {
        assert_eq!(literal("bin/tool").as_deref(), Some("bin/tool"));
        assert_eq!(literal("\\[draft\\]").as_deref(), Some("[draft]"));
        assert_eq!(literal("a\\\\b").as_deref(), Some("a\\b"));
        // A backslash before anything else stays, as in a Windows path.
        assert_eq!(literal("dir\\file").as_deref(), Some("dir\\file"));
        assert_eq!(literal("*.psd"), None);
        assert_eq!(literal("[draft]"), None);
    }

    #[test]
    fn track_adds_a_pattern() {
        let dir = temp_repo("lfs-track");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let err = |p: &str| track(&dir, p, false).unwrap_err().to_string();
        assert!(err(" ").contains("enter a pattern"));
        assert!(err("-x").contains("'-'"));
        assert!(err("a\nb").contains("one line"));
        if !lfs_installed() {
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        track(&dir, "*.psd", false).unwrap();
        let attrs = fs::read_to_string(dir.join(".gitattributes")).unwrap();
        assert!(attrs.contains("*.psd filter=lfs"), "{attrs}");
        assert_eq!(super::info(&dir).unwrap().patterns, ["*.psd"]);

        // A file whose name has glob characters is tracked by that name.
        track(&dir, "\\[draft\\]", false).unwrap();
        let filter = |file: &str| git(&dir, &["check-attr", "filter", "--", file]);
        assert_eq!(filter("[draft]"), "[draft]: filter: lfs");
        assert_eq!(filter("d"), "d: filter: unspecified");
        assert_eq!(filter("a.psd"), "a.psd: filter: lfs");

        track(&dir, "*.fbx", true).unwrap();
        assert_eq!(
            git(&dir, &["check-attr", "lockable", "--", "a.fbx"]),
            "a.fbx: lockable: set"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
