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
/// Not with a script or command that isn't what it would be now, either.
fn is_on(dir: &Path) -> Result<bool> {
    let common = common_dir(dir)?;
    let attributes = fs::read_to_string(common.join("info/attributes")).unwrap_or_default();
    let script = fs::read_to_string(script_path(&common)).unwrap_or_default();
    let tool = script.lines().find_map(|l| l.strip_prefix("# tool: "));
    let current =
        tool.is_some_and(|t| Path::new(t).is_file() && script == self::script(t.as_ref()));
    if !current || !attributes.lines().any(|l| l == ATTRIBUTES_NOTE) {
        return Ok(false);
    }
    let key = format!("merge.{DRIVER}.driver");
    // Exit code 1: not set.
    let args = ["config", "--local", "--get", &key];
    let command = cli::run(dir, Access::Read, &args, None, &[1])?;
    Ok(String::from_utf8_lossy(&command).trim() == COMMAND)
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
/// only where there really is one, and those places get conflict markers.
///
/// The tool lets an object that one side deleted and the other changed go
/// without a word, depending on which side is which, so it's only taken at
/// its word when it says the same both ways. Everything it isn't sure of, a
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
none="$2.nachogit-none"
clean_up() {{ rm -f "$mine" "$other" "$none"; }}
trap clean_up EXIT
cr=$(printf '\r')
crlf=
case "$(head -n 1 "$2")" in *"$cr") crlf=1 ;; esac

by_git() {{
  git merge-file --marker-size="$size" -L "$ours" -L ancestor -L "$theirs" "$2" "$1" "$3"
  [ $? -eq 0 ] && [ -z "$unsure" ] && exit 0
  exit 1
}}

# The tool writes plain line endings. Above 128, git says it couldn't merge.
keep() {{
  if [ -n "$crlf" ]; then
    awk '{{ sub(/\r$/, ""); printf "%s\r\n", $0 }}' "$mine" > "$2" || exit 129
  else
    cat "$mine" > "$2" || exit 129
  fi
}}

# Whether an object of the ancestor is in only one of the two.
deleted_once() {{
  awk '
    FNR == 1 {{ side++ }}
    /^--- !u!/ {{ sub(/\r$/, "", $3); has[side, $3] = 1; if (side == 1) all[$3] = 1 }}
    END {{ for (id in all) if (((2, id) in has) != ((3, id) in has)) exit 1; exit 0 }}
  ' "$1" "$2" "$3" && return 1
  return 0
}}

# The order of objects and of entries in a list can differ between the two ways.
same() {{ [ "$(sort "$mine" | cksum)" = "$(sort "$other" | cksum)" ]; }}

# Whether both sides changed or removed the same entry of a list, or added one
# each for the same thing. The tool keeps both versions of it, or either, and
# says nothing.
same_entry() {{
  awk '
    function end_entry() {{
      if (entry == "") return
      n[side, list, entry]++
      # Not split again later: some awks would also do that at each line.
      in_list[list, entry] = list
      text[list, entry] = entry
      entry = ""
    }}
    FNR == 1 {{ end_entry(); side++; object = list = "" }}
    {{ sub(/\r$/, "") }}
    /^--- / {{ end_entry(); object = $3; next }}
    match($0, /^ *- /) && (entry == "" || RLENGTH <= indent) {{
      end_entry(); indent = RLENGTH; list = object SUBSEP field; entry = $0; next
    }}
    entry != "" {{
      match($0, /^ */)
      if (RLENGTH >= indent) {{ entry = entry "\n" $0; next }}
      end_entry()
    }}
    {{ field = $0; sub(/:.*/, "", field) }}
    END {{
      end_entry()
      for (e in text) {{
        list = in_list[e]
        base = n[1, e] + 0; ours = n[2, e] + 0; theirs = n[3, e] + 0
        if (ours < base && theirs < base) gone[list] = 1
        if (ours > base || theirs > base) new[list] = 1
        # What an entry is for: all of it up to the path, for a change to a
        # prefab, or its first line.
        what = text[e]
        if (match(what, /\n *propertyPath:[^\n]*/)) what = substr(what, 1, RSTART + RLENGTH - 1)
        else if (!sub(/\n.*/, "", what)) continue
        if (ours > base && theirs <= base) mine[list, what] = 1
        if (theirs > base && ours <= base) other[list, what] = 1
      }}
      for (list in gone) if (list in new) exit 0
      for (e in mine) if (e in other) exit 0
      exit 1
    }}
  ' "$1" "$2" "$3"
}}

unsure=
[ -x "$tool" ] || by_git "$@"
same_entry "$@"
# Anything else is yes, or awk not having worked.
[ $? -eq 1 ] || by_git "$@"
"$tool" merge -r -h --force --fallback none "$1" "$3" "$2" "$mine" >/dev/null 2>&1
first=$?
case $first in
  0) "$tool" merge -r -h --force --fallback none "$1" "$2" "$3" "$other" >/dev/null 2>&1 ;;
  2) "$tool" merge -l -h --force --fallback none "$1" "$3" "$2" "$other" >/dev/null 2>&1 ;;
  # Objects that each make sense but not together, such as a component without
  # one it needs. Text that merges is no sign that it's all right.
  3) unsure=1; by_git "$@" ;;
  *) by_git "$@" ;;
