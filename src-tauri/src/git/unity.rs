//! Help for Unity projects: merging scenes and prefabs with the tool Unity
//! comes with, which knows the objects in them, and noticing files about to
//! be committed without their `.meta`.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Serialize;

use super::cli::{self, Access};

/// The merge driver's name in git's config and attributes.
const DRIVER: &str = "nachogit-unity";
const PATTERNS: [&str; 2] = ["*.unity", "*.prefab"];
const ATTRIBUTES_NOTE: &str = "# NachoGit: merge scenes and prefabs with Unity's tool";
const VERSION_FILE: &str = "ProjectSettings/ProjectVersion.txt";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnityInfo {
    /// Where the projects are, from the top of the repository; empty for the
    /// top itself.
    pub projects: Vec<String>,
    pub merging: Merging,
}

/// Whether scenes and prefabs are merged with Unity's tool.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Merging {
    On,
    Off,
    /// No Unity that has the tool is installed where the Hub puts them.
    NoTool,
}

/// What there is of Unity in the repository at `dir`; None without a project.
pub fn info(dir: &Path) -> Result<Option<UnityInfo>> {
    let pattern = format!(":(glob)**/{VERSION_FILE}");
    let args = ["--no-literal-pathspecs", "ls-files", "-z", "--", &pattern];
    let out = cli::read(dir, &args)?;
    let projects: Vec<String> = String::from_utf8_lossy(&out)
        .split('\0')
        .filter_map(|f| f.strip_suffix(VERSION_FILE))
        .map(|p| p.trim_end_matches('/').to_owned())
        .collect();
    if projects.is_empty() {
        return Ok(None);
    }
    let merging = if is_on(dir)? {
        Merging::On
    } else if find_tool(dir, &projects).is_some() {
        Merging::Off
    } else {
        Merging::NoTool
    };
    Ok(Some(UnityInfo { projects, merging }))
}

/// The git directory every worktree shares.
fn common_dir(dir: &Path) -> Result<PathBuf> {
    let out = cli::read(dir, &["rev-parse", "--git-common-dir"])?;
    let path = String::from_utf8_lossy(&out)
        .trim_end_matches(['\r', '\n'])
        .to_owned();
    // It can be relative to `dir`.
    Ok(dir.join(path))
}

fn script_path(common: &Path) -> PathBuf {
    common.join("nachogit-unity-merge.sh")
}

/// On, with a tool that's still there: updating Unity removes the old one.
fn is_on(dir: &Path) -> Result<bool> {
    let common = common_dir(dir)?;
    let attributes = fs::read_to_string(common.join("info/attributes")).unwrap_or_default();
    let script = fs::read_to_string(script_path(&common)).unwrap_or_default();
    let tool = script.lines().find_map(|l| l.strip_prefix("# tool: "));
    Ok(attributes.lines().any(|l| l == ATTRIBUTES_NOTE)
        && tool.is_some_and(|t| Path::new(t).is_file()))
}

/// The version of Unity a project was last opened with. It ends up in a path,
/// so it can't be just anything the file says.
fn project_version(project: &Path) -> Option<String> {
    let text = fs::read_to_string(project.join(VERSION_FILE)).ok()?;
    let version = text
        .lines()
        .find_map(|l| l.strip_prefix("m_EditorVersion:"))?
        .trim();
    let plain = version
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.');
    (plain && version.starts_with(|c: char| c.is_ascii_digit())).then(|| version.to_owned())
}

/// The folders the Unity Hub installs editors in.
fn editor_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let home = std::env::home_dir().unwrap_or_default();
    let settings = if cfg!(target_os = "macos") {
        roots.push(PathBuf::from("/Applications/Unity/Hub/Editor"));
        home.join("Library/Application Support/UnityHub")
    } else if cfg!(windows) {
        let programs = std::env::var_os("ProgramFiles").unwrap_or("C:\\Program Files".into());
        roots.push(PathBuf::from(programs).join("Unity\\Hub\\Editor"));
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_default()
            .join("UnityHub")
    } else {
        roots.push(home.join("Unity/Hub/Editor"));
        home.join(".config/UnityHub")
    };
    // Another folder can be chosen in the Hub, which keeps it as a JSON string.
    if let Ok(text) = fs::read_to_string(settings.join("secondaryInstallPath.json"))
        && let Ok(path) = serde_json::from_str::<String>(&text)
        && !path.is_empty()
    {
        roots.push(PathBuf::from(path));
    }
    roots
}

