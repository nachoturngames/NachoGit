//! Help for Godot and Unreal projects: ignoring what their editors make,
//! storing Unreal's binary assets with Git LFS so they can be locked, and
//! noticing Godot files about to be committed without the `.uid` or
//! `.import` file the editor keeps beside them.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::cli;
use super::lfs;
use super::repo;
use super::unity::{MetaProblem, MissingMeta};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum Engine {
    Godot,
    Unreal,
}

impl Engine {
    /// The file at the top of a project.
    fn marks(self, file: &str) -> bool {
        match self {
            Engine::Godot => file == "project.godot",
            Engine::Unreal => file.ends_with(".uproject"),
        }
    }

    /// Folders the editor fills, which don't belong in the repository.
    fn ignored(self, project: &Path) -> Vec<&'static str> {
        match self {
            // Godot 3 kept its cache in .import instead.
            Engine::Godot if project.join(".import").is_dir() => vec![".godot/", ".import/"],
            Engine::Godot => vec![".godot/"],
            Engine::Unreal => vec![
                "Binaries/",
                "DerivedDataCache/",
                "Intermediate/",
                "Saved/",
                ".vs/",
            ],
        }
    }

    /// Kinds of file to store with LFS, lockable: binary, so they can't be merged.
    fn lfs(self) -> &'static [&'static str] {
        match self {
            Engine::Godot => &[],
            Engine::Unreal => &["*.uasset", "*.umap"],
        }
    }

    fn name(self) -> &'static str {
        match self {
            Engine::Godot => "Godot",
            Engine::Unreal => "Unreal",
        }
    }
}

/// A Godot or Unreal project in the repository, and what of setting it up is left.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EngineProject {
    pub engine: Engine,
    /// Where it is, from the top of the repository; empty for the top itself.
    pub path: String,
    /// Folders the editor makes that git doesn't ignore yet.
    pub unignored: Vec<String>,
    /// Kinds of file that should be stored with Git LFS, lockable, and aren't.
    pub not_in_lfs: Vec<String>,
}

/// The Godot and Unreal projects in the repository at `dir`: those git has,
/// and those at the top that it doesn't have yet.
pub fn projects(dir: &Path) -> Result<Vec<EngineProject>> {
    let args = [
        "--no-literal-pathspecs",
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        // Untracked folders aren't searched, which may be huge (Unreal's Intermediate).
        "--directory",
        "--",
        ":(glob)**/project.godot",
        ":(glob)**/*.uproject",
    ];
    let out = cli::read(dir, &args)?;
    let root = repo::root(dir)?;
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    for file in String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|f| !f.is_empty())
    {
        let (folder, name) = file.rsplit_once('/').unwrap_or(("", file));
        let Some(engine) = [Engine::Godot, Engine::Unreal]
            .into_iter()
            .find(|e| e.marks(name))
        else {
            continue;
        };
        if !seen.insert((engine, folder.to_owned())) {
            continue;
        }
        found.push(project(&root, engine, folder)?);
    }
    found.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(found)
}

fn project(root: &Path, engine: Engine, folder: &str) -> Result<EngineProject> {
    let at = |name: &str| {
        if folder.is_empty() {
            name.to_owned()
        } else {
            format!("{folder}/{name}")
        }
    };
    let ignored = engine.ignored(&root.join(folder));
    let unignored = ignored
        .into_iter()
        .filter(|dir| !is_ignored(root, &at(dir)))
        .map(str::to_owned)
        .collect();
    let mut not_in_lfs = Vec::new();
    for pattern in engine.lfs() {
        let sample = at(&pattern.replace('*', "sample"));
        if !stored_lockable(root, &sample)? {
            not_in_lfs.push((*pattern).to_owned());
        }
    }
    Ok(EngineProject {
        engine,
        path: folder.to_owned(),
        unignored,
        not_in_lfs,
    })
}

/// Whether git ignores the folder `dir` (ending in `/`), tracked files or not.
fn is_ignored(root: &Path, dir: &str) -> bool {
    // Exit code 0: ignored; 1: not.
    cli::read(root, &["check-ignore", "-q", "--no-index", dir]).is_ok()
}

/// Whether a file at `path` would be stored with LFS and be lockable.
fn stored_lockable(root: &Path, path: &str) -> Result<bool> {
    let out = cli::read(
        root,
        &["check-attr", "-z", "filter", "lockable", "--", path],
    )?;
    let out = String::from_utf8_lossy(&out);
    // path NUL attribute NUL value NUL, for each attribute.
    let fields: Vec<&str> = out.split('\0').collect();
    let value = |attr: &str| {
        fields
            .chunks(3)
            .find(|c| c.len() == 3 && c[1] == attr)
            .map(|c| c[2])
    };
    Ok(value("filter") == Some("lfs") && value("lockable") == Some("set"))
}

