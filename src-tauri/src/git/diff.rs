//! File diffs, and building partial patches from them for hunk and line staging.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::cli::{self, Access};

/// Diffs longer than this are cut off; the UI says so.
const MAX_LINES: usize = 20_000;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub binary: bool,
    /// Whether hunks or single lines of this diff can be staged or unstaged.
    /// False for binary, non-UTF-8, added, deleted and renamed files, which
    /// can only be staged as a whole.
    pub line_ops: bool,
    /// The diff was longer than the display limit and was cut short.
    pub truncated: bool,
    /// The file is in an unresolved merge conflict. Its hunks, if any, come
    /// from git's combined diff of the working file against both sides.
    pub conflict: bool,
    /// The file mode changed, e.g. it became executable. Hunk and line
    /// operations leave this out; staging the whole file includes it.
    pub mode_change: Option<ModeChange>,
    /// Set when the path is a submodule: the commits it moved between.
    pub submodule: Option<SubmoduleChange>,
    /// Set when either side is a Git LFS pointer: the large file it stands
    /// for on each side (None where that side isn't a pointer, or is absent).
    pub lfs: Option<LfsChange>,
    pub hunks: Vec<Hunk>,
    /// Git's file header (`diff --git` … `+++`), reused verbatim in patches.
    #[serde(skip)]
    header: Vec<String>,
}

/// A submodule's change: the commit recorded before and after. None on one
/// side means it was added or removed.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleChange {
    pub old: Option<String>,
    pub new: Option<String>,
    /// The working folder's side has changed or untracked files inside it.
    pub dirty: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LfsChange {
    pub old: Option<LfsObject>,
    pub new: Option<LfsObject>,
}

/// The large file an LFS pointer stands for.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LfsObject {
    /// SHA-256 of the file's content, in hex.
    pub oid: String,
    /// Size in bytes.
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModeChange {
    pub old: String,
    pub new: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// Fingerprint of the header and every line. Identifies the hunk when
    /// staging it, so a selection made on content that has since changed is
    /// rejected rather than applied to lines the user never saw.
    pub id: String,
    /// The full `@@ … @@` line.
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: LineKind,
    pub text: String,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    /// Git's "\ No newline at end of file" follows this line.
    pub no_newline: bool,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LineKind {
    Context,
    Add,
    Del,
}

/// Which diff of a file to show.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum DiffSource {
    /// Index against HEAD.
    Staged,
    /// Working tree against the index.
    Unstaged,
    /// A new file not yet known to git.
    Untracked,
}

/// One hunk to stage or unstage: the [`Hunk::id`] it was shown with, and
/// indices into its lines (None takes the whole hunk).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HunkPick {
    pub id: String,
    pub lines: Option<Vec<usize>>,
}

/// Explicit prefixes override `diff.noprefix` and `diff.mnemonicPrefix`, so
/// patches built from this output strip to the right paths in `git apply`.
const DIFF_FLAGS: &[&str] = &[
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    // A submodule as `Subproject commit` lines, whatever `diff.submodule` says.
    "--submodule=short",
    "-U3",
];

/// Leaves out changes in whitespace alone. What's left isn't a patch that
/// applies, so it's only for looking at.
const IGNORE_SPACE: &str = "--ignore-all-space";

/// Diff of one file in the working tree or index.
pub fn working_file(
    dir: &Path,
    path: &str,
    old_path: Option<&str>,
    source: DiffSource,
) -> Result<FileDiff> {
    working_file_with(dir, path, old_path, source, false)
}

/// [`working_file`], without changes in whitespace alone if `ignore_space`.
pub fn working_file_with(
    dir: &Path,
    path: &str,
    old_path: Option<&str>,
    source: DiffSource,
    ignore_space: bool,
) -> Result<FileDiff> {
    let mut args: Vec<&str> = DIFF_FLAGS.to_vec();
    if ignore_space {
        args.push(IGNORE_SPACE);
    }
    let mut ok_codes: &[i32] = &[];
    match source {
        DiffSource::Staged => args.extend(["--cached", "-M", "--"]),
        DiffSource::Unstaged => args.push("--"),
        DiffSource::Untracked => {
            // `--no-index` exits with 1 when the files differ, which they always do.
            args.extend(["--no-index", "--", "/dev/null"]);
            ok_codes = &[1];
        }
    }
    if let Some(old) = old_path {
        args.push(old);
    }
    args.push(path);
    let out = cli::run(dir, Access::Read, &args, None, ok_codes)?;
    let mut diff = parse(path, &out);
    diff.line_ops &= !ignore_space;
    Ok(diff)
}

