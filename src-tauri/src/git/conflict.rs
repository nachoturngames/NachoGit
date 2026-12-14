//! Resolving merge conflicts in the app: reading a conflicted file as the
//! text between git's conflict markers, writing the resolved text back and
//! staging it, or taking one side's whole file.
//!
//! The working file is what gets read, not the index stages, so a conflict
//! already half resolved in an editor shows as it is now.

use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use super::cli;
use super::index::refuse_lossy_name;
use super::status;

/// Files larger than this are left to an editor or to taking a side.
const MAX_EDIT_BYTES: u64 = 4 * 1024 * 1024;

/// Git's default length of a conflict marker (`<<<<<<<`).
const DEFAULT_MARKER_SIZE: usize = 7;

/// A conflicted file as the conflict editor shows it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFile {
    pub path: String,
    /// Whether our side has the file. False when our side deleted it.
    pub in_ours: bool,
    /// Whether their side has the file. False when their side deleted it.
    pub in_theirs: bool,
    /// The path is a submodule, which can't be resolved here at all.
    pub submodule: bool,
    /// The working file split at its conflict markers. None when it can't be
    /// edited here; `reason` says why, and taking a side may still work.
    pub regions: Option<Vec<Region>>,
    pub reason: Option<String>,
    /// The file's lines end in CRLF; writing it back keeps them so.
    pub crlf: bool,
    /// The file ends with a line break.
    pub final_newline: bool,
    /// What the working path held when read; empty if nothing. Saving and
    /// taking a side check it, so edits made elsewhere meanwhile aren't
    /// overwritten.
    pub fingerprint: String,
}

/// A run of lines that both sides agree on, or a conflict between them.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Region {
    #[serde(rename_all = "camelCase")]
    Common { lines: Vec<String> },
    #[serde(rename_all = "camelCase")]
    Conflict {
        ours: Vec<String>,
        /// The common ancestor's lines, when git wrote them (the `diff3` and
        /// `zdiff3` conflict styles).
        base: Option<Vec<String>>,
        theirs: Vec<String>,
        /// What git wrote after the markers, such as `HEAD` and `feature`.
        ours_label: String,
        theirs_label: String,
    },
}

/// Which side of a conflict to take for a whole file.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Ours,
    Theirs,
}

const SUBMODULE: &str = "It's a submodule. Check out the commit you want inside it, \
                         then stage it from the command line.";

/// Reads the conflicted file `path` for the conflict editor.
pub fn read(dir: &Path, path: &str) -> Result<ConflictFile> {
    require_conflicted(dir, path)?;
    let stages = stages(dir, path)?;
    let full = inside(dir, path)?;
    let snap = snapshot(&full)?;
    let mut file = ConflictFile {
        path: path.to_owned(),
        in_ours: stages.ours,
        in_theirs: stages.theirs,
        submodule: stages.submodule,
        regions: None,
        reason: None,
        crlf: false,
        final_newline: false,
        fingerprint: snap.fingerprint,
    };
    if stages.submodule {
        file.reason = Some(SUBMODULE.into());
        return Ok(file);
    }
    let Some(meta) = snap.meta else {
        file.reason = Some(missing_reason(stages.ours, stages.theirs));
        return Ok(file);
    };
    if !meta.is_file() {
        file.reason = Some("It isn't a regular file, so it can't be edited here.".into());
        return Ok(file);
    }
    let Some(bytes) = snap.bytes else {
        file.reason = Some("It's too large to edit here.".into());
        return Ok(file);
    };
    if bytes[..bytes.len().min(8000)].contains(&0) {
        file.reason = Some("It's a binary file.".into());
        return Ok(file);
    }
    let Ok(text) = std::str::from_utf8(&bytes) else {
        file.reason = Some("It isn't UTF-8 text.".into());
        return Ok(file);
    };
    let lines = split_lines(text);
    file.crlf = lines.crlf;
    file.final_newline = lines.final_newline;
    let size = marker_size(dir, path)?;
    if stray_conflict(&lines.lines, size) {
        file.reason = Some(
            "Its conflict markers aren't the length git's conflict-marker-size \
             setting gives this file, so it can't be split up here."
                .into(),
        );
        return Ok(file);
    }
    match parse(&lines.lines, size) {
        Ok(regions) => file.regions = Some(regions),
        Err(e) => file.reason = Some(format!("{e}.")),
    }
    Ok(file)
}