/// Ignores the folders the editor makes, in the project's own `.gitignore`,
/// and stores its binary assets with LFS, lockable. The changed files are
/// left to commit.
pub fn set_up(dir: &Path, engine: Engine, path: &str) -> Result<()> {
    let root = repo::root(dir)?;
    if path.split('/').any(|p| p == ".." || p.starts_with('-')) {
        bail!("{path} isn't a folder of the repository");
    }
    let found = projects(dir)?;
    let Some(project) = found.iter().find(|p| p.engine == engine && p.path == path) else {
        bail!("there's no {} project in {path}", engine.name());
    };
    if !project.unignored.is_empty() {
        let file = root.join(path).join(".gitignore");
        // Git itself doesn't follow a `.gitignore` that's a link.
        if fs::symlink_metadata(&file).is_ok_and(|meta| !meta.is_file()) {
            bail!(
                "{} isn't a regular file, so NachoGit won't change it",
                file.display()
            );
        }
        // As bytes: rules in another encoding are kept as they are.
        let mut text = match fs::read(&file) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e).with_context(|| format!("can't read {}", file.display())),
        };
        if !text.is_empty() && !text.ends_with(b"\n") {
            text.push(b'\n');
        }
        if !text.is_empty() {
            text.push(b'\n');
        }
        text.extend(format!("# NachoGit: what the {} editor makes\n", engine.name()).bytes());
        for dir in &project.unignored {
            text.extend(format!("/{dir}\n").bytes());
        }
        fs::write(&file, text).with_context(|| format!("can't write {}", file.display()))?;
    }
    for pattern in &project.not_in_lfs {
        lfs::track(&root, pattern, true)?;
    }
    Ok(())
}

/// The files the Godot editor keeps beside another, which must go with it.
const COMPANIONS: [&str; 2] = [".uid", ".import"];