/// The merge tool of the editor installed in `editor`. Unity 6 moved it on a Mac.
fn tool_in(editor: &Path) -> Option<PathBuf> {
    let places: &[&str] = if cfg!(target_os = "macos") {
        &[
            "Unity.app/Contents/Helpers/UnityYAMLMerge",
            "Unity.app/Contents/Tools/UnityYAMLMerge",
        ]
    } else if cfg!(windows) {
        &["Editor\\Data\\Tools\\UnityYAMLMerge.exe"]
    } else {
        &["Editor/Data/Tools/UnityYAMLMerge"]
    };
    places.iter().map(|p| editor.join(p)).find(|p| p.is_file())
}

/// The merge tool of the version a project uses, or else the newest there is.
fn find_tool(dir: &Path, projects: &[String]) -> Option<PathBuf> {
    let roots = editor_roots();
    let wanted = projects
        .iter()
        .filter_map(|p| project_version(&dir.join(p)));
    for version in wanted {
        for root in &roots {
            if let Some(tool) = tool_in(&root.join(&version)) {
                return Some(tool);
            }
        }
    }
    let mut installed: Vec<(Vec<u32>, PathBuf)> = roots
        .iter()
        .filter_map(|root| fs::read_dir(root).ok())
        .flatten()
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let tool = tool_in(&entry.path())?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let numbers = name
                .split(|c: char| !c.is_ascii_digit())
                .filter_map(|n| n.parse().ok())
                .collect();
            Some((numbers, tool))
        })
        .collect();
    installed.sort();
    installed.pop().map(|(_, tool)| tool)
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn slashed(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// What git runs to merge a scene or prefab. Unity's tool can settle every
/// conflict for one side, so running it for each leaves the two different
/// only where there really is one, and those places get conflict markers. A
/// file it can't read (binary, or a Git LFS pointer), or a tool that's gone,
/// leaves git's own merge.
fn script(tool: &Path) -> String {
    let tool = slashed(tool);
    let quoted = sh_quote(&tool);
    format!(
        r#"#!/bin/sh
# tool: {tool}
# NachoGit's merge driver for Unity scenes and prefabs.
# $1 ancestor, $2 ours and the result, $3 theirs, $4 marker size, $5 and $6 the sides' names
tool={quoted}
size=${{4:-7}}
# Git before 2.44 doesn't fill these in.
case "$5" in ""|%*) ours=ours ;; *) ours=$5 ;; esac
case "$6" in ""|%*) theirs=theirs ;; *) theirs=$6 ;; esac
mine="$2.nachogit-mine"
other="$2.nachogit-other"
clean_up() {{ rm -f "$mine" "$other"; }}
trap clean_up EXIT

by_git() {{
  git merge-file --marker-size="$size" -L "$ours" -L ancestor -L "$theirs" "$2" "$1" "$3"
  [ $? -eq 0 ] && exit 0
  exit 1
}}

[ -x "$tool" ] || by_git "$@"
"$tool" merge -r -h --force --fallback none "$1" "$3" "$2" "$mine" >/dev/null 2>&1
case $? in
  0) [ -s "$mine" ] || by_git "$@"; cat "$mine" > "$2"; exit 0 ;;
  2) ;;
  *) by_git "$@" ;;
esac
"$tool" merge -l -h --force --fallback none "$1" "$3" "$2" "$other" >/dev/null 2>&1
[ $? -eq 2 ] && [ -s "$mine" ] && [ -s "$other" ] || by_git "$@"
git merge-file --marker-size="$size" -L "$ours" -L ancestor -L "$theirs" "$mine" "$1" "$other"
found=$?
# No place left to show for the conflict there is, or none to be had.
[ $found -gt 0 ] && [ $found -lt 128 ] || by_git "$@"
cat "$mine" > "$2"
exit 1
"#
    )
}

/// Merges scenes and prefabs with Unity's tool from here on, in this
/// repository on this computer: nothing to commit, and no one else is asked
/// to have it.
pub fn turn_on(dir: &Path) -> Result<()> {
    let projects = info(dir)?.map(|i| i.projects).unwrap_or_default();
    let tool = find_tool(dir, &projects).context(
        "Couldn't find Unity's merge tool. Install the project's version of Unity with the \
         Unity Hub, then try again.",
    )?;
    set_up(dir, &tool)
}