/// Writes `text` as the resolved content of the conflicted file `path` and
/// stages it, if the file is still as it was read (`fingerprint`). Line
/// breaks in `text` are `\n`; they become CRLF if the file used CRLF.
pub fn resolve(dir: &Path, path: &str, text: &str, fingerprint: &str) -> Result<()> {
    refuse_lossy_name(path)?;
    require_conflicted(dir, path)?;
    if stages(dir, path)?.submodule {
        bail!("{path} is a submodule, so NachoGit won't write to it");
    }
    let full = inside(dir, path)?;
    let size = marker_size(dir, path)?;
    let lines: Vec<&str> = text.split('\n').collect();
    if has_markers(&lines, size) {
        bail!(
            "The result still has conflict markers (<<<<<<< or >>>>>>>). \
             Remove them, then save."
        );
    }
    // Checked last, just before writing, so an edit made elsewhere has as
    // little time as possible to slip in unnoticed.
    let snap = snapshot(&full)?;
    if snap.meta.as_ref().is_some_and(|m| !m.is_file()) {
        bail!("{path} isn't a regular file, so NachoGit won't write to it");
    }
    if snap.fingerprint != fingerprint {
        bail!(
            "{path} has changed since NachoGit read it, perhaps in another editor. \
             Look over the conflict again, then save."
        );
    }
    let current = snap.bytes.as_deref().map(String::from_utf8_lossy);
    // Saved as it is: stage the bytes it has, mixed line breaks and all.
    let as_is = current
        .as_deref()
        .is_some_and(|c| c.replace("\r\n", "\n") == text.replace("\r\n", "\n"));
    if !as_is {
        let crlf = current.as_deref().is_some_and(|c| split_lines(c).crlf);
        let out = if crlf {
            text.replace("\r\n", "\n").replace('\n', "\r\n")
        } else {
            text.to_owned()
        };
        std::fs::write(&full, out)?;
    }
    cli::write(dir, &["add", "--", path], None)?;
    Ok(())
}

/// Resolves the conflicted file `path` by taking one side's version whole,
/// and stages it, if the working path is still as it was read
/// (`fingerprint`). If that side deleted the file, it is deleted.
pub fn take_side(dir: &Path, path: &str, side: Side, fingerprint: &str) -> Result<()> {
    refuse_lossy_name(path)?;
    require_conflicted(dir, path)?;
    let stages = stages(dir, path)?;
    if stages.submodule {
        bail!("{path}: {SUBMODULE}");
    }
    let full = inside(dir, path)?;
    if snapshot(&full)?.fingerprint != fingerprint {
        bail!(
            "{path} has changed since NachoGit read it, perhaps in another editor. \
             Look it over again, then choose."
        );
    }
    let present = match side {
        Side::Ours => stages.ours,
        Side::Theirs => stages.theirs,
    };
    if present {
        let flag = match side {
            Side::Ours => "--ours",
            Side::Theirs => "--theirs",
        };
        cli::write(dir, &["checkout", flag, "--", path], None)?;
        cli::write(dir, &["add", "--", path], None)?;
    } else {
        cli::write(dir, &["rm", "-q", "--", path], None)?;
    }
    Ok(())
}

fn require_conflicted(dir: &Path, path: &str) -> Result<()> {
    let st = status::read(dir)?;
    if !st.conflicted.iter().any(|e| e.path == path) {
        bail!("{path} isn't in conflict anymore. Refresh and try again.");
    }
    Ok(())
}