/// Diff of one file between two commits, for looking at only.
pub fn range_file(
    dir: &Path,
    from: &str,
    to: &str,
    path: &str,
    old_path: Option<&str>,
    ignore_space: bool,
) -> Result<FileDiff> {
    let mut args: Vec<&str> = DIFF_FLAGS.to_vec();
    if ignore_space {
        args.push(IGNORE_SPACE);
    }
    args.extend(["-M", "--end-of-options", from, to, "--"]);
    args.extend(old_path);
    args.push(path);
    let out = cli::read(dir, &args)?;
    let mut diff = parse(path, renamed_section(&out, path, old_path));
    diff.line_ops = false;
    Ok(diff)
}

/// The part of a diff that's the rename of `old_path` to `path`. Asking for
/// both names also gets the files of a folder that took the old one.
fn renamed_section<'a>(raw: &'a [u8], path: &str, old_path: Option<&str>) -> &'a [u8] {
    let Some(old) = old_path.filter(|old| *old != path) else {
        return raw;
    };
    const START: &[u8] = b"\ndiff --git ";
    let mut starts = vec![0];
    starts.extend((0..raw.len()).filter(|&i| raw[i..].starts_with(START)));
    starts.push(raw.len());
    let from = format!("\nrename from {}\n", quoted(old));
    starts
        .windows(2)
        .map(|part| &raw[part[0]..part[1]])
        .find(|part| part.windows(from.len()).any(|w| w == from.as_bytes()))
        .unwrap_or(raw)
}

/// A path as git writes it in a diff's header: in quotes, with escapes, if it
/// has characters that could be taken for something else.
fn quoted(path: &str) -> String {
    let odd = |c: char| c.is_ascii_control() || matches!(c, '"' | '\\');
    if !path.contains(odd) {
        return path.to_owned();
    }
    let mut text = String::from('"');
    for c in path.chars() {
        match c {
            '"' | '\\' => text.extend(['\\', c]),
            '\x07' => text.push_str("\\a"),
            '\x08' => text.push_str("\\b"),
            '\t' => text.push_str("\\t"),
            '\n' => text.push_str("\\n"),
            '\x0b' => text.push_str("\\v"),
            '\x0c' => text.push_str("\\f"),
            '\r' => text.push_str("\\r"),
            c if c.is_ascii_control() => text.push_str(&format!("\\{:03o}", u32::from(c))),
            c => text.push(c),
        }
    }
    text.push('"');
    text
}

/// Diff of one file in a commit, against its first parent.
pub fn commit_file(
    dir: &Path,
    id: &str,
    path: &str,
    old_path: Option<&str>,
    ignore_space: bool,
) -> Result<FileDiff> {
    let mut paths = vec![path];
    paths.extend(old_path);
    // `git show` handles root commits; `--first-parent` picks the same
    // comparison as the details panel for merges. `-m` makes merges show a diff.
    let mut args = vec![
        "show",
        "--format=",
        "--no-ext-diff",
        "--no-textconv",
        "-U3",
        // As in the working folder's diffs, so a submodule's commits read the
        // same whatever diff.submodule says.
        "--submodule=short",
        "-M",
        "-m",
        "--first-parent",
    ];
    if ignore_space {
        args.push(IGNORE_SPACE);
    }
    args.extend([id, "--"]);
    args.extend(paths);
    let out = cli::read(dir, &args)?;
    Ok(parse(path, renamed_section(&out, path, old_path)))
}

