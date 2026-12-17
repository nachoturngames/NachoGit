//! Resolving merge conflicts in the app: reading a conflicted file as the
//! text between git's conflict markers, writing the resolved text back and
//! staging it, or taking one side's whole file.
//!
//! The result comes from the working file, not the index stages, so a
//! conflict already half resolved in an editor shows as it is now. The stages
//! give each side's whole version, to show next to it.

use std::fs::Metadata;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use super::align::{align, bare};
use super::cli;
use super::diff;
use super::index::refuse_lossy_name;
use super::merge::{self, OperationKind};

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
    /// Whether the common ancestor has the file. If so, a side without it
    /// deleted it.
    pub in_base: bool,
    /// The path is a submodule, which can't be resolved here at all.
    pub submodule: bool,
    /// The working file split at its conflict markers. None when it can't be
    /// edited here; `reason` says why, and taking a side may still work.
    /// When a side deleted the file, that side shows the common ancestor's
    /// lines, so what the other changed stands out.
    pub regions: Option<Vec<Region>>,
    pub reason: Option<String>,
    /// Each side's version, when one of them has to be taken whole.
    pub versions: Option<Versions>,
    /// Every line ends in CRLF. Where only some do, those keep their `\r`.
    pub crlf: bool,
    /// The file ends with a line break.
    pub final_newline: bool,
    /// When the file ends in a conflict: whether each side ends with a line
    /// break, which the markers don't tell.
    pub side_newlines: Option<Newlines>,
    /// What the working path held when read; empty if nothing. Saving and
    /// taking a side check it, so edits made elsewhere meanwhile aren't
    /// overwritten.
    pub fingerprint: String,
}

/// Whether each side's version ends with a line break.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Newlines {
    pub ours: bool,
    pub theirs: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Versions {
    pub ours: Version,
    pub theirs: Version,
}

/// One side's version of a file that can't be mixed line by line.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct Version {
    /// In bytes; of the large file when it's stored with Git LFS. None when
    /// this side doesn't have the file.
    pub size: Option<u64>,
    /// The last commit on this side that changed or deleted it.
    pub changed: Option<Change>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Change {
    pub summary: String,
    /// Commit time, in seconds since the epoch.
    pub time: i64,
}

/// A run of lines that both sides agree on, one that differs between them
/// but isn't in conflict, or a conflict.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Region {
    #[serde(rename_all = "camelCase")]
    Common { lines: Vec<String> },
    /// Lines that are settled though the sides differ. `lines` is the result:
    /// the same as a side's when git merged it from there, and something else
    /// when it was edited by hand.
    #[serde(rename_all = "camelCase")]
    Merged {
        lines: Vec<String>,
        ours: Vec<String>,
        theirs: Vec<String>,
    },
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

const UNMERGED: &str =
    "It has no conflict markers, and what's in your folder is one side's version.";

const NOT_TEXT: &str = "One side's version isn't text that can be shown here.";

const IN_LFS: &str = "It's stored with Git LFS, so its lines can't be mixed here.";

/// Reads the file `path` for the conflict editor: one in conflict, or one
/// that was and has been resolved since.
pub fn read(dir: &Path, path: &str) -> Result<ConflictFile> {
    let stages = stages(dir, path)?;
    let full = inside(dir, path)?;
    let snap = snapshot(&full)?;
    let mut file = ConflictFile {
        path: path.to_owned(),
        in_ours: stages.ours.is_some(),
        in_theirs: stages.theirs.is_some(),
        in_base: stages.base.is_some(),
        submodule: stages.submodule(),
        regions: None,
        reason: None,
        versions: None,
        crlf: false,
        final_newline: false,
        side_newlines: None,
        fingerprint: snap.fingerprint.clone(),
    };
    if file.submodule {
        file.reason = Some(SUBMODULE.into());
        return Ok(file);
    }
    let sides = Sides::read(dir, &stages)?;
    match regions(dir, path, &snap, &stages, &sides) {
        Ok(text) => {
            file.crlf = text.crlf;
            file.final_newline = text.final_newline;
            file.side_newlines = text.side_newlines;
            file.regions = Some(text.regions);
        }
        Err(reason) => file.reason = Some(reason),
    }
    if file.regions.is_none() || !file.in_ours || !file.in_theirs {
        file.versions = Some(versions(dir, path, &stages, &sides)?);
    }
    Ok(file)
}