/// The working path of `path`, refused if a folder on the way is a symlink
/// that leads out of the repository.
fn inside(dir: &Path, path: &str) -> Result<PathBuf> {
    let full = dir.join(path);
    let root = dir.canonicalize()?;
    // A folder that doesn't exist holds nothing to read or to write through.
    if let Ok(real) = full.parent().unwrap_or(dir).canonicalize()
        && !real.starts_with(&root)
    {
        bail!(
            "{path} is inside a symlink that leads out of the repository, so NachoGit won't touch it"
        );
    }
    Ok(full)
}

/// What a working path holds now, to notice edits made elsewhere.
struct Snapshot {
    fingerprint: String,
    /// None when nothing is there.
    meta: Option<Metadata>,
    /// The bytes of a regular file small enough to edit.
    bytes: Option<Vec<u8>>,
}

fn snapshot(full: &Path) -> Result<Snapshot> {
    let Ok(meta) = std::fs::symlink_metadata(full) else {
        return Ok(Snapshot {
            fingerprint: String::new(),
            meta: None,
            bytes: None,
        });
    };
    let mut bytes = None;
    let fingerprint = if meta.is_file() && meta.len() <= MAX_EDIT_BYTES {
        let b = std::fs::read(full)?;
        let h = hash(&b);
        bytes = Some(b);
        h
    } else if meta.is_file() {
        // Too large to hash on every click: its size and modification time.
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        format!("large:{}:{modified}", meta.len())
    } else if meta.file_type().is_symlink() {
        let target = std::fs::read_link(full)?;
        format!("link:{}", hash(target.to_string_lossy().as_bytes()))
    } else {
        "folder".into()
    };
    Ok(Snapshot {
        fingerprint,
        meta: Some(meta),
        bytes,
    })
}

/// Which sides have the file, from the index's conflict stages: our version
/// at stage 2 and theirs at stage 3, leaving out a side that deleted it.
struct Stages {
    ours: bool,
    theirs: bool,
    /// A stage is a submodule's commit (a gitlink) rather than a file.
    submodule: bool,
}

fn stages(dir: &Path, path: &str) -> Result<Stages> {
    let out = cli::read(dir, &["ls-files", "-u", "-z", "--", path])?;
    let text = String::from_utf8_lossy(&out);
    // Each entry is `<mode> <object> <stage>\t<path>`.
    let entries: Vec<(&str, &str)> = text
        .split('\0')
        .filter_map(|entry| entry.split_once('\t'))
        .filter(|&(_, p)| p == path)
        .map(|(info, _)| {
            let mode = info.split(' ').next().unwrap_or("");
            let stage = info.rsplit(' ').next().unwrap_or("");
            (mode, stage)
        })
        .collect();
    let has = |n: &str| entries.iter().any(|&(_, stage)| stage == n);
    Ok(Stages {
        ours: has("2"),
        theirs: has("3"),
        submodule: entries.iter().any(|&(mode, _)| mode == "160000"),
    })
}

fn missing_reason(in_ours: bool, in_theirs: bool) -> String {
    match (in_ours, in_theirs) {
        (false, true) => "Our side deleted this file and theirs changed it.".into(),
        (true, false) => "Their side deleted this file and ours changed it.".into(),
        _ => "The file isn't in the working folder.".into(),
    }
}

/// The length of this file's conflict markers, which the
/// `conflict-marker-size` attribute can change. As in git, a value that
/// isn't a positive number means the default.
fn marker_size(dir: &Path, path: &str) -> Result<usize> {
    let out = cli::read(
        dir,
        &["check-attr", "-z", "conflict-marker-size", "--", path],
    )?;
    // `path\0conflict-marker-size\0value\0`
    let text = String::from_utf8_lossy(&out);
    Ok(text
        .split('\0')
        .nth(2)
        .and_then(|v| v.parse::<i32>().ok())
        .and_then(|n| usize::try_from(n).ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_MARKER_SIZE))
}