/// Parses git's unified diff output for a single file.
pub fn parse(path: &str, raw: &[u8]) -> FileDiff {
    let utf8 = std::str::from_utf8(raw).is_ok();
    let text = String::from_utf8_lossy(raw);

    let mut diff = FileDiff {
        path: path.to_owned(),
        binary: false,
        line_ops: utf8,
        truncated: false,
        conflict: false,
        mode_change: None,
        submodule: None,
        lfs: None,
        hunks: Vec::new(),
        header: Vec::new(),
    };
    let mut gitlink = false;
    let mut in_header = true;
    let mut old_no = 0;
    let mut new_no = 0;
    let mut total = 0usize;
    // Number of sign columns per line: 1, or one per parent in a combined diff.
    let mut signs = 1usize;
    let mut old_mode = None;

    for line in text.split('\n') {
        if (line.starts_with("diff --git") || line.starts_with("diff --cc"))
            && !diff.hunks.is_empty()
        {
            // A second file section (e.g. both sides of a rename); one file is enough.
            break;
        }
        if let Some((hunk, parents)) = parse_hunk_header(line) {
            in_header = false;
            signs = parents;
            old_no = hunk.old_start;
            new_no = hunk.new_start;
            diff.hunks.push(hunk);
            continue;
        }
        if in_header {
            if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
                diff.binary = true;
            }
            // `git diff` shows an unmerged path as a combined diff of the
            // working file against both sides, or just names it when there's
            // no text to compare (e.g. one side deleted the file).
            if line.starts_with("diff --cc ")
                || line.starts_with("diff --combined ")
                || line.starts_with("* Unmerged path ")
            {
                diff.conflict = true;
                diff.line_ops = false;
            }
            if let Some(mode) = line.strip_prefix("old mode ") {
                old_mode = Some(mode.to_owned());
            }
            if let Some(mode) = line.strip_prefix("new mode ") {
                diff.mode_change = old_mode.take().map(|old| ModeChange {
                    old,
                    new: mode.to_owned(),
                });
            }
            // A submodule (mode 160000) changes as a whole: its two
            // `Subproject commit` lines aren't lines of a file.
            let mode = [
                "old mode ",
                "new mode ",
                "new file mode ",
                "deleted file mode ",
            ]
            .iter()
            .find_map(|p| line.strip_prefix(p));
            if line.starts_with("index ") && line.ends_with(" 160000") || mode == Some("160000") {
                diff.line_ops = false;
                gitlink = true;
            }
            if line.starts_with("new file mode")
                || line.starts_with("deleted file mode")
                || line.starts_with("rename from")
                || line.starts_with("copy from")
            {
                diff.line_ops = false;
            }
            if !line.is_empty() {
                diff.header.push(line.to_owned());
            }
            continue;
        }
        let Some(hunk) = diff.hunks.last_mut() else {
            continue;
        };
        if total >= MAX_LINES {
            diff.truncated = true;
            diff.line_ops = false;
            break;
        }
        if line.starts_with('\\') {
            if let Some(last) = hunk.lines.last_mut() {
                last.no_newline = true;
            }
            continue;
        }
        // The empty string after the final newline, or anything unexpected.
        let Some(prefix) = line.get(..signs) else {
            continue;
        };
        if !prefix.bytes().all(|b| matches!(b, b' ' | b'+' | b'-')) {
            continue;
        }
        let rest = &line[signs..];
        // In a combined diff a line missing from the result has a `-` in some
        // column, and a line new to the result has a `+`.
        let kind = if prefix.contains('-') {
            LineKind::Del
        } else if prefix.contains('+') {
            LineKind::Add
        } else {
            LineKind::Context
        };
        let (o, n) = match kind {
            // A combined diff has several old sides; only the result is numbered.
            _ if signs > 1 => (None, (kind != LineKind::Del).then_some(new_no)),
            LineKind::Context => (Some(old_no), Some(new_no)),
            LineKind::Add => (None, Some(new_no)),
            LineKind::Del => (Some(old_no), None),
        };
        if o.is_some() {
            old_no += 1;
        }
        if n.is_some() {
            new_no += 1;
        }
        hunk.lines.push(DiffLine {
            kind,
            text: rest.to_owned(),
            old_no: o,
            new_no: n,
            no_newline: false,
        });
        total += 1;
    }

    if diff.binary || diff.hunks.is_empty() {
        diff.line_ops = false;
    }
    if gitlink && !diff.conflict {
        diff.submodule = Some(submodule_change(&diff.hunks));
    } else if !diff.conflict {
        diff.lfs = lfs_change(&diff.hunks);
        if diff.lfs.is_some() {
            // Lines of a pointer aren't lines of the file it stands for.
            diff.line_ops = false;
        }
    }
    for hunk in &mut diff.hunks {
        hunk.id = fingerprint(hunk);
    }
    diff
}

/// Reads a submodule's `Subproject commit <id>` lines. `--submodule=short`
/// marks the working folder's side `-dirty` when it has changes inside.
fn submodule_change(hunks: &[Hunk]) -> SubmoduleChange {
    let mut change = SubmoduleChange {
        old: None,
        new: None,
        dirty: false,
    };
    for line in hunks.iter().flat_map(|h| &h.lines) {
        let Some(id) = line.text.strip_prefix("Subproject commit ") else {
            continue;
        };
        let (id, dirty) = match id.strip_suffix("-dirty") {
            Some(id) => (id, true),
            None => (id, false),
        };
        match line.kind {
            LineKind::Del => change.old = Some(id.to_owned()),
            LineKind::Add => {
                change.new = Some(id.to_owned());
                change.dirty |= dirty;
            }
            LineKind::Context => {
                change.old = Some(id.to_owned());
                change.new = Some(id.to_owned());
            }
        }
    }
    change
}

/// The LFS pointers on each side of a diff, if either side is one. A pointer
/// is three short lines, so the default context shows the whole of it.
fn lfs_change(hunks: &[Hunk]) -> Option<LfsChange> {
    // A pointer is a whole file, so a side is one only when the diff shows
    // all of it: one hunk, from its first line. (A pointer quoted in a longer
    // text file fails the line checks in `lfs_pointer`, or this.)
    let [hunk] = hunks else {
        return None;
    };
    let side = |keep: &dyn Fn(LineKind) -> bool, start: u32| {
        if start > 1 {
            return None;
        }
        let lines: Vec<&str> = hunk
            .lines
            .iter()
            .filter(|l| keep(l.kind))
            .map(|l| l.text.as_str())
            .collect();
        lfs_pointer(&lines)
    };
    let old = side(&|k| k != LineKind::Add, hunk.old_start);
    let new = side(&|k| k != LineKind::Del, hunk.new_start);
    (old.is_some() || new.is_some()).then_some(LfsChange { old, new })
}