/// A working file that can be edited here.
struct Text {
    regions: Vec<Region>,
    crlf: bool,
    final_newline: bool,
    side_newlines: Option<Newlines>,
}

/// The working file split up for editing, or why it can't be.
fn regions(
    dir: &Path,
    path: &str,
    snap: &Snapshot,
    stages: &Stages,
    sides: &Sides,
) -> std::result::Result<Text, String> {
    let Some(meta) = &snap.meta else {
        return Err(missing_reason(
            stages.ours.is_some(),
            stages.theirs.is_some(),
        ));
    };
    if !meta.is_file() {
        return Err("It isn't a regular file, so it can't be edited here.".into());
    }
    // The markers would be among a pointer's lines, not the file's own.
    if sides.ours.lfs_size().is_some() || sides.theirs.lfs_size().is_some() {
        return Err(IN_LFS.into());
    }
    let Some(bytes) = &snap.bytes else {
        return Err("It's too large to edit here.".into());
    };
    if is_binary(bytes) {
        return Err("It's a binary file.".into());
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Err("It isn't UTF-8 text.".into());
    };
    let Lines {
        lines,
        crlf,
        final_newline,
    } = split_lines(text);
    let size = marker_size(dir, path).map_err(|e| format!("{e:#}"))?;
    if stray_conflict(&lines, size) {
        return Err(
            "Its conflict markers aren't the length git's conflict-marker-size \
             setting gives this file, so it can't be split up here."
                .into(),
        );
    }
    let regions = parse(&lines, size).map_err(|e| format!("{e}."))?;
    // A side without the file shows the version it started from.
    let shown = |blob| match blob {
        &Blob::Missing => sides.base.lines(),
        there => there.lines(),
    };
    let regions = match (shown(&sides.ours), shown(&sides.theirs)) {
        (Some(ours), Some(theirs)) => {
            // Without markers, as when an attribute tells git not to merge
            // the file, saving it would drop the other side unseen.
            let same =
                |a: &[&str], b: &[&str]| a.iter().map(|l| bare(l)).eq(b.iter().map(|l| bare(l)));
            let unmerged = !stages.resolved
                && matches!((&sides.ours, &sides.theirs), (Blob::Text(a), Blob::Text(b)) if a != b)
                && (same(&lines, &ours) || same(&lines, &theirs));
            if unmerged {
                return Err(UNMERGED.into());
            }
            align(regions, &ours, &theirs)
        }
        _ if stages.ours.is_some() && stages.theirs.is_some() => return Err(NOT_TEXT.into()),
        // A file without a common ancestor that only one side has: nothing to
        // line up.
        _ => regions,
    };
    // Git ends its markers with a line break whether or not the sides do.
    let side_newlines = match (regions.last(), &sides.ours, &sides.theirs) {
        (Some(Region::Conflict { .. }), Blob::Text(ours), Blob::Text(theirs)) => Some(Newlines {
            ours: ours.ends_with('\n'),
            theirs: theirs.ends_with('\n'),
        }),
        _ => None,
    };
    Ok(Text {
        regions,
        crlf,
        final_newline,
        side_newlines,
    })
}

/// A file's content at one of its conflict stages.
enum Blob {
    Missing,
    /// Too large to read, with its size.
    Large(u64),
    Binary(u64),
    Text(String),
}

impl Blob {
    fn read(dir: &Path, stage: Option<&Stage>) -> Result<Self> {
        let Some(Stage { id, .. }) = stage else {
            return Ok(Self::Missing);
        };
        let size = cli::read(dir, &["cat-file", "-s", id])?;
        let size = String::from_utf8_lossy(&size).trim().parse()?;
        if size > MAX_EDIT_BYTES {
            return Ok(Self::Large(size));
        }
        let bytes = cli::read(dir, &["cat-file", "blob", id])?;
        if is_binary(&bytes) {
            return Ok(Self::Binary(size));
        }
        Ok(String::from_utf8(bytes).map_or(Self::Binary(size), Self::Text))
    }

