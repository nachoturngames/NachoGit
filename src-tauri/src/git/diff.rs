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
    pub hunks: Vec<Hunk>,
    /// Git's file header (`diff --git` … `+++`), reused verbatim in patches.
    #[serde(skip)]
    header: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// The full `@@ … @@` line. Also identifies the hunk when staging it.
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

/// One hunk to stage or unstage. `lines` lists indices into the hunk's
/// lines; None takes the whole hunk.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HunkPick {
    pub header: String,
    pub lines: Option<Vec<usize>>,
}

const DIFF_FLAGS: &[&str] = &["diff", "--no-ext-diff", "--no-textconv", "-U3"];

/// Diff of one file in the working tree or index.
pub fn working_file(
    dir: &Path,
    path: &str,
    old_path: Option<&str>,
    source: DiffSource,
) -> Result<FileDiff> {
    let mut args: Vec<&str> = DIFF_FLAGS.to_vec();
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
    Ok(parse(path, &out))
}

/// Diff of one file in a commit, against its first parent.
pub fn commit_file(dir: &Path, id: &str, path: &str, old_path: Option<&str>) -> Result<FileDiff> {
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
        "-M",
        "-m",
        "--first-parent",
        id,
        "--",
    ];
    args.extend(paths);
    let out = cli::read(dir, &args)?;
    Ok(parse(path, &out))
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
        hunks: Vec::new(),
        header: Vec::new(),
    };
    let mut in_header = true;
    let mut old_no = 0;
    let mut new_no = 0;
    let mut total = 0usize;

    for line in text.split('\n') {
        if line.starts_with("diff --git") && !diff.hunks.is_empty() {
            // A second file section (e.g. both sides of a rename); one file is enough.
            break;
        }
        if let Some(hunk) = parse_hunk_header(line) {
            in_header = false;
            old_no = hunk.old_start;
            new_no = hunk.new_start;
            diff.hunks.push(hunk);
            continue;
        }
        if in_header {
            if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
                diff.binary = true;
            }
            if line.starts_with("new file mode")
                || line.starts_with("deleted file mode")
                || line.starts_with("rename from")
                || line.starts_with("copy from")
                || line.starts_with("@@@")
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
        let (kind, rest) = match line.as_bytes().first() {
            Some(b' ') => (LineKind::Context, &line[1..]),
            Some(b'+') => (LineKind::Add, &line[1..]),
            Some(b'-') => (LineKind::Del, &line[1..]),
            Some(b'\\') => {
                if let Some(last) = hunk.lines.last_mut() {
                    last.no_newline = true;
                }
                continue;
            }
            // The empty string after the final newline, or anything unexpected.
            _ => continue,
        };
        let (o, n) = match kind {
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
    diff
}

/// Parses `@@ -a,b +c,d @@ section`. Counts default to 1 when left out.
fn parse_hunk_header(line: &str) -> Option<Hunk> {
    let rest = line.strip_prefix("@@ -")?;
    let end = rest.find(" @@")?;
    let (old, new) = rest[..end].split_once(" +")?;
    let range = |s: &str| -> Option<(u32, u32)> {
        match s.split_once(',') {
            Some((start, len)) => Some((start.parse().ok()?, len.parse().ok()?)),
            None => Some((s.parse().ok()?, 1)),
        }
    };
    let (old_start, old_lines) = range(old)?;
    let (new_start, new_lines) = range(new)?;
    Some(Hunk {
        header: line.to_owned(),
        old_start,
        old_lines,
        new_start,
        new_lines,
        lines: Vec::new(),
    })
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
            .find(|h| h.header == pick.header)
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
        bail!("nothing selected to stage");
    }
    let mut patch = diff.header.join("\n");
    patch.push('\n');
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

#[cfg(test)]
mod tests {
    use super::*;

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
    fn non_utf8_diffs_cannot_be_split() {
        let mut raw = SAMPLE.as_bytes().to_vec();
        raw.extend_from_slice(b"+\xff\n");
        assert!(!parse("f.txt", &raw).line_ops);
    }

    #[test]
    fn staging_selected_lines_keeps_unpicked_deletions_as_context() {
        let d = parse("f.txt", SAMPLE.as_bytes());
        let header = d.hunks[0].header.clone();
        // Pick only "+two and a half" (index 3).
        let patch = build_patch(
            &d,
            &[HunkPick {
                header,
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
        let header = d.hunks[0].header.clone();
        // Pick only "-two" (index 1).
        let patch = build_patch(
            &d,
            &[HunkPick {
                header,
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
                header: d.hunks[1].header.clone(),
                lines: None,
            }],
            false,
        )
        .unwrap();
        assert!(patch.ends_with("@@ -10,1 +9,0 @@\n-ten\n\\ No newline at end of file\n"));
    }

    #[test]
    fn stale_hunk_headers_are_rejected() {
        let d = parse("f.txt", SAMPLE.as_bytes());
        let err = build_patch(
            &d,
            &[HunkPick {
                header: "@@ -1,2 +1,2 @@".into(),
                lines: None,
            }],
            false,
        )
        .unwrap_err();
        assert!(err.to_string().contains("changed since"));
    }
}