/// What's staged in the Godot `projects` without the `.uid` or `.import`
/// file the editor made for it. The editor gives a file another id when its
/// `.uid` is lost, and whatever used it by the old one loses it.
pub fn missing_companions(dir: &Path, projects: &[String]) -> Result<Vec<MissingMeta>> {
    let args = [
        "diff",
        "--cached",
        "--no-renames",
        "--name-status",
        "-z",
        "--diff-filter=AD",
    ];
    let out = cli::read(dir, &args)?;
    let out = String::from_utf8_lossy(&out);
    let in_project = |path: &str| {
        projects.iter().any(|p| {
            let rest = if p.is_empty() {
                Some(path)
            } else {
                path.strip_prefix(p.as_str())
                    .and_then(|r| r.strip_prefix('/'))
            };
            rest.is_some_and(|rest| !rest.starts_with(".godot/") && !rest.starts_with(".import/"))
        })
    };
    let mut changes = Vec::new();
    let mut fields = out.split('\0');
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        if in_project(path) && !COMPANIONS.iter().any(|c| path.ends_with(c)) {
            changes.push((status == "A", path));
        }
    }
    if changes.is_empty() {
        return Ok(Vec::new());
    }
    let root = repo::root(dir)?;
    let index = cli::read(dir, &["ls-files", "-z"])?;
    let index = String::from_utf8_lossy(&index);
    let staged: HashSet<&str> = index.split('\0').collect();
    let deleted: HashSet<&str> = changes.iter().filter(|c| !c.0).map(|c| c.1).collect();

    let mut missing = BTreeMap::new();
    for (added, path) in changes {
        for suffix in COMPANIONS {
            let companion = format!("{path}{suffix}");
            let problem = if added {
                // Only when the editor made one: not every file has either.
                (!staged.contains(companion.as_str()) && root.join(&companion).is_file())
                    .then_some(MetaProblem::NotStaged)
            } else {
                (staged.contains(companion.as_str()) && !deleted.contains(companion.as_str()))
                    .then_some(MetaProblem::LeftBehind)
            };
            if let Some(problem) = problem {
                missing.insert(companion, (path.to_owned(), problem));
            }
        }
    }
    Ok(missing
        .into_iter()
        .map(|(meta, (file, problem))| MissingMeta {
            file,
            meta,
            problem,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};

    #[test]
    fn finds_projects_tracked_or_not_yet() {
        let dir = temp_repo("engines-find");
        fs::create_dir_all(dir.join("game")).unwrap();
        fs::write(dir.join("game/project.godot"), "config_version=5\n").unwrap();
        commit(&dir, "README", "hi\n", "First", 1);
        fs::write(dir.join("Shooter.uproject"), "{}").unwrap();

        let found = projects(&dir).unwrap();
        let kinds: Vec<_> = found.iter().map(|p| (p.engine, p.path.as_str())).collect();
        assert_eq!(kinds, [(Engine::Unreal, ""), (Engine::Godot, "game")]);
        assert_eq!(found[1].unignored, [".godot/"]);
        assert_eq!(
            found[0].unignored,
            [
                "Binaries/",
                "DerivedDataCache/",
                "Intermediate/",
                "Saved/",
                ".vs/"
            ]
        );
        assert_eq!(found[0].not_in_lfs, ["*.uasset", "*.umap"]);
    }

    #[test]
    fn setting_up_ignores_what_the_editor_makes() {
        let dir = temp_repo("engines-setup");
        fs::create_dir_all(dir.join("game")).unwrap();
        fs::write(dir.join("game/project.godot"), "config_version=5\n").unwrap();
        fs::write(dir.join("game/.gitignore"), "export/").unwrap();
        set_up(&dir, Engine::Godot, "game").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("game/.gitignore")).unwrap(),
            "export/\n\n# NachoGit: what the Godot editor makes\n/.godot/\n"
        );
        assert!(projects(&dir).unwrap()[0].unignored.is_empty());
        assert!(set_up(&dir, Engine::Unreal, "game").is_err());
    }

    #[test]
    fn setting_up_keeps_rules_that_arent_utf8() {
        let dir = temp_repo("engines-latin1");
        fs::write(dir.join("project.godot"), "config_version=5\n").unwrap();
        // "# Caf\xe9" in Latin-1, which isn't valid UTF-8.
        fs::write(dir.join(".gitignore"), b"# Caf\xe9\nexport/\n").unwrap();
        set_up(&dir, Engine::Godot, "").unwrap();
        assert_eq!(
            fs::read(dir.join(".gitignore")).unwrap(),
            b"# Caf\xe9\nexport/\n\n# NachoGit: what the Godot editor makes\n/.godot/\n"
        );
    }

    #[test]
    fn a_short_path_outside_a_nested_project_is_left_alone() {
        let dir = temp_repo("engines-nested");
        fs::create_dir_all(dir.join("games/my-game")).unwrap();
        fs::write(dir.join("games/my-game/project.godot"), "").unwrap();
        commit(&dir, "README", "", "First", 1);
        fs::write(dir.join("a"), "x").unwrap();
        fs::write(dir.join("a.uid"), "uid://c").unwrap();
        git(&dir, &["add", "a"]);
        let nested = [String::from("games/my-game")];
        assert!(missing_companions(&dir, &nested).unwrap().is_empty());
    }

    #[test]
    fn knows_assets_stored_with_lfs_and_lockable() {
        let dir = temp_repo("engines-lfs");
        fs::write(dir.join("Game.uproject"), "{}").unwrap();
        fs::write(
            dir.join(".gitattributes"),
            "*.uasset filter=lfs diff=lfs merge=lfs -text lockable\n*.umap filter=lfs diff=lfs merge=lfs -text\n",
        )
        .unwrap();
        assert_eq!(projects(&dir).unwrap()[0].not_in_lfs, ["*.umap"]);
    }

    #[test]
    fn notices_a_script_staged_without_its_uid() {
        let dir = temp_repo("engines-uid");
        fs::write(dir.join("project.godot"), "").unwrap();
        fs::write(dir.join("old.gd"), "").unwrap();
        fs::write(dir.join("old.gd.uid"), "uid://a").unwrap();
        commit(&dir, "README", "", "First", 1);

        fs::write(dir.join("player.gd"), "extends Node").unwrap();
        fs::write(dir.join("player.gd.uid"), "uid://b").unwrap();
        fs::write(dir.join("icon.png"), "png").unwrap();
        fs::write(dir.join("notes.txt"), "no companion").unwrap();
        git(&dir, &["add", "player.gd", "icon.png", "notes.txt"]);
        git(&dir, &["rm", "-q", "old.gd"]);
        fs::create_dir_all(dir.join(".godot")).unwrap();

        let missing = missing_companions(&dir, &[String::new()]).unwrap();
        let shown: Vec<_> = missing
            .iter()
            .map(|m| (m.file.as_str(), m.meta.as_str(), m.problem))
            .collect();
        assert_eq!(
            shown,
            [
                ("old.gd", "old.gd.uid", MetaProblem::LeftBehind),
                ("player.gd", "player.gd.uid", MetaProblem::NotStaged),
            ]
        );

        git(&dir, &["add", "player.gd.uid"]);
        git(&dir, &["rm", "-q", "old.gd.uid"]);
        assert!(
            missing_companions(&dir, &[String::new()])
                .unwrap()
                .is_empty()
        );
    }
}