struct Lines<'a> {
    lines: Vec<&'a str>,
    crlf: bool,
    final_newline: bool,
}

/// Splits text into lines without their line breaks. CRLF counts when most
/// lines end with it; otherwise lines that end with it keep their `\r`.
fn split_lines(text: &str) -> Lines<'_> {
    let final_newline = text.ends_with('\n');
    let body = text.strip_suffix('\n').unwrap_or(text);
    let mut lines: Vec<&str> = if text.is_empty() {
        Vec::new()
    } else {
        body.split('\n').collect()
    };
    let breaks = lines.len().saturating_sub(usize::from(!final_newline));
    let crlf_breaks = lines[..breaks].iter().filter(|l| l.ends_with('\r')).count();
    let crlf = breaks > 0 && crlf_breaks * 2 > breaks;
    if crlf {
        for (i, line) in lines.iter_mut().enumerate() {
            if i < breaks {
                *line = line.strip_suffix('\r').unwrap_or(line);
            }
        }
    }
    Lines {
        lines,
        crlf,
        final_newline,
    }
}

/// The label after a marker of `size` copies of `c` starting `line`, or
/// None if the line isn't one. As in git, the marker is followed by the end
/// of the line or by a space. Git may end marker lines with CRLF in a file
/// that mostly doesn't, so a `\r` at the end is let through.
fn marker(line: &str, c: u8, size: usize) -> Option<&str> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let bytes = line.as_bytes();
    if bytes.len() < size || bytes[..size].iter().any(|&b| b != c) {
        return None;
    }
    // The marker is ASCII, so `size` is a character boundary.
    let rest = &line[size..];
    if rest.is_empty() {
        Some("")
    } else {
        rest.strip_prefix(' ')
    }
}

/// Git's `=======` between the sides, which never has a label.
fn separator(line: &str, size: usize) -> bool {
    marker(line, b'=', size) == Some("")
}

/// The length of a marker of any size made of `c` starting `line`, if it's
/// at least git's default length.
fn marker_length(line: &str, c: u8) -> Option<usize> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let n = line.bytes().take_while(|&b| b == c).count();
    let rest = &line[n..];
    (n >= DEFAULT_MARKER_SIZE && (rest.is_empty() || rest.starts_with(' '))).then_some(n)
}

/// Whether the lines hold a whole conflict whose markers aren't `size` long,
/// as when conflict-marker-size changed after git wrote them.
fn stray_conflict(lines: &[&str], size: usize) -> bool {
    let mut opened = Vec::new();
    for &line in lines {
        if let Some(n) = marker_length(line, b'<')
            && n != size
        {
            opened.push(n);
        } else if let Some(n) = marker_length(line, b'>')
            && n != size
            && opened.contains(&n)
        {
            return true;
        }
    }
    false
}

/// Whether a result still has conflict markers: an opening or a closing one,
/// or a whole conflict with markers of another length. A lone `=======` is
/// fine; it underlines Setext headings.
fn has_markers(lines: &[&str], size: usize) -> bool {
    lines
        .iter()
        .any(|l| marker(l, b'<', size).is_some() || marker(l, b'>', size).is_some())
        || stray_conflict(lines, size)
}

/// Which part of a conflict a line belongs to.
enum Part {
    Ours,
    Base,
    Theirs,
}

/// A conflict being read: the part reached, its first label and lines so far.
struct Open {
    part: Part,
    ours_label: String,
    ours: Vec<String>,
    base: Option<Vec<String>>,
    theirs: Vec<String>,
}