/// Reads an LFS pointer file's lines: a `version` line naming the LFS spec,
/// then `oid sha256:<hex>` and `size <bytes>` among its keys.
pub(super) fn lfs_pointer(lines: &[&str]) -> Option<LfsObject> {
    if !lines
        .first()?
        .starts_with("version https://git-lfs.github.com/spec/")
        || lines.len() > 10
    {
        return None;
    }
    // Nothing but `key value` lines, as the spec has them.
    let key_value = |l: &&str| {
        l.split_once(' ').is_some_and(|(key, value)| {
            !key.is_empty()
                && !value.is_empty()
                && key
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
        })
    };
    if !lines.iter().all(key_value) {
        return None;
    }
    let oid = lines.iter().find_map(|l| l.strip_prefix("oid sha256:"))?;
    let size = lines.iter().find_map(|l| l.strip_prefix("size "))?;
    if oid.len() != 64 || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(LfsObject {
        oid: oid.to_owned(),
        size: size.parse().ok()?,
    })
}

/// A stable hash (64-bit FNV-1a) of everything shown for a hunk.
fn fingerprint(hunk: &Hunk) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
    };
    feed(hunk.header.as_bytes());
    for line in &hunk.lines {
        let kind = match line.kind {
            LineKind::Context => b" ",
            LineKind::Add => b"+",
            LineKind::Del => b"-",
        };
        feed(b"\n");
        feed(kind);
        feed(line.text.as_bytes());
        if line.no_newline {
            feed(b"\\");
        }
    }
    format!("{hash:016x}")
}

/// Parses `@@ -a,b +c,d @@ section`, or a combined diff's
/// `@@@ -a,b -c,d +e,f @@@`, returning the hunk and its number of parents.
/// Counts default to 1 when left out. For a combined diff the old range is
/// the first parent's.
fn parse_hunk_header(line: &str) -> Option<(Hunk, usize)> {
    let ats = line.bytes().take_while(|&b| b == b'@').count();
    if ats < 2 {
        return None;
    }
    let marker = &line[..ats];
    let rest = line[ats..].strip_prefix(' ')?;
    let end = rest.find(&format!(" {marker}"))?;
    let ranges: Vec<&str> = rest[..end].split(' ').collect();
    let parents = ats - 1;
    if ranges.len() != parents + 1 {
        return None;
    }
    let range = |s: &str| -> Option<(u32, u32)> {
        match s.split_once(',') {
            Some((start, len)) => Some((start.parse().ok()?, len.parse().ok()?)),
            None => Some((s.parse().ok()?, 1)),
        }
    };
    let (old_start, old_lines) = range(ranges[0].strip_prefix('-')?)?;
    for other in &ranges[1..parents] {
        range(other.strip_prefix('-')?)?;
    }
    let (new_start, new_lines) = range(ranges[parents].strip_prefix('+')?)?;
    let hunk = Hunk {
        id: String::new(),
        header: line.to_owned(),
        old_start,
        old_lines,
        new_start,
        new_lines,
        lines: Vec::new(),
    };
    Some((hunk, parents))
}