    fn lines(&self) -> Option<Vec<&str>> {
        match self {
            Self::Text(text) => Some(split_lines(text).lines),
            _ => None,
        }
    }

    /// The size of the large file this is a Git LFS pointer to, if it is one.
    fn lfs_size(&self) -> Option<u64> {
        // A pointer is never longer than this.
        let Self::Text(text) = self else { return None };
        if text.len() > 1024 {
            return None;
        }
        diff::lfs_pointer(&split_lines(text).lines).map(|object| object.size)
    }

    fn size(&self) -> Option<u64> {
        match self {
            Self::Missing => None,
            Self::Large(size) | Self::Binary(size) => Some(*size),
            Self::Text(text) => self.lfs_size().or(Some(text.len() as u64)),
        }
    }
}

struct Sides {
    ours: Blob,
    base: Blob,
    theirs: Blob,
}

impl Sides {
    fn read(dir: &Path, stages: &Stages) -> Result<Self> {
        Ok(Self {
            ours: Blob::read(dir, stages.ours.as_ref())?,
            base: Blob::read(dir, stages.base.as_ref())?,
            theirs: Blob::read(dir, stages.theirs.as_ref())?,
        })
    }
}

/// What there is to say about each side's version without showing its lines.
fn versions(dir: &Path, path: &str, stages: &Stages, sides: &Sides) -> Result<Versions> {
    let incoming = merge::in_progress(dir)?.and_then(|op| {
        let commit = op.commit?;
        // Reverting goes back to how things were before the commit.
        Some(match op.kind {
            OperationKind::Revert => format!("{commit}^"),
            _ => commit,
        })
    });
    let version = |stage: &Option<Stage>, blob: &Blob, rev: Option<&str>| Version {
        size: stage.as_ref().and(blob.size()),
        changed: rev.and_then(|rev| last_change(dir, path, rev)),
    };
    Ok(Versions {
        ours: version(&stages.ours, &sides.ours, Some("HEAD")),
        theirs: version(&stages.theirs, &sides.theirs, incoming.as_deref()),
    })
}

/// The last commit up to `rev` that changed or deleted `path`. None if there
/// isn't one, as for a file renamed on that side.
fn last_change(dir: &Path, path: &str, rev: &str) -> Option<Change> {
    let args = ["log", "-1", "--format=%ct%x00%s", rev, "--", path];
    let out = cli::read(dir, &args).ok()?;
    let text = String::from_utf8_lossy(&out);
    let (time, summary) = text.trim_end().split_once('\0')?;
    Some(Change {
        summary: summary.to_owned(),
        time: time.parse().ok()?,
    })
}

fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8000)].contains(&0)
}

