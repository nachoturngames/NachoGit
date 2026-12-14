//! Submodules: other repositories checked out inside this one at a commit it
//! records. Listing reads the index, `.gitmodules` and each submodule's
//! HEAD; setting up, updating, syncing and adding go through the `git` CLI.

use std::collections::HashMap;
use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::cli::{self, Access};

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleInfo {
    /// Path inside the repository, with `/` separators.
    pub path: String,
    /// Its name in `.gitmodules`; None when `.gitmodules` doesn't list it.
    pub name: Option<String>,
    /// The URL `.gitmodules` gives it.
    pub url: Option<String>,
    /// The commit this repository records for it (in the index); None when
    /// it's only in `.gitmodules`.
    pub recorded: Option<String>,
    /// The commit checked out inside it; None when it isn't set up.
    pub checked_out: Option<String>,
    pub state: SubmoduleState,
    /// Whether files inside it are changed or untracked.
    pub changes: bool,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SubmoduleState {
    /// Not cloned or checked out here yet.
    NotSetUp,
    /// The recorded commit is checked out.
    InStep,
    /// Another commit than the recorded one is checked out.
    Moved,
    /// A merge or rebase stopped with two commits recorded for it.
    Conflicted,
}

/// Every submodule of the repository at `root`, sorted by path. Nested
/// submodules aren't listed; open a submodule to see its own.
///
/// Without a `.gitmodules` file this lists nothing, so opening a repository
/// that has no submodules doesn't read its whole index. A repository nested
/// without `git submodule add` still shows as a change in status.
pub fn list(root: &Path) -> Result<Vec<SubmoduleInfo>> {
    if !root.join(".gitmodules").is_file() {
        return Ok(Vec::new());
    }
    let gitlinks = recorded(root)?;
    let config = gitmodules(root)?;
    if gitlinks.is_empty() && config.is_empty() {
        return Ok(Vec::new());
    }

    let mut paths: Vec<String> = gitlinks.keys().cloned().collect();
    paths.extend(
        config
            .values()
            .filter_map(|c| c.path.clone())
            .filter(|p| !gitlinks.contains_key(p)),
    );
    paths.sort();

    let mut list: Vec<SubmoduleInfo> = paths
        .into_iter()
        .map(|path| {
            let entry = config
                .iter()
                .find(|(_, c)| c.path.as_deref() == Some(path.as_str()));
            let link = gitlinks.get(&path);
            let checked_out = head_of(&root.join(&path));
            let recorded = link.and_then(|l| l.commit.clone());
            let state = if link.is_some_and(|l| l.conflicted) {
                SubmoduleState::Conflicted
            } else if checked_out.is_none() {
                SubmoduleState::NotSetUp
            } else if checked_out != recorded {
                SubmoduleState::Moved
            } else {
                SubmoduleState::InStep
            };
            SubmoduleInfo {
                name: entry.map(|(name, _)| name.clone()),
                url: entry.and_then(|(_, c)| c.url.clone()),
                path,
                recorded,
                checked_out,
                state,
                changes: false,
            }
        })
        .collect();

    // Changes inside the ones that are set up, in one status call.
    let set_up: Vec<&str> = list
        .iter()
        .filter(|s| s.checked_out.is_some())
        .map(|s| s.path.as_str())
        .collect();
    if !set_up.is_empty() {
        let changed = changed_inside(root, &set_up)?;
        for s in &mut list {
            s.changes = changed.contains(&s.path);
        }
    }
    Ok(list)
}

struct Gitlink {
    /// None when only conflict stages are recorded.
    commit: Option<String>,
    conflicted: bool,
}

/// The gitlinks in the index, by path.
fn recorded(root: &Path) -> Result<HashMap<String, Gitlink>> {
    let out = cli::read(root, &["ls-files", "-s", "-z"])?;
    let mut links: HashMap<String, Gitlink> = HashMap::new();
    for entry in String::from_utf8_lossy(&out).split('\0') {
        // `<mode> <id> <stage>\t<path>`
        let Some(rest) = entry.strip_prefix("160000 ") else {
            continue;
        };
        let Some((meta, path)) = rest.split_once('\t') else {
            continue;
        };
        let mut meta = meta.split(' ');
        let (Some(id), Some(stage)) = (meta.next(), meta.next()) else {
            continue;
        };
        let link = links.entry(path.to_owned()).or_insert(Gitlink {
            commit: None,
            conflicted: false,
        });
        if stage == "0" {
            link.commit = Some(id.to_owned());
        } else {
            link.conflicted = true;
        }
    }
    Ok(links)
}

#[derive(Default)]
struct ModuleConfig {
    path: Option<String>,
    url: Option<String>,
}

/// `.gitmodules` as it is in the working folder, by submodule name.
fn gitmodules(root: &Path) -> Result<HashMap<String, ModuleConfig>> {
    let mut modules: HashMap<String, ModuleConfig> = HashMap::new();
    if !root.join(".gitmodules").is_file() {
        return Ok(modules);
    }
    // Exit code 1: nothing matched.
    let out = cli::run(
        root,
        Access::Read,
        &[
            "config",
            "-f",
            ".gitmodules",
            "-z",
            "--get-regexp",
            r"^submodule\..*\.(path|url)$",
        ],
        None,
        &[1],
    )?;
    // `submodule.<name>.<key>\n<value>\0`; names may hold dots.
    for entry in String::from_utf8_lossy(&out).split('\0') {
        let Some((key, value)) = entry.split_once('\n') else {
            continue;
        };
        let Some(rest) = key.strip_prefix("submodule.") else {
            continue;
        };
        let Some((name, field)) = rest.rsplit_once('.') else {
            continue;
        };
        let module = modules.entry(name.to_owned()).or_default();
        match field {
            "path" => module.path = Some(value.trim_end_matches('/').to_owned()),
            "url" => module.url = Some(value.to_owned()),
            _ => {}
        }
    }
    Ok(modules)
}

/// The commit checked out in the submodule at `dir`, or None if it isn't a
/// repository of its own (not set up: an empty folder, or none).
fn head_of(dir: &Path) -> Option<String> {
    // Only a submodule's own `.git`, so an empty folder doesn't find the
    // repository around it.
    if !dir.join(".git").exists() {
        return None;
    }
    let repo = gix::open(dir).ok()?;
    repo.head_id().ok().map(|id| id.to_string())
}

/// Which of `paths` have changed or untracked files inside, from
/// `git status`'s submodule flags (`S<commit><modified><untracked>`).
fn changed_inside(root: &Path, paths: &[&str]) -> Result<std::collections::HashSet<String>> {
    let mut changed = std::collections::HashSet::new();
    for batch in cli::path_batches(paths) {
        let mut args = vec![
            "status",
            "--porcelain=v2",
            "-z",
            "--ignore-submodules=none",
            "--",
        ];
        args.extend(batch.iter().copied());
        let out = cli::read(root, &args)?;
        for entry in String::from_utf8_lossy(&out).split('\0') {
            // `1 XY S<c><m><u> <mH> <mI> <mW> <hH> <hI> <path>`, or for a
            // conflicted one `u XY S<c><m><u> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`.
            let n = match entry.split(' ').next() {
                Some("1") => 9,
                Some("u") => 11,
                _ => continue,
            };
            let fields: Vec<&str> = entry.splitn(n, ' ').collect();
            if fields.len() == n {
                let sub = fields[2].as_bytes();
                if sub.len() == 4 && sub[0] == b'S' && (sub[2] == b'M' || sub[3] == b'U') {
                    changed.insert(fields[n - 1].to_owned());
                }
            }
        }
    }
    Ok(changed)
}

/// Checks that each path is a submodule of this repository, so nothing else
/// is ever handed to `git submodule`.
fn check_paths(root: &Path, paths: &[String]) -> Result<()> {
    if paths.is_empty() {
        bail!("no submodules were picked");
    }
    let known = list(root)?;
    for path in paths {
        if !known.iter().any(|s| &s.path == path) {
            bail!("{path} isn't one of this repository's submodules");
        }
    }
    Ok(())
}

/// Sets up the submodules at `paths` if they aren't yet, cloning them as
/// needed, and checks out the commit this repository records in each,
/// along with their own submodules. Git refuses when that would overwrite
/// changes inside one.
pub fn update(root: &Path, paths: &[String]) -> Result<()> {
    check_paths(root, paths)?;
    let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
    for batch in cli::path_batches(&paths) {
        // `--checkout` overrides a configured merge or rebase, which would
        // move the submodule's branch instead of checking out the commit.
        let mut args = vec![
            "submodule",
            "update",
            "--init",
            "--checkout",
            "--recursive",
            "--progress",
            "--",
        ];
        args.extend(batch.iter().copied());
        cli::network(root, Access::Write, &args)?;
    }
    Ok(())
}

/// Copies each submodule's URL from `.gitmodules` into the repository's
/// config and the submodule's `origin`, after `.gitmodules` changed it.
pub fn sync(root: &Path) -> Result<()> {
    cli::write(root, &["submodule", "sync", "--recursive", "--quiet"], None)?;
    Ok(())
}

/// Clones `url` into `path` inside the repository and stages it as a
/// submodule, along with `.gitmodules`, ready to commit.
pub fn add(root: &Path, url: &str, path: &str) -> Result<()> {
    let url = url.trim();
    let path = path.trim().trim_end_matches(['/', '\\']);
    if url.is_empty() {
        bail!("enter the URL of the repository to add");
    }
    if url.starts_with('-') {
        bail!("'{url}' isn't a repository URL");
    }
    if path.is_empty() {
        bail!("enter the folder to put the submodule in");
    }
    // Checked by hand as well, since `/abs` isn't absolute to Windows (it
    // lacks a drive) and `C:abs` isn't to anything else.
    if Path::new(path).is_absolute()
        || path.starts_with(['/', '\\'])
        || path.as_bytes().get(1) == Some(&b':')
        || path
            .split(['/', '\\'])
            .any(|part| part == ".." || part == ".git")
    {
        bail!("the folder must be inside this repository");
    }
    let full = root.join(path);
    if std::fs::symlink_metadata(&full).is_ok()
        && !std::fs::read_dir(&full).is_ok_and(|mut d| d.next().is_none())
    {
        bail!("{path} already exists; choose another folder");
    }
    cli::network(
        root,
        Access::Write,
        &["submodule", "add", "--progress", "--", url, path],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::repo;
    use crate::git::test_support::{commit, git, git_at, temp_repo};
    use std::fs;

    /// A repository with `lib` as a submodule, both committed. Local paths
    /// as submodule URLs need the file protocol allowed, which only the
    /// test's own git gets.
    fn with_submodule(name: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let lib = temp_repo(&format!("{name}-lib"));
        commit(&lib, "lib.txt", "v1\n", "lib v1", 1_000);
        let dir = temp_repo(name);
        commit(&dir, "app.txt", "app\n", "app", 1_000);
        git(
            &dir,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                "-q",
                lib.to_str().unwrap(),
                "lib",
            ],
        );
        git_at(&dir, &["commit", "-q", "-m", "add lib"], Some(2_000));
        let inner = dir.join("lib");
        for (key, value) in [("user.name", "Ana"), ("user.email", "ana@example.com")] {
            git(&inner, &["config", key, value]);
        }
        (dir, lib)
    }

    fn cleanup(dirs: &[&Path]) {
        for d in dirs {
            let _ = fs::remove_dir_all(d);
        }
    }

    #[test]
    fn lists_a_submodule_in_step_then_moved_then_changed() {
        let (dir, lib) = with_submodule("submodule-list");
        let first = git(&dir.join("lib"), &["rev-parse", "HEAD"]);

        let list = list(&dir).unwrap();
        assert_eq!(list.len(), 1);
        let s = &list[0];
        assert_eq!(s.path, "lib");
        assert_eq!(s.name.as_deref(), Some("lib"));
        assert_eq!(s.url.as_deref(), Some(lib.to_str().unwrap()));
        assert_eq!(s.recorded.as_deref(), Some(first.as_str()));
        assert_eq!(s.checked_out.as_deref(), Some(first.as_str()));
        assert_eq!(s.state, SubmoduleState::InStep);
        assert!(!s.changes);

        // A new commit inside it.
        commit(&dir.join("lib"), "lib.txt", "v2\n", "lib v2", 3_000);
        let s = &super::list(&dir).unwrap()[0];
        assert_eq!(s.state, SubmoduleState::Moved);
        assert_eq!(s.recorded.as_deref(), Some(first.as_str()));
        assert_ne!(s.checked_out.as_deref(), Some(first.as_str()));
        assert!(!s.changes);

        // An untracked file inside it.
        fs::write(dir.join("lib").join("new.txt"), "n\n").unwrap();
        assert!(super::list(&dir).unwrap()[0].changes);

        // The snapshot carries the list.
        assert_eq!(repo::load(&dir).unwrap().submodules.len(), 1);
        cleanup(&[&dir, &lib]);
    }

    #[test]
    fn a_repository_without_submodules_lists_none() {
        let dir = temp_repo("submodule-none");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        assert!(list(&dir).unwrap().is_empty());
        cleanup(&[&dir]);
    }

    #[test]
    fn sets_up_and_updates_a_submodule() {
        let (dir, lib) = with_submodule("submodule-update");
        let recorded = git(&dir.join("lib"), &["rev-parse", "HEAD"]);
        // Taken back out, as in a fresh clone; git keeps its repository, so
        // setting it up again doesn't need to clone over the file protocol.
        git(&dir, &["submodule", "deinit", "-q", "-f", "lib"]);
        let s = &list(&dir).unwrap()[0];
        assert_eq!(s.state, SubmoduleState::NotSetUp);
        assert_eq!(s.checked_out, None);

        update(&dir, &["lib".into()]).unwrap();
        let s = &list(&dir).unwrap()[0];
        assert_eq!(s.state, SubmoduleState::InStep);
        assert!(dir.join("lib").join("lib.txt").is_file());

        // A moved submodule goes back to the recorded commit, even when it's
        // set to update by merging, which would leave it where it is.
        git(&dir, &["config", "submodule.lib.update", "merge"]);
        commit(&dir.join("lib"), "lib.txt", "v2\n", "lib v2", 3_000);
        assert_eq!(list(&dir).unwrap()[0].state, SubmoduleState::Moved);
        update(&dir, &["lib".into()]).unwrap();
        let s = &list(&dir).unwrap()[0];
        assert_eq!(s.state, SubmoduleState::InStep);
        assert_eq!(s.checked_out.as_deref(), Some(recorded.as_str()));

        // Only submodules are handed to git.
        let err = update(&dir, &["app.txt".into()]).unwrap_err().to_string();
        assert!(err.contains("isn't one of"), "{err}");
        cleanup(&[&dir, &lib]);
    }

    #[test]
    fn sync_copies_a_changed_url() {
        let (dir, lib) = with_submodule("submodule-sync");
        git(
            &dir,
            &[
                "config",
                "-f",
                ".gitmodules",
                "submodule.lib.url",
                "https://example.com/lib.git",
            ],
        );
        assert_eq!(
            list(&dir).unwrap()[0].url.as_deref(),
            Some("https://example.com/lib.git")
        );
        sync(&dir).unwrap();
        assert_eq!(
            git(&dir, &["config", "submodule.lib.url"]),
            "https://example.com/lib.git"
        );
        assert_eq!(
            git(&dir.join("lib"), &["remote", "get-url", "origin"]),
            "https://example.com/lib.git"
        );
        cleanup(&[&dir, &lib]);
    }

    #[test]
    fn add_refuses_bad_input() {
        let dir = temp_repo("submodule-add");
        commit(&dir, "a.txt", "1\n", "first", 1_000);
        let err = |url: &str, path: &str| add(&dir, url, path).unwrap_err().to_string();
        assert!(err("", "lib").contains("URL"));
        assert!(err("-x", "lib").contains("isn't a repository URL"));
        assert!(err("https://example.com/r.git", " ").contains("folder"));
        assert!(err("https://example.com/r.git", "../out").contains("inside"));
        assert!(err("https://example.com/r.git", "/abs").contains("inside"));
        assert!(err("https://example.com/r.git", "\\abs").contains("inside"));
        assert!(err("https://example.com/r.git", "C:abs").contains("inside"));
        assert!(err("https://example.com/r.git", "a.txt").contains("already exists"));
        cleanup(&[&dir]);
    }

    #[test]
    fn lists_a_conflicted_submodule() {
        let (dir, lib) = with_submodule("submodule-conflict");
        let inner = dir.join("lib");
        let base = git(&inner, &["rev-parse", "HEAD"]);
        git(&dir, &["checkout", "-q", "-b", "other"]);
        commit(&inner, "lib.txt", "theirs\n", "theirs", 3_000);
        git(&dir, &["add", "lib"]);
        git_at(&dir, &["commit", "-q", "-m", "other lib"], Some(3_000));
        git(&dir, &["checkout", "-q", "main"]);
        git(&inner, &["checkout", "-q", &base]);
        commit(&inner, "lib.txt", "ours\n", "ours", 4_000);
        git(&dir, &["add", "lib"]);
        git_at(&dir, &["commit", "-q", "-m", "our lib"], Some(4_000));
        // Exits 1 with the conflict.
        let _ = std::process::Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(["merge", "-q", "other"])
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output();
        let s = &list(&dir).unwrap()[0];
        assert_eq!(s.state, SubmoduleState::Conflicted);
        assert_eq!(s.recorded, None);
        assert!(!s.changes);

        // Changes inside a conflicted one still show.
        fs::write(inner.join("new.txt"), "n\n").unwrap();
        assert!(list(&dir).unwrap()[0].changes);
        cleanup(&[&dir, &lib]);
    }
}