/// Builds a patch holding only the picked hunks and lines.
///
/// With `reverse` false the patch is meant for `git apply --cached`: it
/// stages picked lines from a working-tree diff. With `reverse` true it is
/// meant for `git apply --cached --reverse`: it unstages picked lines from a
/// staged diff. Unpicked changes are dropped or turned into context so the
/// patch still matches the file it is applied to.
pub fn build_patch(diff: &FileDiff, picks: &[HunkPick], reverse: bool) -> Result<String> {
    if !diff.line_ops {
        bail!(
            "{} can only be staged or unstaged as a whole file",
            diff.path
        );
    }

    // Resolve picks to hunks, in file order.
    let mut chosen: Vec<(&Hunk, Option<&[usize]>)> = Vec::new();
    for pick in picks {
        let hunk = diff
            .hunks
            .iter()
            .find(|h| h.id == pick.id)
            .context("the file changed since it was shown; refresh and try again")?;
        chosen.push((hunk, pick.lines.as_deref()));
    }
    chosen.sort_by_key(|(h, _)| h.old_start);

    let mut out = String::new();
    // How far the side not being applied to has drifted from the side that is.
    let mut drift: i64 = 0;

    for (hunk, picked) in chosen {
        let mut body = String::new();
        let (mut context, mut adds, mut dels) = (0u32, 0u32, 0u32);
        for (i, line) in hunk.lines.iter().enumerate() {
            let selected = picked.is_none_or(|p| p.contains(&i));
            let prefix = match (line.kind, selected, reverse) {
                (LineKind::Context, _, _) => ' ',
                (LineKind::Add, true, _) => '+',
                (LineKind::Del, true, _) => '-',
                // An unpicked addition is already in the index when unstaging,
                // and not yet in it when staging.
                (LineKind::Add, false, true) => ' ',
                (LineKind::Add, false, false) => continue,
                // An unpicked deletion is still in the index when staging, and
                // already gone from it when unstaging.
                (LineKind::Del, false, false) => ' ',
                (LineKind::Del, false, true) => continue,
            };
            match prefix {
                '+' => adds += 1,
                '-' => dels += 1,
                _ => context += 1,
            }
            body.push(prefix);
            body.push_str(&line.text);
            body.push('\n');
            if line.no_newline {
                body.push_str("\\ No newline at end of file\n");
            }
        }
        if adds == 0 && dels == 0 {
            continue;
        }

        let old_len = context + dels;
        let new_len = context + adds;
        // In unified diffs an empty side names the line *before* the change;
        // otherwise the start is the first line. Work in first-line terms.
        let first_line = |start: u32, len: u32| start as i64 + i64::from(len == 0);
        // git apply finds the hunk by the side it applies to: the index, which
        // is the old side when staging and the new side when unstaging. The
        // other side follows from how much earlier hunks in this patch shift it.
        let (old_first, new_first) = if reverse {
            let new_first = first_line(hunk.new_start, hunk.new_lines);
            (new_first - drift, new_first)
        } else {
            let old_first = first_line(hunk.old_start, hunk.old_lines);
            (old_first, old_first + drift)
        };
        drift += new_len as i64 - old_len as i64;
        let start = |first: i64, len: u32| (first - i64::from(len == 0)).max(0);
        out.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            start(old_first, old_len),
            old_len,
            start(new_first, new_len),
            new_len
        ));
        out.push_str(&body);
    }

    if out.is_empty() {
        bail!("nothing is selected");
    }
    // Patches carry content only. Leaving out the mode lines keeps the
    // index's current mode, so a picked line doesn't also stage (or unstage)
    // a mode change the user didn't pick.
    let mut patch = String::new();
    for line in &diff.header {
        if !line.starts_with("old mode ") && !line.starts_with("new mode ") {
            patch.push_str(line);
            patch.push('\n');
        }
    }
    patch.push_str(&out);
    Ok(patch)
}

/// Stages (from the working-tree diff) or unstages (from the staged diff)
/// the picked hunks and lines of one modified file.
pub fn apply_picks(dir: &Path, path: &str, from: DiffSource, picks: &[HunkPick]) -> Result<()> {
    let reverse = match from {
        DiffSource::Unstaged => false,
        DiffSource::Staged => true,
        DiffSource::Untracked => bail!("stage untracked files as a whole"),
    };
    let diff = working_file(dir, path, None, from)?;
    let patch = build_patch(&diff, picks, reverse)?;
    let mut args = vec!["apply", "--cached", "--recount", "--whitespace=nowarn"];
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    cli::write(dir, &args, Some(patch.as_bytes()))?;
    Ok(())
}