fn set_up(dir: &Path, tool: &Path) -> Result<()> {
    let common = common_dir(dir)?;
    let path = script_path(&common);
    fs::write(&path, script(tool)).with_context(|| format!("couldn't write {}", path.display()))?;
    let driver = format!("sh {} %O %A %B %L %X %Y", sh_quote(&slashed(&path)));
    let name = format!("merge.{DRIVER}.name");
    cli::write(
        dir,
        &["config", "--local", &name, "Unity's merge tool"],
        None,
    )?;
    let key = format!("merge.{DRIVER}.driver");
    cli::write(dir, &["config", "--local", &key, &driver], None)?;

    let mut lines = other_attributes(&common)?;
    lines.push(ATTRIBUTES_NOTE.to_owned());
    lines.extend(PATTERNS.iter().map(|p| format!("{p} merge={DRIVER}")));
    write_attributes(&common, &lines)
}

/// Goes back to merging scenes and prefabs as any other text.
pub fn turn_off(dir: &Path) -> Result<()> {
    let common = common_dir(dir)?;
    write_attributes(&common, &other_attributes(&common)?)?;
    let section = format!("merge.{DRIVER}");
    // Exit code 128: there's no such section.
    let args = ["config", "--local", "--remove-section", &section];
    cli::run(dir, Access::Write, &args, None, &[128])?;
    let _ = fs::remove_file(script_path(&common));
    Ok(())
}

/// The repository's own attributes file, without the lines NachoGit put there.
fn other_attributes(common: &Path) -> Result<Vec<String>> {
    let path = common.join("info/attributes");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => bail!("couldn't read {}: {e}", path.display()),
    };
    let ours = format!(" merge={DRIVER}");
    Ok(text
        .lines()
        .filter(|l| *l != ATTRIBUTES_NOTE && !l.ends_with(&ours))
        .map(str::to_owned)
        .collect())
}

fn write_attributes(common: &Path, lines: &[String]) -> Result<()> {
    let path = common.join("info/attributes");
    if lines.is_empty() {
        if path.exists() {
            fs::remove_file(&path)?;
        }
        return Ok(());
    }
    fs::create_dir_all(common.join("info"))?;
    fs::write(&path, format!("{}\n", lines.join("\n")))
        .with_context(|| format!("couldn't write {}", path.display()))
}

/// Something staged without the `.meta` that belongs with it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MissingMeta {
    /// The file or folder.
    pub file: String,
    pub meta: String,
    pub problem: MetaProblem,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum MetaProblem {
    /// It's added, and its `.meta` is there but not staged.
    NotStaged,
    /// It's added, and has no `.meta`: Unity hasn't seen it yet.
    NotMade,
    /// It's deleted, and its `.meta` would stay behind.
    LeftBehind,
}

/// What's staged in the Unity `projects` without its `.meta`. Unity makes a
/// new one where it's missing, with another id, and whatever used the file by
/// its old id loses it.
pub fn missing_metas(dir: &Path, projects: &[String]) -> Result<Vec<MissingMeta>> {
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
    let mut fields = out.split('\0');
    let mut changes = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        if let Some(top) = asset_root(projects, path)
            && !path.ends_with(".meta")
        {
            changes.push((status == "A", path, top));
        }
    }
    if changes.is_empty() {
        return Ok(Vec::new());
    }
    let index = cli::read(dir, &["ls-files", "-z"])?;
    let index = String::from_utf8_lossy(&index);
    let staged: HashSet<&str> = index.split('\0').collect();

    // By path, so a folder of new files is named once.
    let mut missing = BTreeMap::new();
    for (added, path, top) in changes {
        let meta = format!("{path}.meta");
        if !added {
            if staged.contains(meta.as_str()) {
                missing.insert(path.to_owned(), MetaProblem::LeftBehind);
            }
            continue;
        }
        // The file, and every folder it's in below the top one.
        let mut at = path;
        while at.len() > top {
            let meta = format!("{at}.meta");
            if !staged.contains(meta.as_str()) {
                let problem = if dir.join(&meta).is_file() {
                    MetaProblem::NotStaged
                } else {
                    MetaProblem::NotMade
                };
                missing.insert(at.to_owned(), problem);
            }
            let Some((parent, _)) = at.rsplit_once('/') else {
                break;
            };
            at = parent;
        }
    }
    Ok(missing
        .into_iter()
        .map(|(file, problem)| MissingMeta {
            meta: format!("{file}.meta"),
            file,
            problem,
        })
        .collect())
}

