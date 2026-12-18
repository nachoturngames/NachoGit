//! Sparse checkout: having only some of a repository's folders in the
//! working tree. NachoGit sets it up in git's cone mode, by folder.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli;

/// Which folders are checked out, when not all of them are.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SparseInfo {
    /// Set up by folder (git's cone mode). The files at the top are always
    /// there, and each folder listed comes with everything in it.
    pub cone: bool,
    /// In cone mode, the folders checked out; none means only the files at the top.
    pub folders: Vec<String>,
    /// Otherwise, the patterns that say what's checked out.
    pub patterns: Vec<String>,
}

/// How the working tree of `repo` is sparse, or None when every file is checked out.
pub fn info(repo: &gix::Repository) -> Option<SparseInfo> {
    let on = repo
        .config_snapshot()
        .boolean("core.sparseCheckout")
        .unwrap_or(false);
    if !on {
        return None;
    }
    let text =
        std::fs::read_to_string(repo.git_dir().join("info/sparse-checkout")).unwrap_or_default();
    Some(parse(&text))
}

fn parse(text: &str) -> SparseInfo {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim_end)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    // Cone mode writes "/*" and "!/*/" first, then each folder and its parents.
    let cone = lines.len() >= 2
        && lines[0] == "/*"
        && lines[1] == "!/*/"
        && lines[2..].iter().all(|l| {
            let dir = l.strip_prefix('!').unwrap_or(l);
            dir.starts_with('/') && dir.ends_with('/')
        });
    if !cone {
        return SparseInfo {
            cone: false,
            folders: Vec::new(),
            patterns: lines.iter().map(|l| (*l).to_owned()).collect(),
        };
    }
    // A folder whose subfolders are left out is only a parent of one that's
    // in; the rest are in with everything below them.
    let folders = lines[2..]
        .iter()
        .filter(|l| !l.starts_with('!'))
        .filter(|l| !lines.contains(&format!("!{l}*/").as_str()))
        .map(|l| unescape(l.trim_matches('/')))
        .collect();
    SparseInfo {
        cone: true,
        folders,
        patterns: Vec::new(),
    }
}

/// Cone mode puts a backslash before characters patterns treat specially.
fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            out.extend(chars.next());
        } else {
            out.push(c);
        }
    }
    out
}

/// Checks out only `folders`, with everything in them, and the files at the
/// top of the repository. No folders leaves only those files.
pub fn set(dir: &Path, folders: &[String]) -> Result<()> {
    let mut args = vec!["sparse-checkout", "set", "--cone"];
    let folders: Vec<&str> = folders.iter().map(|f| f.trim_matches('/')).collect();
    for folder in &folders {
        if folder.is_empty() || folder.starts_with('-') || folder.split('/').any(|p| p == "..") {
            bail!("{folder} isn't a folder of the repository");
        }
    }
    args.push("--");
    args.extend(folders);
    cli::write(dir, &args, None)?;
    Ok(())
}

/// Checks every file out again.
pub fn disable(dir: &Path) -> Result<()> {
    cli::write(dir, &["sparse-checkout", "disable"], None)?;
    Ok(())
}

/// The folders right inside `parent` ("" for the top) in the commit checked
/// out, whether they're checked out or not.
pub fn folders(dir: &Path, parent: &str) -> Result<Vec<String>> {
    let parent = parent.trim_matches('/');
    if parent.starts_with('-') {
        bail!("{parent} isn't a folder of the repository");
    }
    // Nothing is checked out before the first commit.
    if cli::read(dir, &["rev-parse", "--verify", "-q", "HEAD"]).is_err() {
        return Ok(Vec::new());
    }
    let spec = format!("{parent}/");
    let mut args = vec!["ls-tree", "-d", "-z", "--name-only", "--full-tree", "HEAD"];
    if !parent.is_empty() {
        args.extend(["--", spec.as_str()]);
    }
    let out = cli::read(dir, &args)?;
    Ok(out
        .split(|b| *b == 0)
        .filter(|name| !name.is_empty())
        .map(|name| String::from_utf8_lossy(name).into_owned())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    fn repo_with_folders(name: &str) -> std::path::PathBuf {
        let dir = temp_repo(name);
        for path in ["src/app", "src/lib", "docs", "art/big"] {
            fs::create_dir_all(dir.join(path)).unwrap();
            fs::write(dir.join(path).join("f.txt"), path).unwrap();
        }
        commit(&dir, "README", "hi\n", "First", 1);
        dir
    }

    fn sparse(dir: &Path) -> Option<SparseInfo> {
        info(&gix::open(dir).unwrap())
    }

    #[test]
    fn checks_out_only_the_folders_picked_and_back() {
        let dir = repo_with_folders("sparse-set");
        assert_eq!(sparse(&dir), None);

        set(&dir, &["src/app".to_owned(), "docs".to_owned()]).unwrap();
        let info = sparse(&dir).unwrap();
        assert!(info.cone);
        let mut folders = info.folders.clone();
        folders.sort();
        assert_eq!(folders, ["docs", "src/app"]);
        assert!(dir.join("README").exists());
        assert!(dir.join("src/app/f.txt").exists());
        assert!(!dir.join("src/lib/f.txt").exists());
        assert!(!dir.join("art/big/f.txt").exists());

        disable(&dir).unwrap();
        assert_eq!(sparse(&dir), None);
        assert!(dir.join("art/big/f.txt").exists());
    }

    #[test]
    fn no_folders_leaves_the_top_files() {
        let dir = repo_with_folders("sparse-top");
        set(&dir, &[]).unwrap();
        assert_eq!(sparse(&dir).unwrap().folders, Vec::<String>::new());
        assert!(dir.join("README").exists());
        assert!(!dir.join("docs/f.txt").exists());
    }

    #[test]
    fn lists_folders_whether_checked_out_or_not() {
        let dir = repo_with_folders("sparse-list");
        set(&dir, &["docs".to_owned()]).unwrap();
        assert_eq!(folders(&dir, "").unwrap(), ["art", "docs", "src"]);
        assert_eq!(folders(&dir, "src").unwrap(), ["src/app", "src/lib"]);
        assert_eq!(
            folders(&dir.join("docs"), "src/").unwrap(),
            ["src/app", "src/lib"]
        );
    }

    #[test]
    fn reads_patterns_that_arent_by_folder() {
        let dir = repo_with_folders("sparse-patterns");
        git(
            &dir,
            &["sparse-checkout", "set", "--no-cone", "*.txt", "!art/"],
        );
        let info = sparse(&dir).unwrap();
        assert!(!info.cone);
        assert_eq!(info.patterns, ["*.txt", "!art/"]);
    }

    #[test]
    fn refuses_paths_outside_the_repository() {
        let dir = repo_with_folders("sparse-refuse");
        assert!(set(&dir, &["../x".to_owned()]).is_err());
        assert!(set(&dir, &["--no-cone".to_owned()]).is_err());
    }

    #[test]
    fn parses_cone_patterns() {
        let text = "/*\n!/*/\n/src/\n!/src/*/\n/src/app/\n/my\\*dir/\n";
        let info = parse(text);
        assert!(info.cone);
        assert_eq!(info.folders, ["src/app", "my*dir"]);
    }
}