/// Throws away the picked hunks and lines of one file's unstaged changes,
/// putting those lines in the working tree back as they are in the index.
pub fn discard_picks(dir: &Path, path: &str, picks: &[HunkPick]) -> Result<()> {
    super::index::refuse_lossy_name(path)?;
    let diff = working_file(dir, path, None, DiffSource::Unstaged)?;
    if !diff.line_ops {
        bail!("{path} can only be discarded as a whole file");
    }
    // The patch is built against the working tree, the side it is reversed on:
    // the same shape as unstaging from the index.
    let patch = build_patch(&diff, picks, true)?;
    cli::write(
        dir,
        &[
            "apply",
            "--recount",
            "--whitespace=nowarn",
            "--reverse",
            "-",
        ],
        Some(patch.as_bytes()),
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    const SAMPLE: &str = "diff --git a/f.txt b/f.txt
index 1111111..2222222 100644
--- a/f.txt
+++ b/f.txt
@@ -1,4 +1,5 @@ fn main
 one
-two
+TWO
+two and a half
 three
 four
@@ -10 +11,0 @@
-ten
\\ No newline at end of file
";

    #[test]
    fn parses_hunks_and_line_numbers() {
        let d = parse("f.txt", SAMPLE.as_bytes());
        assert!(d.line_ops);
        assert!(!d.binary);
        assert_eq!(d.header.len(), 4);
        assert_eq!(d.hunks.len(), 2);

        let h = &d.hunks[0];
        assert_eq!(
            (h.old_start, h.old_lines, h.new_start, h.new_lines),
            (1, 4, 1, 5)
        );
        let kinds: Vec<LineKind> = h.lines.iter().map(|l| l.kind).collect();
        use LineKind::*;
        assert_eq!(kinds, [Context, Del, Add, Add, Context, Context]);
        assert_eq!(h.lines[1].old_no, Some(2));
        assert_eq!(h.lines[1].new_no, None);
        assert_eq!(h.lines[3].new_no, Some(3));
        assert_eq!(h.lines[4].old_no, Some(3));
        assert_eq!(h.lines[4].new_no, Some(4));

        let h2 = &d.hunks[1];
        assert_eq!(
            (h2.old_start, h2.old_lines, h2.new_start, h2.new_lines),
            (10, 1, 11, 0)
        );
        assert!(h2.lines[0].no_newline);
    }

    #[test]
    fn binary_and_new_files_are_whole_file_only() {
        let bin = "diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n";
        let d = parse("i.png", bin.as_bytes());
        assert!(d.binary);
        assert!(!d.line_ops);

        let new =
            "diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+x\n";
        assert!(!parse("n", new.as_bytes()).line_ops);
    }

    #[test]
    fn a_file_named_like_a_mode_line_keeps_line_staging() {
        let raw = "diff --git a/notes mode 160000 b/notes mode 160000\n\
             index 1..2 100644\n--- a/notes mode 160000\n+++ b/notes mode 160000\n\
             @@ -1 +1 @@\n-a\n+b\n";
        assert!(parse("notes mode 160000", raw.as_bytes()).line_ops);

        let submodule = "diff --git a/lib b/lib\nnew file mode 160000\nindex 0000000..1234567\n\
             --- /dev/null\n+++ b/lib\n@@ -0,0 +1 @@\n+Subproject commit 1234567\n";
        let added = parse("lib", submodule.as_bytes());
        assert!(!added.line_ops);
        assert_eq!(
            added.submodule,
            Some(SubmoduleChange {
                old: None,
                new: Some("1234567".into()),
                dirty: false
            })
        );
        // A file whose name mentions the mode isn't a submodule.
        assert_eq!(parse("notes mode 160000", raw.as_bytes()).submodule, None);
    }

    #[test]
    fn reads_a_moved_submodule() {
        let raw = "diff --git a/lib b/lib\nindex aaaaaaa..bbbbbbb 160000\n--- a/lib\n+++ b/lib\n\
             @@ -1 +1 @@\n-Subproject commit aaaaaaa\n+Subproject commit bbbbbbb-dirty\n";
        assert_eq!(
            parse("lib", raw.as_bytes()).submodule,
            Some(SubmoduleChange {
                old: Some("aaaaaaa".into()),
                new: Some("bbbbbbb".into()),
                dirty: true
            })
        );
    }

    fn pointer(oid: char, size: u64) -> String {
        format!(
            "version https://git-lfs.github.com/spec/v1\noid sha256:{}\nsize {size}\n",
            oid.to_string().repeat(64)
        )
    }

    #[test]
    fn reads_lfs_pointers_on_either_side() {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let modified = format!(
            "diff --git a/big.psd b/big.psd\nindex 1111111..2222222 100644\n--- a/big.psd\n+++ b/big.psd\n\
             @@ -1,3 +1,3 @@\n version https://git-lfs.github.com/spec/v1\n-oid sha256:{a}\n-size 1200\n\
             +oid sha256:{b}\n+size 3400\n"
        );
        let d = parse("big.psd", modified.as_bytes());
        let lfs = d.lfs.unwrap();
        assert_eq!(
            lfs.old.unwrap(),
            LfsObject {
                oid: a.clone(),
                size: 1200
            }
        );
        assert_eq!(lfs.new.unwrap(), LfsObject { oid: b, size: 3400 });
        assert!(!d.line_ops);

        // A text file moved into LFS: only the new side is a pointer.
        let moved = format!(
            "diff --git a/n.txt b/n.txt\nindex 1111111..2222222 100644\n--- a/n.txt\n+++ b/n.txt\n\
             @@ -1 +1,3 @@\n-plain text\n+version https://git-lfs.github.com/spec/v1\n\
             +oid sha256:{a}\n+size 10\n"
        );
        let lfs = parse("n.txt", moved.as_bytes()).lfs.unwrap();
        assert_eq!(lfs.old, None);
        assert_eq!(lfs.new.unwrap().size, 10);

        // Text that only mentions the spec isn't a pointer.
        let text = "diff --git a/t b/t\nindex 1111111..2222222 100644\n--- a/t\n+++ b/t\n\
             @@ -1 +1 @@\n-version https://git-lfs.github.com/spec/v1\n+oid sha256:short\n";
        assert_eq!(parse("t", text.as_bytes()).lfs, None);

        // Nor is a text file quoting one: with a line of its own changed, or
        // with the quote further down the file.
        let quoting = format!(
            "diff --git a/doc.md b/doc.md\nindex 1111111..2222222 100644\n--- a/doc.md\n+++ b/doc.md\n\
             @@ -1,4 +1,4 @@\n version https://git-lfs.github.com/spec/v1\n oid sha256:{a}\n size 10\n\
             -Some prose.\n+Other prose.\n"
        );
        assert_eq!(parse("doc.md", quoting.as_bytes()).lfs, None);
        let lower = format!(
            "diff --git a/doc.md b/doc.md\nindex 1111111..2222222 100644\n--- a/doc.md\n+++ b/doc.md\n\
             @@ -8,3 +8,3 @@\n version https://git-lfs.github.com/spec/v1\n-oid sha256:{a}\n+oid sha256:{a}\n size 10\n"
        );
        assert_eq!(parse("doc.md", lower.as_bytes()).lfs, None);
    }

    #[test]
    fn diffs_of_committed_pointers_show_the_large_files() {
        // Pointer files committed as they are, which is how they look to git
        // with or without git-lfs installed.
        let dir = temp_repo("diff-lfs");
        commit(&dir, "big.bin", &pointer('a', 100), "add", 1_000);
        commit(&dir, "big.bin", &pointer('b', 200), "change", 2_000);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        let lfs = commit_file(&dir, &head, "big.bin", None, false)
            .unwrap()
            .lfs
            .unwrap();
        assert_eq!(lfs.old.unwrap().size, 100);
        assert_eq!(lfs.new.unwrap().size, 200);

        fs::write(dir.join("big.bin"), pointer('c', 300)).unwrap();
        let d = working_file(&dir, "big.bin", None, DiffSource::Unstaged).unwrap();
        assert_eq!(d.lfs.unwrap().new.unwrap().size, 300);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_utf8_diffs_cannot_be_split() {
        let mut raw = SAMPLE.as_bytes().to_vec();
        raw.extend_from_slice(b"+\xff\n");
        assert!(!parse("f.txt", &raw).line_ops);
    }

    #[test]
    fn staging_selected_lines_keeps_unpicked_deletions_as_context() {
        let d = parse("f.txt", SAMPLE.as_bytes());
        let id = d.hunks[0].id.clone();
        // Pick only "+two and a half" (index 3).
        let patch = build_patch(
            &d,
            &[HunkPick {
                id,
                lines: Some(vec![3]),
            }],
            false,
        )
        .unwrap();
        let hunk = patch.split_once("@@ -").unwrap().1;
        assert_eq!(
            hunk,
            "1,4 +1,5 @@\n one\n two\n+two and a half\n three\n four\n"
        );
    }

    #[test]
    fn unstaging_selected_lines_keeps_unpicked_additions_as_context() {
        let d = parse("f.txt", SAMPLE.as_bytes());
        let id = d.hunks[0].id.clone();
        // Pick only "-two" (index 1).
        let patch = build_patch(
            &d,
            &[HunkPick {
                id,
                lines: Some(vec![1]),
            }],
            true,
        )
        .unwrap();
        let hunk = patch.split_once("@@ -").unwrap().1;
        assert_eq!(
            hunk,
            "1,6 +1,5 @@\n one\n-two\n TWO\n two and a half\n three\n four\n"
        );
    }

    #[test]
    fn whole_hunks_keep_the_no_newline_marker() {
        let d = parse("f.txt", SAMPLE.as_bytes());
        let patch = build_patch(
            &d,
            &[HunkPick {
                id: d.hunks[1].id.clone(),
                lines: None,
            }],
            false,
        )
        .unwrap();
        assert!(patch.ends_with("@@ -10,1 +9,0 @@\n-ten\n\\ No newline at end of file\n"));
    }

    #[test]
    fn stale_hunks_are_rejected_even_with_the_same_header() {
        let shown = parse("f.txt", SAMPLE.as_bytes());
        // Same header and line counts, different text.
        let now = parse("f.txt", SAMPLE.replace("+TWO", "+2").as_bytes());
        assert_eq!(shown.hunks[0].header, now.hunks[0].header);
        assert_ne!(shown.hunks[0].id, now.hunks[0].id);
        let err = build_patch(
            &now,
            &[HunkPick {
                id: shown.hunks[0].id.clone(),
                lines: None,
            }],
            false,
        )
        .unwrap_err();
        assert!(err.to_string().contains("changed since"));
        // The second hunk didn't change, so its old id still works.
        assert_eq!(shown.hunks[1].id, now.hunks[1].id);
    }

    #[test]
    fn mode_changes_are_reported_and_left_out_of_patches() {
        let raw = SAMPLE.replacen(
            "index 1111111..2222222 100644\n",
            "old mode 100644\nnew mode 100755\nindex 1111111..2222222\n",
            1,
        );
        let d = parse("f.txt", raw.as_bytes());
        assert!(d.line_ops);
        assert_eq!(
            d.mode_change,
            Some(ModeChange {
                old: "100644".into(),
                new: "100755".into()
            })
        );
        let patch = build_patch(
            &d,
            &[HunkPick {
                id: d.hunks[0].id.clone(),
                lines: None,
            }],
            false,
        )
        .unwrap();
        assert!(!patch.contains("mode"), "{patch}");
        assert!(patch.starts_with("diff --git a/f.txt b/f.txt\nindex"));
    }

    #[test]
    fn combined_conflict_diffs_show_their_lines() {
        let raw = "diff --cc f.txt
index 1111111,2222222..0000000
--- a/f.txt
+++ b/f.txt
@@@ -1,2 -1,2 +1,6 @@@
  same
++<<<<<<< HEAD
 +ours
++=======
+ theirs
++>>>>>>> topic
- old
";
        let d = parse("f.txt", raw.as_bytes());
        assert!(d.conflict);
        assert!(!d.line_ops);
        assert_eq!(d.hunks.len(), 1);
        let h = &d.hunks[0];
        assert_eq!((h.old_start, h.new_start, h.new_lines), (1, 1, 6));
        let texts: Vec<&str> = h.lines.iter().map(|l| l.text.as_str()).collect();
        assert_eq!(
            texts,
            [
                "same",
                "<<<<<<< HEAD",
                "ours",
                "=======",
                "theirs",
                ">>>>>>> topic",
                "old"
            ]
        );
        use LineKind::*;
        let kinds: Vec<LineKind> = h.lines.iter().map(|l| l.kind).collect();
        assert_eq!(kinds, [Context, Add, Add, Add, Add, Add, Del]);
        assert_eq!(h.lines[5].new_no, Some(6));
        assert_eq!(h.lines[6].new_no, None);
    }

    #[test]
    fn unmerged_paths_without_text_are_conflicts() {
        let d = parse("f.txt", b"* Unmerged path f.txt\n");
        assert!(d.conflict);
        assert!(d.hunks.is_empty());
    }

    #[test]
    fn leaves_out_changes_in_whitespace_alone() {
        let dir = temp_repo("ignore-space");
        commit(&dir, "a.txt", "if x\ny\nz\n", "a", 1);
        std::fs::write(dir.join("a.txt"), "if x\n    y\nz\n").unwrap();
        let see =
            |ignore| working_file_with(&dir, "a.txt", None, DiffSource::Unstaged, ignore).unwrap();
        assert!(see(false).line_ops);
        assert_eq!(see(false).hunks.len(), 1);
        assert!(see(true).hunks.is_empty());
        std::fs::write(dir.join("a.txt"), "if x\n    y\nnew\n").unwrap();
        let diff = see(true);
        assert!(!diff.line_ops);
        let changed = diff.hunks[0]
            .lines
            .iter()
            .filter(|l| l.kind != LineKind::Context);
        assert_eq!(changed.count(), 2);
    }

    #[test]
    fn shows_a_rename_and_not_what_took_its_old_name() {
        let dir = temp_repo("diff-rename-folder");
        commit(&dir, "a", "one\ntwo\nthree\nfour\n", "a", 1);
        git(&dir, &["mv", "a", "z"]);
        std::fs::create_dir(dir.join("a")).unwrap();
        std::fs::write(dir.join("a/child"), "child\n").unwrap();
        commit(&dir, "z", "one\ntwo\nthree\nfour!\n", "b", 2);
        for d in [
            range_file(&dir, "HEAD~1", "HEAD", "z", Some("a"), false).unwrap(),
            commit_file(&dir, "HEAD", "z", Some("a"), false).unwrap(),
        ] {
            assert!(d.header.contains(&"rename from a".to_owned()), "{d:?}");
            assert_eq!(d.hunks[0].lines.len(), 5);
        }
    }

    #[cfg(unix)]
    #[test]
    fn finds_a_rename_away_from_an_odd_name() {
        let dir = temp_repo("diff-odd-rename");
        let old = "a\"q\\\t\u{1}é";
        let text: String = (0..20).map(|i| format!("line {i}\n")).collect();
        commit(&dir, old, &text, "first", 1);
        git(&dir, &["mv", old, "z"]);
        std::fs::create_dir(dir.join(old)).unwrap();
        std::fs::write(dir.join(old).join("child"), "child\n").unwrap();
        std::fs::write(dir.join("z"), format!("{text}more\n")).unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["commit", "-q", "-m", "second"]);
        let diff = range_file(&dir, "HEAD~1", "HEAD", "z", Some(old), false).unwrap();
        let text = format!("{:?}", diff.hunks);
        assert!(text.contains("more") && !text.contains("child"), "{text}");
    }
}