esac
second=$?
[ $second -eq 3 ] && unsure=1
[ $first -eq $second ] && [ -s "$mine" ] && [ -s "$other" ] || by_git "$@"
if [ $first -eq 0 ]; then
  same || by_git "$@"
  keep "$@"
  exit 0
fi
# It leaves half of such an object in both, so neither is a side to pick.
deleted_once "$@" && by_git "$@"
# Both have every change that doesn't conflict, so there's no ancestor to
# compare with: where one is as it was, that's its answer to the conflict.
: > "$none"
git -c merge.conflictStyle=merge merge-file --marker-size="$size" \
  -L "$ours" -L ancestor -L "$theirs" "$mine" "$none" "$other"
found=$?
# No place left to show for the conflict there is, or none to be had.
[ $found -gt 0 ] && [ $found -lt 128 ] || by_git "$@"
keep "$@"
exit 1
"#
    )
}

/// The command in git's config. The script is looked up from where the
/// repository is now: if git can't find it, it keeps our side and calls that
/// a conflict, without markers, and their changes would be lost unseen.
const COMMAND: &str = r#"s="$(git rev-parse --git-common-dir)/nachogit-unity-merge.sh"; if [ -f "$s" ]; then sh "$s" %O %A %B %L %X %Y; else git merge-file --marker-size=%L %A %O %B; fi"#;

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
    let name = format!("merge.{DRIVER}.name");
    cli::write(
        dir,
        &["config", "--local", &name, "Unity's merge tool"],
        None,
    )?;
    let key = format!("merge.{DRIVER}.driver");
    cli::write(dir, &["config", "--local", &key, COMMAND], None)?;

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

    /// `main` and `theirs`, each with their own version of a scene.
    fn versions(name: &str, base: &str, ours: &str, theirs: &str) -> PathBuf {
        let dir = temp_repo(name);
        git(&dir, &["config", "core.autocrlf", "false"]);
        commit(&dir, "Main.unity", &format!("{HEAD}{base}"), "base", 1);
        git(&dir, &["switch", "-q", "-c", "theirs"]);
        commit(&dir, "Main.unity", &format!("{HEAD}{theirs}"), "theirs", 2);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "Main.unity", &format!("{HEAD}{ours}"), "ours", 3);
        dir
    }

    /// The tool calls it merged when we're the ones who deleted it.
    #[test]
    fn deleting_what_the_other_side_changed_is_a_conflict() {
        let Some(tool) = tool() else { return };
        let (lamp, door) = (object(300, "Lamp", 1), object(200, "Door", 1));
        let both = format!("{door}{lamp}");
        let moved = format!("{}{lamp}", object(200, "Door", 9));
        for (name, ours, theirs) in [
            ("unity-we-delete", &lamp, &moved),
            ("unity-they-delete", &moved, &lamp),
        ] {
            let dir = versions(name, &both, ours, theirs);
            set_up(&dir, &tool).unwrap();
            assert!(!merge(&dir), "{name}");
            let text = fs::read_to_string(dir.join("Main.unity")).unwrap();
            assert!(text.contains("<<<<<<<") && text.contains("x: 9"), "{text}");
        }
    }

    #[test]
    fn each_side_of_a_conflict_is_whole() {
        let Some(tool) = tool() else { return };
        let base = format!("{}{}", object(200, "Door", 1), object(300, "Lamp", 1));
        let ours = format!("{}{}", object(200, "Gate", 5), object(300, "Lamp", 1));
        let theirs = format!("{}{}", object(200, "Hatch", 1), object(300, "Lamp", 7));
        let dir = versions("unity-sides", &base, &ours, &theirs);
        set_up(&dir, &tool).unwrap();
        assert!(!merge(&dir));
        let text = fs::read_to_string(dir.join("Main.unity")).unwrap();
        // What doesn't clash is merged, and outside the markers.
        assert!(
            text.contains("<<<<<<< HEAD\n  m_Name: Gate\n=======\n  m_Name: Hatch\n>>>>>>> theirs"),
            "{text}"
        );
        assert_eq!(text.matches("x: 5,").count(), 1);
        assert_eq!(text.matches("x: 7,").count(), 1);
        assert_eq!(text.matches("<<<<<<<").count(), 1);
    }

    #[test]
    fn keeps_windows_line_endings() {
        let Some(tool) = tool() else { return };
        let crlf = |text: String| text.replace('\n', "\r\n");
        let dir = temp_repo("unity-crlf");
        git(&dir, &["config", "core.autocrlf", "false"]);
        let scene = |name: &str, x| crlf(format!("{HEAD}{}", object(200, name, x)));
        commit(&dir, "Main.unity", &scene("Door", 1), "base", 1);
        git(&dir, &["switch", "-q", "-c", "theirs"]);
        commit(&dir, "Main.unity", &scene("Door", 5), "theirs", 2);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "Main.unity", &scene("Gate", 1), "ours", 3);
        set_up(&dir, &tool).unwrap();
        assert!(merge(&dir));
        let text = fs::read_to_string(dir.join("Main.unity")).unwrap();
        assert_eq!(text, scene("Gate", 5));
    }

    #[cfg(unix)]
    #[test]
    fn still_merges_after_the_repository_moved() {
        let dir = scenes("unity-moved", 1, 2);
        set_up(&dir, Path::new("/nowhere/UnityYAMLMerge")).unwrap();
        let moved = dir.with_file_name("nachogit-test-100%Assets it's moved");
        let _ = fs::remove_dir_all(&moved);
        fs::rename(&dir, &moved).unwrap();
        let conflict = || {
            assert!(!merge(&moved));
            let text = fs::read_to_string(moved.join("Assets/Main.unity")).unwrap();
            assert!(
                text.contains("<<<<<<<") && text.contains("Friend"),
                "{text}"
            );
            git(&moved, &["merge", "--abort"]);
        };
        conflict();
        fs::remove_file(script_path(&moved.join(".git"))).unwrap();
        conflict();
        let _ = fs::remove_dir_all(&moved);
    }

    /// A prefab placed in a scene, with what was changed on it there.
    fn placed(changes: &[(&str, u32)]) -> String {
        let changes: String = changes
            .iter()
            .map(|(path, value)| {
                format!(
                    "    - target: {{fileID: 7, guid: 0123456789abcdef0123456789abcdef,\n        \
                     type: 3}}\n      propertyPath: {path}\n      value: {value}\n      \
                     objectReference: {{fileID: 0}}\n"
                )
            })
            .collect();
        format!(
            "--- !u!1001 &500\nPrefabInstance:\n  m_ObjectHideFlags: 0\n  serializedVersion: 2\n  \
             m_Modification:\n    m_TransformParent: {{fileID: 0}}\n    m_Modifications:\n{changes}    \
             m_RemovedComponents: []\n  m_SourcePrefab: {{fileID: 100100000, \
             guid: 0123456789abcdef0123456789abcdef, type: 3}}\n"
        )
    }

    /// Unity's tool keeps both, and says it merged.
    #[test]
    fn the_same_prefab_change_on_both_sides_is_a_conflict() {
        let Some(tool) = tool() else { return };
        let base = [("x", 1), ("y", 2), ("z", 3), ("w", 4)];
        let with = |change: (&str, u32)| {
            let mut all = base.to_vec();
            match all.iter_mut().find(|(path, _)| *path == change.0) {
                Some(one) => one.1 = change.1,
                None => all.push(change),
            }
            placed(&all)
        };
        for (name, ours, theirs, merges) in [
            ("unity-both-move", with(("x", 5)), with(("x", 9)), false),
            ("unity-both-add", with(("hp", 5)), with(("hp", 9)), false),
            ("unity-revert", placed(&base[1..]), with(("x", 9)), false),
            ("unity-each-own", with(("x", 5)), with(("z", 9)), true),
            ("unity-each-adds", with(("hp", 5)), with(("mp", 9)), true),
        ] {
            let dir = versions(name, &placed(&base), &ours, &theirs);
            set_up(&dir, &tool).unwrap();
            assert_eq!(merge(&dir), merges, "{name}");
        }
    }

    /// With a tool that's always sure, as CI doesn't have the real one.
    #[cfg(unix)]
    #[test]
    fn never_asks_the_tool_about_the_same_entry() {
        use std::os::unix::fs::PermissionsExt;
        let numbers = |list: [u32; 4]| {
            let list: String = list.iter().map(|n| format!("  - {n}\n")).collect();
            format!("--- !u!114 &9\nMonoBehaviour:\n  waves:\n{list}  last: 1\n")
        };
        for (name, theirs, merges) in [
            ("unity-sure-same", [1, 9, 3, 4], false),
            ("unity-sure-other", [1, 2, 3, 9], true),
        ] {
            let dir = versions(
                name,
                &numbers([1, 2, 3, 4]),
                &numbers([1, 5, 3, 4]),
                &numbers(theirs),
            );
            let tool = dir.join(".git/sure");
            fs::write(
                &tool,
                "#!/bin/sh\nfor last; do :; done\necho sure > \"$last\"\n",
            )
            .unwrap();
            fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
            set_up(&dir, &tool).unwrap();
            assert_eq!(merge(&dir), merges, "{name}");
            let text = fs::read_to_string(dir.join("Main.unity")).unwrap();
            assert_eq!(text == "sure\n", merges, "{text}");
        }
    }
}