/// Splits a file's lines into common runs and conflicts at git's markers.
fn parse(lines: &[&str], size: usize) -> Result<Vec<Region>> {
    let mut regions = Vec::new();
    let mut common: Vec<String> = Vec::new();
    let mut open: Option<Open> = None;

    for &line in lines {
        let Some(c) = open.as_mut() else {
            if let Some(label) = marker(line, b'<', size) {
                if !common.is_empty() {
                    regions.push(Region::Common {
                        lines: std::mem::take(&mut common),
                    });
                }
                open = Some(Open {
                    part: Part::Ours,
                    ours_label: label.to_owned(),
                    ours: Vec::new(),
                    base: None,
                    theirs: Vec::new(),
                });
            } else {
                common.push(line.to_owned());
            }
            continue;
        };
        if marker(line, b'<', size).is_some() {
            bail!("Its conflict markers are out of order");
        }
        match c.part {
            Part::Ours | Part::Base if separator(line, size) => c.part = Part::Theirs,
            Part::Ours if marker(line, b'|', size).is_some() => {
                c.base = Some(Vec::new());
                c.part = Part::Base;
            }
            Part::Ours => c.ours.push(line.to_owned()),
            Part::Base => c.base.get_or_insert_with(Vec::new).push(line.to_owned()),
            // A side's own text can be a bare `=======`, and then which one
            // is git's can't be told.
            Part::Theirs if separator(line, size) => {
                bail!(
                    "A conflict has more than one ======= line, so where their side starts isn't clear"
                )
            }
            Part::Theirs => match marker(line, b'>', size) {
                Some(label) => {
                    let c = open.take().expect("a conflict is open");
                    regions.push(Region::Conflict {
                        ours: c.ours,
                        base: c.base,
                        theirs: c.theirs,
                        ours_label: c.ours_label,
                        theirs_label: label.to_owned(),
                    });
                }
                None => c.theirs.push(line.to_owned()),
            },
        }
    }
    if open.is_some() {
        bail!("A conflict marker is missing its end (>>>>>>>)");
    }
    if !common.is_empty() {
        regions.push(Region::Common { lines: common });
    }
    Ok(regions)
}

