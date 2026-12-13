//! Resolving merge conflicts in the app: reading a conflicted file as the
//! text between git's conflict markers, writing the resolved text back and
//! staging it, or taking one side's whole file.
//!
//! The working file is what gets read, not the index stages, so a conflict
//! already half resolved in an editor shows as it is now.

use std::path::Path;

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
    /// The working file split at its conflict markers. None when it can't be
    /// edited here; `reason` says why, and taking a side still works.
    pub regions: Option<Vec<Region>>,
    pub reason: Option<String>,
    /// The file's lines end in CRLF; writing it back keeps them so.
    pub crlf: bool,
    /// The file ends with a line break.
    pub final_newline: bool,
    /// Hash of the working file as read; empty if there is none. Writing
    /// checks it, so edits made elsewhere meanwhile aren't overwritten.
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

/// Reads the conflicted file `path` for the conflict editor.
pub fn read(dir: &Path, path: &str) -> Result<ConflictFile> {
    require_conflicted(dir, path)?;
    let (in_ours, in_theirs) = sides(dir, path)?;
    let mut file = ConflictFile {
        path: path.to_owned(),
        in_ours,
        in_theirs,
        regions: None,
        reason: None,
        crlf: false,
        final_newline: false,
        fingerprint: String::new(),
    };
    let full = dir.join(path);
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(meta) => meta,
        Err(_) => {
            file.reason = Some(missing_reason(in_ours, in_theirs));
            return Ok(file);
        }
    };
    if !meta.is_file() {
        file.reason = Some("It isn't a regular file, so it can't be edited here.".into());
        return Ok(file);
    }
    if meta.len() > MAX_EDIT_BYTES {
        file.reason = Some("It's too large to edit here.".into());
        return Ok(file);
    }
    let bytes = std::fs::read(&full)?;
    file.fingerprint = hash(&bytes);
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
    match parse(&lines.lines, marker_size(dir, path)?) {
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
    let full = dir.join(path);
    let meta = std::fs::symlink_metadata(&full).ok();
    if meta.as_ref().is_some_and(|m| !m.is_file()) {
        bail!("{path} isn't a regular file, so NachoGit won't write to it");
    }
    let bytes = if meta.is_some() {
        Some(std::fs::read(&full)?)
    } else {
        None
    };
    if bytes.as_deref().map_or_else(String::new, hash) != fingerprint {
        bail!(
            "{path} has changed since NachoGit read it, perhaps in another editor. \
             Look over the conflict again, then save."
        );
    }
    let size = marker_size(dir, path)?;
    let lines: Vec<&str> = text.split('\n').collect();
    if has_markers(&lines, size) {
        bail!(
            "The result still has conflict markers (<<<<<<< and >>>>>>>). \
             Remove them, then save."
        );
    }
    let crlf = bytes.is_some_and(|b| split_lines(&String::from_utf8_lossy(&b)).crlf);
    let out = if crlf {
        text.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        text.to_owned()
    };
    std::fs::write(&full, out)?;
    cli::write(dir, &["add", "--", path], None)?;
    Ok(())
}

/// Resolves the conflicted file `path` by taking one side's version whole,
/// and stages it. If that side deleted the file, it is deleted.
pub fn take_side(dir: &Path, path: &str, side: Side) -> Result<()> {
    refuse_lossy_name(path)?;
    require_conflicted(dir, path)?;
    let (in_ours, in_theirs) = sides(dir, path)?;
    let present = match side {
        Side::Ours => in_ours,
        Side::Theirs => in_theirs,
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

/// Which sides have the file: the index holds our version at stage 2 and
/// theirs at stage 3, and leaves out a side that deleted it.
fn sides(dir: &Path, path: &str) -> Result<(bool, bool)> {
    let out = cli::read(dir, &["ls-files", "-u", "-z", "--", path])?;
    let text = String::from_utf8_lossy(&out);
    let stage = |n: &str| {
        text.split('\0').any(|entry| {
            entry
                .split_once('\t')
                .is_some_and(|(info, p)| p == path && info.rsplit(' ').next() == Some(n))
        })
    };
    Ok((stage("2"), stage("3")))
}

fn missing_reason(in_ours: bool, in_theirs: bool) -> String {
    match (in_ours, in_theirs) {
        (false, true) => "Our side deleted this file and theirs changed it.".into(),
        (true, false) => "Their side deleted this file and ours changed it.".into(),
        _ => "The file isn't in the working folder.".into(),
    }
}

/// The length of this file's conflict markers, which the
/// `conflict-marker-size` attribute can change.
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
        .and_then(|v| v.parse().ok())
        .filter(|&n| n > 0)
        .unwrap_or(DEFAULT_MARKER_SIZE))
}

struct Lines<'a> {
    lines: Vec<&'a str>,
    crlf: bool,
    final_newline: bool,
}

/// Splits text into lines without their line breaks. CRLF counts when most
/// lines end with it.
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
/// of the line or by a space.
fn marker(line: &str, c: char, size: usize) -> Option<&str> {
    let rest = line.strip_prefix(&c.to_string().repeat(size))?;
    if rest.is_empty() {
        Some("")
    } else {
        rest.strip_prefix(' ')
    }
}

fn has_markers(lines: &[&str], size: usize) -> bool {
    let any = |c| lines.iter().any(|l| marker(l, c, size).is_some());
    any('<') && any('>')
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
            if let Some(label) = marker(line, '<', size) {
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
        if marker(line, '<', size).is_some() {
            bail!("Its conflict markers are out of order");
        }
        match c.part {
            Part::Ours | Part::Base if marker(line, '=', size).is_some() => c.part = Part::Theirs,
            Part::Ours if marker(line, '|', size).is_some() => {
                c.base = Some(Vec::new());
                c.part = Part::Base;
            }
            Part::Ours => c.ours.push(line.to_owned()),
            Part::Base => c.base.get_or_insert_with(Vec::new).push(line.to_owned()),
            Part::Theirs => match marker(line, '>', size) {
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
        assert!(take_side(&dir, "other.txt", Side::Ours).is_err());
        assert!(resolve(&dir, "../f.txt", "y\n", "").is_err());
        assert_eq!(fs::read_to_string(dir.join("other.txt")).unwrap(), "x\n");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn taking_a_side() {
        let dir = merging("conflict-sides");
        take_side(&dir, "f.txt", Side::Theirs).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "one\nfeature two\nthree\n"
        );
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);

        let dir = merging("conflict-sides-ours");
        take_side(&dir, "f.txt", Side::Ours).unwrap();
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

        take_side(&dir, "f.txt", Side::Theirs).unwrap();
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
        take_side(&dir, "b.bin", Side::Theirs).unwrap();
        assert_eq!(fs::read(dir.join("b.bin")).unwrap(), b"feature\0\n");
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
