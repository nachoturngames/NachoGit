//! Starting a new repository in a folder.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Serialize;

use super::cli::{self, Access};
use super::repo;

/// What making a folder a repository would come to, to say before doing it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NewRepo {
    /// The branch it starts on.
    pub branch: String,
    /// Whether the folder has anything in it already.
    pub has_files: bool,
    /// The repository the folder is inside, if it is.
    pub inside: Option<String>,
}

/// Checks that `dir` can become a repository. Fails if it's one already, with
/// a message holding "is already a repository", which src/api.ts looks for.
pub fn check(dir: &Path) -> Result<NewRepo> {
    if !dir.is_dir() {
        bail!("{} isn't a folder", dir.display());
    }
    // `git init` would quietly run again on a repository, or on what's left
    // of a broken one.
    if gix::open(dir).is_ok() || dir.join(".git").symlink_metadata().is_ok() {
        bail!("{} is already a repository", dir.display());
    }
    let mut entries =
        std::fs::read_dir(dir).with_context(|| format!("couldn't read {}", dir.display()))?;
    Ok(NewRepo {
        branch: default_branch(dir)?,
        has_files: entries.next().is_some(),
        inside: repo::root(dir).ok().map(|root| root.display().to_string()),
    })
}

/// The branch `git init` starts on.
fn default_branch(dir: &Path) -> Result<String> {
    // Settings of a repository around the folder don't reach a new one, so
    // git is given a repository that isn't there instead of finding that one.
    let none = format!("--git-dir={}", dir.join(".git").display());
    // Git 2.35 and newer can say. It exits with 1 when nothing names one.
    let args = [&none, "var", "GIT_DEFAULT_BRANCH"];
    if let Ok(out) = cli::run(dir, Access::Read, &args, None, &[]) {
        let name = String::from_utf8_lossy(&out).trim().to_owned();
        if !name.is_empty() {
            return Ok(name);
        }
    }
    let args = [&none, "config", "--get", "init.defaultBranch"];
    let out = cli::run(dir, Access::Read, &args, None, &[1])?;
    let name = String::from_utf8_lossy(&out).trim().to_owned();
    Ok(if name.is_empty() {
        "master".to_owned()
    } else {
        name
    })
}

/// Makes `dir` a repository with no commits, on git's configured default
/// branch. Files already in it are left as they are.
pub fn create(dir: &Path) -> Result<()> {
    check(dir)?;
    cli::write(dir, &["init", "-q"], None)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;

    use super::*;
    use crate::git::test_support::{bare_remote, git, temp_repo};

    /// An empty folder that isn't in a repository.
    fn folder(name: &str) -> PathBuf {
        let dir = temp_repo(name);
        fs::remove_dir_all(dir.join(".git")).unwrap();
        dir
    }

    #[test]
    fn starts_a_repository_on_the_default_branch() {
        let dir = folder("create-new");
        assert!(!check(&dir).unwrap().has_files);
        fs::write(dir.join("notes.txt"), "mine\n").unwrap();
        let plan = check(&dir).unwrap();
        assert_eq!((plan.has_files, plan.inside), (true, None));
        create(&dir).unwrap();
        // Whatever the user's config names, the same as was said.
        assert_eq!(git(&dir, &["branch", "--show-current"]), plan.branch);
        assert_eq!(git(&dir, &["status", "--porcelain"]), "?? notes.txt");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_repository_around_it_doesnt_name_the_branch() {
        let outer = temp_repo("create-outer-branch");
        git(&outer, &["config", "init.defaultBranch", "special"]);
        let dir = outer.join("sub");
        fs::create_dir(&dir).unwrap();
        let plan = check(&dir).unwrap();
        assert!(plan.inside.is_some());
        assert_ne!(plan.branch, "special");
        create(&dir).unwrap();
        assert_eq!(git(&dir, &["branch", "--show-current"]), plan.branch);
        let _ = fs::remove_dir_all(&outer);
    }

    #[test]
    fn refuses_a_folder_that_is_a_repository() {
        let normal = temp_repo("create-existing");
        let bare = bare_remote("create-bare");
        let broken = folder("create-broken");
        fs::create_dir(broken.join(".git")).unwrap();
        for dir in [&normal, &normal.join(".git"), &bare, &broken] {
            for err in [check(dir).unwrap_err(), create(dir).unwrap_err()] {
                let err = err.to_string();
                assert!(err.contains("is already a repository"), "{err}");
            }
        }
        assert!(check(&normal.join("missing")).is_err());
        for dir in [normal, bare, broken] {
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn says_when_the_folder_is_inside_another_repository() {
        let outer = temp_repo("create-outer");
        let dir = outer.join("sub");
        fs::create_dir(&dir).unwrap();
        let root = repo::root(&outer).unwrap().display().to_string();
        assert_eq!(check(&dir).unwrap().inside, Some(root));
        create(&dir).unwrap();
        assert!(dir.join(".git").is_dir());
        let _ = fs::remove_dir_all(&outer);
    }
}