/// A stable hash (64-bit FNV-1a) of a file's bytes.
fn hash(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;
    use std::path::PathBuf;

    fn common(lines: &[&str]) -> Region {
        Region::Common {
            lines: lines.iter().map(|&l| l.to_owned()).collect(),
        }
    }

    fn conflict(
        ours: &[&str],
        base: Option<&[&str]>,
        theirs: &[&str],
        labels: (&str, &str),
    ) -> Region {
        let own = |l: &[&str]| l.iter().map(|&s| s.to_owned()).collect();
        Region::Conflict {
            ours: own(ours),
            base: base.map(own),
            theirs: own(theirs),
            ours_label: labels.0.into(),
            theirs_label: labels.1.into(),
        }
    }

    fn parse_text(text: &str, size: usize) -> Result<Vec<Region>> {
        parse(&split_lines(text).lines, size)
    }

    #[test]
    fn parses_the_merge_style() {
        let text = "a\n<<<<<<< HEAD\nours\n=======\ntheirs 1\ntheirs 2\n>>>>>>> feature\nb\n";
        assert_eq!(
            parse_text(text, 7).unwrap(),
            [
                common(&["a"]),
                conflict(
                    &["ours"],
                    None,
                    &["theirs 1", "theirs 2"],
                    ("HEAD", "feature")
                ),
                common(&["b"]),
            ]
        );
    }

    #[test]
    fn parses_the_diff3_style_with_empty_sides() {
        let text = "<<<<<<< HEAD\n||||||| base\nold\n=======\nnew\n>>>>>>>\n";
        assert_eq!(
            parse_text(text, 7).unwrap(),
            [conflict(&[], Some(&["old"]), &["new"], ("HEAD", ""))]
        );
    }

    #[test]
    fn markers_of_another_size_are_text() {
        // Setext headings and longer marker lines aren't markers.
        let text = "Title\n=======\n<<<<<<<<< x\n";
        assert_eq!(
            parse_text(text, 7).unwrap(),
            [common(&["Title", "=======", "<<<<<<<<< x"])]
        );
        let text = "<<<<<<<<< ours\na\n=========\nb\n>>>>>>>>> theirs\n";
        assert_eq!(
            parse_text(text, 9).unwrap(),
            [conflict(&["a"], None, &["b"], ("ours", "theirs"))]
        );
    }

    #[test]
    fn broken_markers_are_refused() {
        assert!(parse_text("<<<<<<< a\nx\n=======\ny\n", 7).is_err());
        assert!(parse_text("<<<<<<< a\n<<<<<<< b\n", 7).is_err());
    }

    #[test]
    fn line_endings() {
        let l = split_lines("a\r\nb\r\nc");
        assert_eq!(l.lines, ["a", "b", "c"]);
        assert!(l.crlf && !l.final_newline);
        let l = split_lines("a\nb\r\n");
        assert_eq!(l.lines, ["a", "b\r"]);
        assert!(!l.crlf && l.final_newline);
        let l = split_lines("");
        assert!(l.lines.is_empty() && !l.crlf && !l.final_newline);
    }

    /// main and feature both change line 2 of `f.txt`; main is merging
    /// feature and has stopped on the conflict.
    fn merging(name: &str) -> PathBuf {
        let dir = temp_repo(name);
        commit(&dir, "f.txt", "one\ntwo\nthree\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(
            &dir,
            "f.txt",
            "one\nfeature two\nthree\n",
            "feature work",
            2_000,
        );
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.txt", "one\nmain two\nthree\n", "main work", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();
        dir
    }

    #[test]
    fn reads_and_resolves_a_conflict() {
        let dir = merging("conflict-resolve");
        let file = read(&dir, "f.txt").unwrap();
        assert!(file.in_ours && file.in_theirs);
        assert!(file.final_newline && !file.crlf);
        assert_eq!(file.reason, None);
        assert_eq!(
            file.regions.unwrap(),
            [
                common(&["one"]),
                conflict(&["main two"], None, &["feature two"], ("HEAD", "feature")),
                common(&["three"]),
            ]
        );

        // Markers left in the result are refused.
        let err = resolve(
            &dir,
            "f.txt",
            "<<<<<<< a\nx\n>>>>>>> b\n",
            &file.fingerprint,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("conflict markers"), "{err}");

        resolve(&dir, "f.txt", "one\nboth two\nthree\n", &file.fingerprint).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "one\nboth two\nthree\n"
        );
        let st = status::read(&dir).unwrap();
        assert!(st.conflicted.is_empty());
        assert_eq!(st.staged.len(), 1);
        // Resolved now, so another write is refused.
        assert!(resolve(&dir, "f.txt", "x\n", &file.fingerprint).is_err());
        assert!(read(&dir, "f.txt").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn edits_made_elsewhere_are_not_overwritten() {
        let dir = merging("conflict-stale");
        let file = read(&dir, "f.txt").unwrap();
        fs::write(dir.join("f.txt"), "edited in an editor\n").unwrap();
        let err = resolve(&dir, "f.txt", "one\n", &file.fingerprint)
            .unwrap_err()
            .to_string();
        assert!(err.contains("has changed"), "{err}");
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "edited in an editor\n"
        );
        // The editor's edit has no markers left: one common region.
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(file.regions.unwrap(), [common(&["edited in an editor"])]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn files_not_in_conflict_are_refused() {
        let dir = merging("conflict-refused");
        fs::write(dir.join("other.txt"), "x\n").unwrap();
        assert!(read(&dir, "other.txt").is_err());
        assert!(resolve(&dir, "other.txt", "y\n", &hash(b"x\n")).is_err());
        assert!(take_side(&dir, "other.txt", Side::Ours, "").is_err());
        assert!(resolve(&dir, "../f.txt", "y\n", "").is_err());
        assert_eq!(fs::read_to_string(dir.join("other.txt")).unwrap(), "x\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn taking_a_side() {
        let dir = merging("conflict-sides");
        let fp = read(&dir, "f.txt").unwrap().fingerprint;
        take_side(&dir, "f.txt", Side::Theirs, &fp).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "one\nfeature two\nthree\n"
        );
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);

        let dir = merging("conflict-sides-ours");
        let fp = read(&dir, "f.txt").unwrap().fingerprint;
        take_side(&dir, "f.txt", Side::Ours, &fp).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "one\nmain two\nthree\n"
        );
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_one_side_deleted() {
        let dir = temp_repo("conflict-deleted");
        commit(&dir, "f.txt", "one\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        git(&dir, &["rm", "-q", "f.txt"]);
        git(&dir, &["commit", "-q", "-m", "delete"]);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.txt", "changed\n", "change", 2_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();

        let file = read(&dir, "f.txt").unwrap();
        assert!(file.in_ours && !file.in_theirs);
        // Git leaves our version in place, with no markers.
        assert_eq!(file.regions.unwrap(), [common(&["changed"])]);

        take_side(&dir, "f.txt", Side::Theirs, &file.fingerprint).unwrap();
        assert!(!dir.join("f.txt").exists());
        let st = status::read(&dir).unwrap();
        assert!(st.conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn binary_files_can_only_take_a_side() {
        let dir = temp_repo("conflict-binary");
        commit(&dir, "b.bin", "base\0\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "b.bin", "feature\0\n", "feature", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "b.bin", "main\0\n", "main", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();

        let file = read(&dir, "b.bin").unwrap();
        assert_eq!(file.regions, None);
        assert_eq!(file.reason.as_deref(), Some("It's a binary file."));
        take_side(&dir, "b.bin", Side::Theirs, &file.fingerprint).unwrap();
        assert_eq!(fs::read(dir.join("b.bin")).unwrap(), b"feature\0\n");
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn crlf_markers_in_a_mostly_lf_file() {
        let text = "a\n<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> f\r\nb\nc\nd\ne\n";
        assert_eq!(
            parse_text(text, 7).unwrap(),
            [
                common(&["a"]),
                conflict(&["ours\r"], None, &["theirs\r"], ("HEAD", "f")),
                common(&["b", "c", "d", "e"]),
            ]
        );
    }

    #[test]
    fn only_a_bare_separator_splits_the_sides() {
        let text = "<<<<<<< HEAD\n======= heading\nours\n=======\ntheirs\n>>>>>>> f\n";
        assert_eq!(
            parse_text(text, 7).unwrap(),
            [conflict(
                &["======= heading", "ours"],
                None,
                &["theirs"],
                ("HEAD", "f")
            )]
        );
        // Two bare ones: which is git's can't be told.
        let text = "<<<<<<< HEAD\nTitle\n=======\nours\n=======\ntheirs\n>>>>>>> f\n";
        let err = parse_text(text, 7).unwrap_err().to_string();
        assert!(err.contains("more than one"), "{err}");
    }

    #[test]
    fn a_huge_marker_size_is_just_text() {
        assert_eq!(marker("<<<<<<<", b'<', usize::MAX), None);
        assert_eq!(parse_text("a\n", usize::MAX).unwrap(), [common(&["a"])]);
    }

    #[test]
    fn leftover_markers_in_a_result() {
        let lines = |t: &'static str| t.split('\n').collect::<Vec<_>>();
        assert!(has_markers(&lines("a\n<<<<<<< HEAD\nb"), 7));
        assert!(has_markers(&lines("a\n>>>>>>> f\nb"), 7));
        assert!(has_markers(
            &lines("<<<<<<<<< HEAD\na\n=========\nb\n>>>>>>>>> f"),
            7
        ));
        assert!(!has_markers(&lines("Title\n=======\ntext"), 7));
        assert!(!has_markers(&lines("<<<<<<<<< not a pair"), 7));
    }

    #[test]
    fn markers_of_another_length_are_left_to_an_editor() {
        let dir = merging("conflict-marker-size");
        fs::write(
            dir.join(".git/info/attributes"),
            "f.txt conflict-marker-size=9\n",
        )
        .unwrap();
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(file.regions, None);
        assert!(file.reason.unwrap().contains("conflict-marker-size"));
        // Nor can the file be saved with them in it.
        let text = fs::read_to_string(dir.join("f.txt")).unwrap();
        assert!(resolve(&dir, "f.txt", &text, &file.fingerprint).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_saved_as_it_is_keeps_its_bytes() {
        let dir = merging("conflict-as-is");
        let mixed = "one\r\ntwo\r\nthree\n";
        fs::write(dir.join("f.txt"), mixed).unwrap();
        let file = read(&dir, "f.txt").unwrap();
        assert!(file.crlf);
        resolve(&dir, "f.txt", "one\ntwo\nthree\n", &file.fingerprint).unwrap();
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), mixed);
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn taking_a_side_leaves_edits_made_elsewhere() {
        let dir = merging("conflict-take-stale");
        let file = read(&dir, "f.txt").unwrap();
        fs::write(dir.join("f.txt"), "edited in an editor\n").unwrap();
        let err = take_side(&dir, "f.txt", Side::Theirs, &file.fingerprint)
            .unwrap_err()
            .to_string();
        assert!(err.contains("has changed"), "{err}");
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "edited in an editor\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn submodule_conflicts_are_refused() {
        let dir = temp_repo("conflict-submodule");
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        let one = git(&dir, &["rev-parse", "HEAD"]).trim().to_owned();
        commit(&dir, "a.txt", "2\n", "two", 2_000);
        let two = git(&dir, &["rev-parse", "HEAD"]).trim().to_owned();
        // A submodule both sides moved to different commits.
        let info = format!("160000 {one} 2\tsub\n160000 {two} 3\tsub\n");
        let mut child = std::process::Command::new("git")
            .args(["update-index", "--index-info"])
            .current_dir(&dir)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        use std::io::Write;
        child
            .stdin
            .take()
            .unwrap()
            .write_all(info.as_bytes())
            .unwrap();
        assert!(child.wait().unwrap().success());

        let file = read(&dir, "sub").unwrap();
        assert!(file.submodule && file.regions.is_none());
        let err = take_side(&dir, "sub", Side::Theirs, &file.fingerprint)
            .unwrap_err()
            .to_string();
        assert!(err.contains("submodule"), "{err}");
        assert!(resolve(&dir, "sub", "x\n", &file.fingerprint).is_err());
        assert_eq!(status::read(&dir).unwrap().conflicted.len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_folder_out_of_the_repository_is_refused() {
        let dir = temp_repo("conflict-symlink");
        fs::create_dir_all(dir.join("d")).unwrap();
        commit(&dir, "d/f.txt", "one\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "d/f.txt", "feature\n", "feature", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "d/f.txt", "main\n", "main", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();

        let outside = temp_repo("conflict-symlink-outside");
        fs::write(outside.join("f.txt"), "secret\n").unwrap();
        fs::remove_dir_all(dir.join("d")).unwrap();
        std::os::unix::fs::symlink(&outside, dir.join("d")).unwrap();
        assert!(
            status::read(&dir)
                .unwrap()
                .conflicted
                .iter()
                .any(|e| e.path == "d/f.txt")
        );

        let err = read(&dir, "d/f.txt").unwrap_err().to_string();
        assert!(err.contains("symlink"), "{err}");
        assert!(resolve(&dir, "d/f.txt", "x\n", &hash(b"secret\n")).is_err());
        assert_eq!(
            fs::read_to_string(outside.join("f.txt")).unwrap(),
            "secret\n"
        );
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&outside);
    }
}