/// How long the part of `path` is that has no `.meta` of its own: a project's
/// `Assets`, or a package inside `Packages`. None for what Unity doesn't
/// import.
fn asset_root(projects: &[String], path: &str) -> Option<usize> {
    let project = projects
        .iter()
        .filter(|p| p.is_empty() || path.strip_prefix(*p).is_some_and(|r| r.starts_with('/')))
        .max_by_key(|p| p.len())?;
    let inside = if project.is_empty() {
        path
    } else {
        &path[project.len() + 1..]
    };
    let start = path.len() - inside.len();
    let (root, rest) = if let Some(rest) = inside.strip_prefix("Assets/") {
        ("Assets".len(), rest)
    } else {
        let (package, rest) = inside.strip_prefix("Packages/")?.split_once('/')?;
        ("Packages/".len() + package.len(), rest)
    };
    let hidden = rest.split('/').any(|part| {
        part.starts_with('.')
            || part.ends_with('~')
            || part.ends_with(".tmp")
            || part.eq_ignore_ascii_case("cvs")
    });
    (!hidden).then_some(start + root)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::conflict;
    use crate::git::test_support::{commit, git, temp_repo};

    const HEAD: &str = "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n";

    fn object(id: u32, name: &str, x: u32) -> String {
        let transform = id + 1;
        format!(
            "--- !u!1 &{id}\nGameObject:\n  m_ObjectHideFlags: 0\n  serializedVersion: 6\n  \
             m_Component:\n  - component: {{fileID: {transform}}}\n  m_Layer: 0\n  \
             m_Name: {name}\n  m_IsActive: 1\n--- !u!4 &{transform}\nTransform:\n  \
             m_ObjectHideFlags: 0\n  m_GameObject: {{fileID: {id}}}\n  \
             m_LocalPosition: {{x: {x}, y: 0, z: 0}}\n  m_Children: []\n  m_Father: {{fileID: 0}}\n"
        )
    }

    /// A project with a scene in which each side added an object, and moved
    /// the player to `ours` and `theirs`.
    fn scenes(name: &str, ours: u32, theirs: u32) -> PathBuf {
        let dir = temp_repo(name);
        fs::create_dir_all(dir.join("ProjectSettings")).unwrap();
        fs::create_dir_all(dir.join("Assets")).unwrap();
        let version = "m_EditorVersion: 6000.4.5f1\n";
        commit(&dir, VERSION_FILE, version, "project", 1);
        let scene = |x, extra: &str| format!("{HEAD}{}{extra}", object(100, "Player", x));
        let file = "Assets/Main.unity";
        commit(&dir, file, &scene(0, ""), "scene", 2);
        git(&dir, &["switch", "-q", "-c", "theirs"]);
        let text = scene(theirs, &object(300, "Friend", 5));
        commit(&dir, file, &text, "friend", 3);
        git(&dir, &["switch", "-q", "main"]);
        let text = scene(ours, &object(200, "Enemy", 5));
        commit(&dir, file, &text, "enemy", 4);
        dir
    }

    fn merge(dir: &Path) -> bool {
        std::process::Command::new("git")
            .args(["merge", "-q", "--no-edit", "theirs"])
            .current_dir(dir)
            .output()
            .unwrap()
            .status
            .success()
    }

    /// Unity's tool, where it's installed. CI doesn't have it.
    fn tool() -> Option<PathBuf> {
        let tool = find_tool(Path::new("."), &[]);
        if tool.is_none() {
            eprintln!("Unity isn't installed; skipping");
        }
        tool
    }

    #[test]
    fn merges_objects_added_on_both_sides() {
        let dir = scenes("unity-merge", 0, 0);
        assert!(!merge(&dir), "git can do it by itself");
        git(&dir, &["merge", "--abort"]);
        if let Some(tool) = tool() {
            set_up(&dir, &tool).unwrap();
            assert_eq!(info(&dir).unwrap().unwrap().merging, Merging::On);
            assert!(merge(&dir));
            let text = fs::read_to_string(dir.join("Assets/Main.unity")).unwrap();
            assert!(text.contains("Enemy") && text.contains("Friend"));
            assert_eq!(git(&dir, &["status", "--short"]), "");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn leaves_only_what_really_conflicts() {
        let dir = scenes("unity-conflict", 1, 2);
        if let Some(tool) = tool() {
            set_up(&dir, &tool).unwrap();
            assert!(!merge(&dir));
            let file = conflict::read(&dir, "Assets/Main.unity").unwrap();
            let conflicts: Vec<_> = file
                .regions
                .unwrap()
                .into_iter()
                .filter_map(|r| match r {
                    conflict::Region::Conflict { ours, theirs, .. } => Some((ours, theirs)),
                    _ => None,
                })
                .collect();
            let moved = |x| vec![format!("  m_LocalPosition: {{x: {x}, y: 0, z: 0}}")];
            assert_eq!(conflicts, [(moved(1), moved(2))]);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn falls_back_to_git_when_the_tool_is_gone() {
        let dir = scenes("unity-gone", 1, 2);
        set_up(&dir, Path::new("/nowhere/it's gone/UnityYAMLMerge")).unwrap();
        assert_ne!(info(&dir).unwrap().unwrap().merging, Merging::On);
        assert!(!merge(&dir));
        let text = fs::read_to_string(dir.join("Assets/Main.unity")).unwrap();
        assert!(text.contains("<<<<<<<") && text.contains("Enemy") && text.contains("Friend"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn turning_it_off_leaves_no_trace() {
        let dir = scenes("unity-off", 0, 0);
        let attributes = dir.join(".git/info/attributes");
        fs::create_dir_all(dir.join(".git/info")).unwrap();
        fs::write(&attributes, "*.txt text\n").unwrap();
        set_up(&dir, Path::new("/a")).unwrap();
        set_up(&dir, Path::new("/b")).unwrap();
        let text = fs::read_to_string(&attributes).unwrap();
        assert_eq!(text.matches("*.unity").count(), 1);
        turn_off(&dir).unwrap();
        assert_eq!(fs::read_to_string(&attributes).unwrap(), "*.txt text\n");
        let config = fs::read_to_string(dir.join(".git/config")).unwrap();
        assert!(!config.contains(DRIVER));
        turn_off(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_version_that_could_lead_elsewhere_is_not_used() {
        let dir = temp_repo("unity-version");
        fs::create_dir_all(dir.join("ProjectSettings")).unwrap();
        let with = |v: &str| {
            fs::write(dir.join(VERSION_FILE), format!("m_EditorVersion: {v}\n")).unwrap();
            project_version(&dir)
        };
        assert_eq!(with("6000.4.5f1").as_deref(), Some("6000.4.5f1"));
        assert_eq!(with("../../evil"), None);
        assert_eq!(with("..").as_deref(), None);
        assert_eq!(info(&dir).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn notices_files_without_their_meta() {
        let dir = temp_repo("unity-meta");
        let write = |file: &str| {
            let path = dir.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "x\n").unwrap();
        };
        for file in ["old.cs", "old.cs.meta", "moved.png", "moved.png.meta"] {
            write(&format!("game/Assets/{file}"));
        }
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "-q", "-m", "first"]);

        git(&dir, &["rm", "-q", "game/Assets/old.cs"]);
        // Both go, so there's nothing to say.
        git(
            &dir,
            &[
                "rm",
                "-q",
                "game/Assets/moved.png",
                "game/Assets/moved.png.meta",
            ],
        );
        write("game/Assets/Art/a.png");
        write("game/Assets/Art/a.png.meta");
        write("game/Assets/Art.meta");
        write("game/Assets/new.cs");
        write("game/Assets/fine.cs");
        write("game/Assets/fine.cs.meta");
        write("game/Assets/Samples~/skipped.cs");
        write("game/Packages/manifest.json");
        write("game/Packages/mine/code.cs");
        write("game/readme.txt");
        git(&dir, &["add", "."]);
        git(
            &dir,
            &[
                "rm",
                "-q",
                "--cached",
                "game/Assets/Art/a.png.meta",
                "game/Assets/Art.meta",
            ],
        );

        let projects = ["game".to_owned()];
        let found = missing_metas(&dir, &projects).unwrap();
        let found: Vec<_> = found.iter().map(|m| (m.file.as_str(), m.problem)).collect();
        assert_eq!(
            found,
            [
                ("game/Assets/Art", MetaProblem::NotStaged),
                ("game/Assets/Art/a.png", MetaProblem::NotStaged),
                ("game/Assets/new.cs", MetaProblem::NotMade),
                ("game/Assets/old.cs", MetaProblem::LeftBehind),
                ("game/Packages/mine/code.cs", MetaProblem::NotMade),
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