/// Writes `text` as the resolved content of `path`, line breaks and all, and
/// stages it, if the file is still as it was read (`fingerprint`). Returns
/// its new fingerprint, for saving it again.
pub fn resolve(dir: &Path, path: &str, text: &str, fingerprint: &str) -> Result<String> {
    refuse_lossy_name(path)?;
    if stages(dir, path)?.submodule() {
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
    // Writing it anew would lose its permissions; taking a side brings it back.
    if snap.meta.is_none() {
        bail!("{path} isn't in the folder anymore. Take one side's version instead.");
    }
    if snap.bytes.as_deref() != Some(text.as_bytes()) {
        std::fs::write(&full, text)?;
    }
    // Taken before staging, so an edit made meanwhile shows as a change.
    let saved = if text.len() as u64 <= MAX_EDIT_BYTES {
        hash(text.as_bytes())
    } else {
        snapshot(&full)?.fingerprint
    };
    cli::write(dir, &["add", "--", path], None)?;
    Ok(saved)
}

/// Resolves `path` by taking one side's version whole, and stages it, if the
/// working path is still as it was read (`fingerprint`). If that side
/// deleted the file, it is deleted. Returns its new fingerprint.
pub fn take_side(dir: &Path, path: &str, side: Side, fingerprint: &str) -> Result<String> {
    refuse_lossy_name(path)?;
    let stages = stages(dir, path)?;
    if stages.submodule() {
        bail!("{path}: {SUBMODULE}");
    }
    let full = inside(dir, path)?;
    if snapshot(&full)?.fingerprint != fingerprint {
        bail!(
            "{path} has changed since NachoGit read it, perhaps in another editor. \
             Look it over again, then choose."
        );
    }
    let (present, flag) = match side {
        Side::Ours => (stages.ours.is_some(), "--ours"),
        Side::Theirs => (stages.theirs.is_some(), "--theirs"),
    };
    let take = || {
        if !present {
            cli::write(dir, &["rm", "-q", "--", path], None)?;
            return Ok(snapshot(&full)?.fingerprint);
        }
        cli::write(dir, &["checkout", flag, "--", path], None)?;
        // Taken before staging, so an edit made meanwhile shows as a change.
        let saved = snapshot(&full)?.fingerprint;
        cli::write(dir, &["add", "--", path], None)?;
        Ok(saved)
    };
    if !stages.resolved {
        return take();
    }
    let staged = cli::read(dir, &["ls-files", "-s", "-z", "--", path])?;
    reopen(dir, path, &stages)?;
    take().inspect_err(|_| {
        // Still resolved the way it was.
        let mut info = removal(path, &stages).into_bytes();
        info.extend(staged);
        let _ = cli::write(dir, &["update-index", "-z", "--index-info"], Some(&info));
    })
}

/// The line for `git update-index --index-info` that takes `path` out.
fn removal(path: &str, stages: &Stages) -> String {
    let id = [&stages.base, &stages.ours, &stages.theirs]
        .into_iter()
        .flatten()
        .next()
        .map_or(40, |stage| stage.id.len());
    format!("0 {}\t{path}\0", "0".repeat(id))
}

/// Puts a resolved file's conflict stages back in the index. The working
/// file stays as it is.
fn reopen(dir: &Path, path: &str, stages: &Stages) -> Result<()> {
    let all = [(1, &stages.base), (2, &stages.ours), (3, &stages.theirs)];
    let present = || all.iter().filter_map(|(n, s)| s.as_ref().map(|s| (n, s)));
    if present().next().is_none() {
        bail!("{path} isn't in conflict anymore. Refresh and try again.");
    }
    let mut info = removal(path, stages);
    for (n, Stage { mode, id }) in present() {
        info.push_str(&format!("{mode} {id} {n}\t{path}\0"));
    }
    cli::write(
        dir,
        &["update-index", "-z", "--index-info"],
        Some(info.as_bytes()),
    )?;
    Ok(())
}

/// The working path of `path`, refused if a folder on the way is a symlink
/// that leads out of the repository.
pub(super) fn inside(dir: &Path, path: &str) -> Result<PathBuf> {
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

/// A file's entries in the index's conflict stages: the common ancestor's at
/// stage 1, ours at 2 and theirs at 3, leaving out a side without the file.
struct Stages {
    base: Option<Stage>,
    ours: Option<Stage>,
    theirs: Option<Stage>,
    /// Resolved and staged since; git still knows what the stages were.
    resolved: bool,
}

struct Stage {
    mode: String,
    id: String,
}

impl Stages {
    /// A stage is a submodule's commit (a gitlink) rather than a file.
    fn submodule(&self) -> bool {
        [&self.base, &self.ours, &self.theirs]
            .into_iter()
            .flatten()
            .any(|s| s.mode == "160000")
    }
}

/// The conflict stages of `path`, which must be in conflict, or resolved
/// during the operation in progress.
fn stages(dir: &Path, path: &str) -> Result<Stages> {
    for (flag, resolved) in [("-u", false), ("--resolve-undo", true)] {
        let out = cli::read(dir, &["ls-files", flag, "-z", "--", path])?;
        let text = String::from_utf8_lossy(&out);
        let mut found = Stages {
            base: None,
            ours: None,
            theirs: None,
            resolved,
        };
        let mut any = false;
        // Each entry is `<mode> <object> <stage>\t<path>`.
        for (info, entry_path) in text.split('\0').filter_map(|e| e.split_once('\t')) {
            let parts: Vec<&str> = info.split(' ').collect();
            let &[mode, id, stage] = parts.as_slice() else {
                continue;
            };
            let slot = match stage {
                "1" => &mut found.base,
                "2" => &mut found.ours,
                "3" => &mut found.theirs,
                _ => continue,
            };
            if entry_path == path {
                *slot = Some(Stage {
                    mode: mode.to_owned(),
                    id: id.to_owned(),
                });
                any = true;
            }
        }
        if any {
            return Ok(found);
        }
    }
    bail!("{path} isn't in conflict anymore. Refresh and try again.")
}

/// The contents each side has of `path`, ours then theirs, by object id.
pub(super) fn blobs(dir: &Path, path: &str) -> Result<(Option<String>, Option<String>)> {
    let Stages { ours, theirs, .. } = stages(dir, path)?;
    Ok((ours.map(|s| s.id), theirs.map(|s| s.id)))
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

/// Splits text into lines without their line breaks. CRLF counts when every
/// line ends with it; otherwise lines that end with it keep their `\r`.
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
    let crlf = breaks > 0 && crlf_breaks == breaks;
    if crlf {
        for (i, line) in lines.iter_mut().enumerate() {
            if i < breaks {
                *line = bare(line);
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
pub(super) fn parse(lines: &[&str], size: usize) -> Result<Vec<Region>> {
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
    use crate::git::status;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;
    use std::path::PathBuf;

    fn common(lines: &[&str]) -> Region {
        Region::Common {
            lines: lines.iter().map(|&l| l.to_owned()).collect(),
        }
    }

    fn merged(lines: &[&str], ours: &[&str], theirs: &[&str]) -> Region {
        let own = |l: &[&str]| l.iter().map(|&s| s.to_owned()).collect();
        Region::Merged {
            lines: own(lines),
            ours: own(ours),
            theirs: own(theirs),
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
        // Resolved now, so the fingerprint from before is out of date.
        assert!(resolve(&dir, "f.txt", "x\n", &file.fingerprint).is_err());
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
        // The editor's edit has no markers left, and is neither side's.
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(
            file.regions.unwrap(),
            [merged(
                &["edited in an editor"],
                &["one", "main two", "three"],
                &["one", "feature two", "three"]
            )]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_resolved_file_can_be_resolved_again() {
        let dir = merging("conflict-again");
        let file = read(&dir, "f.txt").unwrap();
        let first = resolve(&dir, "f.txt", "one\nfirst\nthree\n", &file.fingerprint).unwrap();

        // Shown as it was saved, next to both sides.
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(file.fingerprint, first);
        assert_eq!(
            file.regions.unwrap(),
            [
                common(&["one"]),
                merged(&["first"], &["main two"], &["feature two"]),
                common(&["three"]),
            ]
        );
        let second = resolve(&dir, "f.txt", "one\nsecond\nthree\n", &first).unwrap();
        assert_eq!(git(&dir, &["show", ":f.txt"]), "one\nsecond\nthree");

        // A whole side can still be taken, twice even.
        let third = take_side(&dir, "f.txt", Side::Theirs, &second).unwrap();
        assert_eq!(git(&dir, &["show", ":f.txt"]), "one\nfeature two\nthree");
        take_side(&dir, "f.txt", Side::Ours, &third).unwrap();
        assert_eq!(git(&dir, &["show", ":f.txt"]), "one\nmain two\nthree");
        let st = status::read(&dir).unwrap();
        assert!(st.conflicted.is_empty() && st.unstaged.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// main and feature each change `f.txt` from a base of `base`; main is
    /// merging feature.
    fn merging_with(name: &str, base: &str, ours: &str, theirs: &str, attributes: &str) -> PathBuf {
        let dir = temp_repo(name);
        fs::write(dir.join(".git/info/attributes"), attributes).unwrap();
        commit(&dir, "f.txt", base, "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "f.txt", theirs, "feature", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.txt", ours, "main", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();
        dir
    }

    #[test]
    fn a_file_git_left_unmerged_is_taken_whole() {
        let dir = merging_with("conflict-unmerged", "a\n", "b\n", "c\n", "f.txt -merge\n");
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(file.regions, None);
        assert_eq!(file.reason.as_deref(), Some(UNMERGED));
        let fp = take_side(&dir, "f.txt", Side::Theirs, &file.fingerprint).unwrap();
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), "c\n");
        assert_eq!(read(&dir, "f.txt").unwrap().fingerprint, fp);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_git_left_unmerged_can_differ_only_at_its_end() {
        let dir = merging_with("conflict-unmerged-end", "a\n", "b\n", "b", "f.txt -merge\n");
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(file.reason.as_deref(), Some(UNMERGED));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_text_file_against_a_binary_one_is_taken_whole() {
        let dir = merging_with("conflict-half-binary", "a\n", "b\n", "c\0\n", "");
        let file = read(&dir, "f.txt").unwrap();
        assert_eq!(file.reason.as_deref(), Some(NOT_TEXT));
        assert!(file.versions.is_some());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    #[cfg(unix)]
    fn a_resolution_stays_staged_when_taking_a_side_fails() {
        let dir = merging("conflict-take-fails");
        let file = read(&dir, "f.txt").unwrap();
        let fp = resolve(&dir, "f.txt", "mine\n", &file.fingerprint).unwrap();
        // Writing the other side out fails.
        fs::write(dir.join(".git/info/attributes"), "f.txt filter=broken\n").unwrap();
        git(&dir, &["config", "filter.broken.smudge", "false"]);
        git(&dir, &["config", "filter.broken.required", "true"]);
        assert!(take_side(&dir, "f.txt", Side::Theirs, &fp).is_err());
        assert_eq!(git(&dir, &["show", ":0:f.txt"]), "mine");
        // And it can still be taken once that's put right.
        fs::write(dir.join(".git/info/attributes"), "").unwrap();
        let fp = read(&dir, "f.txt").unwrap().fingerprint;
        take_side(&dir, "f.txt", Side::Theirs, &fp).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("f.txt")).unwrap(),
            "one\nfeature two\nthree\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mixed_line_endings_stay_with_their_lines() {
        let (ours, theirs) = ("a\nours\n", "a\r\ntheirs\r\nmore\r\n");
        let dir = merging_with("conflict-mixed", "a\n", ours, theirs, "");
        let file = read(&dir, "f.txt").unwrap();
        assert!(!file.crlf);
        let Some([Region::Conflict { theirs: t, .. }]) = file.regions.as_deref() else {
            panic!("one conflict: {:?}", file.regions);
        };
        assert_eq!(t.last().map(String::as_str), Some("more\r"));
        // One side, then the other after all.
        let fp = resolve(&dir, "f.txt", theirs, &file.fingerprint).unwrap();
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), theirs);
        resolve(&dir, "f.txt", ours, &fp).unwrap();
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), ours);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn says_how_each_side_ends_when_the_file_ends_in_a_conflict() {
        let dir = merging_with("conflict-ends", "a", "b", "c\n", "");
        let file = read(&dir, "f.txt").unwrap();
        let newlines = file.side_newlines.unwrap();
        assert!(!newlines.ours && newlines.theirs);
        let _ = fs::remove_dir_all(&dir);
        let dir = merging("conflict-ends-agreed");
        assert_eq!(read(&dir, "f.txt").unwrap().side_newlines, None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_gone_from_the_folder_isnt_written_anew() {
        let dir = merging("conflict-gone");
        fs::remove_file(dir.join("f.txt")).unwrap();
        let fp = read(&dir, "f.txt").unwrap().fingerprint;
        assert!(resolve(&dir, "f.txt", "x\n", &fp).is_err());
        assert!(!dir.join("f.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_deleted_file_can_be_brought_back() {
        let dir = temp_repo("conflict-undelete");
        commit(&dir, "f.txt", "one\n", "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        git(&dir, &["rm", "-q", "f.txt"]);
        git(&dir, &["commit", "-q", "-m", "delete"]);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.txt", "changed\n", "change", 2_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();

        let fp = read(&dir, "f.txt").unwrap().fingerprint;
        let gone = take_side(&dir, "f.txt", Side::Theirs, &fp).unwrap();
        assert!(!dir.join("f.txt").exists());
        take_side(&dir, "f.txt", Side::Ours, &gone).unwrap();
        assert_eq!(fs::read_to_string(dir.join("f.txt")).unwrap(), "changed\n");
        assert!(status::read(&dir).unwrap().conflicted.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shows_both_whole_files_in_a_crlf_conflict() {
        let dir = temp_repo("conflict-whole-crlf");
        let text = |a: &str, b: &str, c: &str| {
            format!("top\r\n{a}\r\nmid 1\r\nmid 2\r\n{b}\r\nmid 3\r\nmid 4\r\n{c}\r\n")
        };
        commit(&dir, "f.txt", &text("a", "b", "c"), "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(
            &dir,
            "f.txt",
            &text("a", "b theirs", "c theirs"),
            "feature",
            2_000,
        );
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.txt", &text("a ours", "b ours", "c"), "main", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();
        let file = read(&dir, "f.txt").unwrap();
        assert!(file.crlf);
        assert_eq!(
            file.regions.unwrap(),
            [
                common(&["top"]),
                merged(&["a ours"], &["a ours"], &["a"]),
                common(&["mid 1", "mid 2"]),
                conflict(&["b ours"], None, &["b theirs"], ("HEAD", "feature")),
                common(&["mid 3", "mid 4"]),
                merged(&["c theirs"], &["c"], &["c theirs"]),
            ]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn large_files_in_lfs_are_taken_whole() {
        let pointer = |c: &str, size: u32| {
            format!(
                "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {size}\n",
                c.repeat(64)
            )
        };
        let dir = temp_repo("conflict-lfs");
        commit(&dir, "f.psd", &pointer("a", 1), "base", 1_000);
        git(&dir, &["switch", "-q", "-c", "feature"]);
        commit(&dir, "f.psd", &pointer("b", 2_000_000), "feature", 2_000);
        git(&dir, &["switch", "-q", "main"]);
        commit(&dir, "f.psd", &pointer("c", 3_000_000), "main", 3_000);
        let _ = crate::git::merge::merge(&dir, "refs/heads/feature", "main", false).unwrap();
        let file = read(&dir, "f.psd").unwrap();
        assert_eq!(file.regions, None);
        assert!(file.reason.unwrap().contains("Git LFS"));
        let versions = file.versions.unwrap();
        assert_eq!(versions.ours.size, Some(3_000_000));
        assert_eq!(versions.theirs.size, Some(2_000_000));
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
        // Git leaves our version in place, with no markers. The side that
        // deleted it shows what it started from.
        assert!(file.in_base);
        assert_eq!(
            file.regions.unwrap(),
            [merged(&["changed"], &["changed"], &["one"])]
        );
        let versions = file.versions.unwrap();
        assert_eq!(versions.ours.size, Some(8));
        assert_eq!(versions.ours.changed.unwrap().summary, "change");
        assert_eq!(versions.theirs.size, None);
        assert_eq!(versions.theirs.changed.unwrap().summary, "delete");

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
        let versions = file.versions.unwrap();
        assert_eq!(versions.ours.size, Some(6));
        let theirs = versions.theirs.changed.unwrap();
        assert_eq!((theirs.summary.as_str(), theirs.time), ("feature", 2_000));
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
        assert!(!file.crlf);
        resolve(&dir, "f.txt", mixed, &file.fingerprint).unwrap();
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
