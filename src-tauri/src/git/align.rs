//! Lining a conflicted file up with each side's whole version, so the
//! conflict editor can show both complete files next to the result.
//!
//! The working file says what the result is so far; the sides say where each
//! of its lines came from. Outside the conflicts, a stretch that differs from
//! one side is what git merged from the other, and one that differs from both
//! was edited by hand.

use std::ops::Range;

use gix::diff::blob::{Algorithm, InternedInput, diff_with_slider_heuristics};

use super::conflict::Region;

/// How much further than the diff suggests to look for a conflict's lines.
const SLACK: usize = 50;

/// Splits the common runs in `regions` where the sides differ. `ours` and
/// `theirs` are the lines of each side's whole version. Every line of both
/// ends up in some region, except where the lines between a conflict's
/// markers were edited: those stay as they are in the file now.
pub fn align(regions: Vec<Region>, ours: &[&str], theirs: &[&str]) -> Vec<Region> {
    // The runs between conflicts: one before each, and one after the last.
    let mut runs: Vec<Vec<String>> = vec![Vec::new()];
    let mut conflicts = Vec::new();
    for region in regions {
        match region {
            Region::Common { lines } | Region::Merged { lines, .. } => {
                runs.last_mut().expect("there is a run").extend(lines);
            }
            Region::Conflict { .. } => {
                conflicts.push(region);
                runs.push(Vec::new());
            }
        }
    }
    let in_ours = places(&runs, &conflicts, ours, true);
    let in_theirs = places(&runs, &conflicts, theirs, false);

    let mut out = Vec::new();
    let (mut o, mut t) = (0, 0);
    let mut conflicts = conflicts.into_iter();
    for (i, run) in runs.iter().enumerate() {
        let a = in_ours.get(i).cloned().unwrap_or(ours.len()..ours.len());
        let b = in_theirs
            .get(i)
            .cloned()
            .unwrap_or(theirs.len()..theirs.len());
        compare(run, &ours[o..a.start], &theirs[t..b.start], &mut out);
        (o, t) = (a.end, b.end);
        out.extend(conflicts.next());
    }
    out
}

/// Where each conflict is in a side's whole version, in order and not
/// overlapping.
fn places(
    runs: &[Vec<String>],
    conflicts: &[Region],
    side: &[&str],
    is_ours: bool,
) -> Vec<Range<usize>> {
    // The file as it would be with this side taken in every conflict.
    let mut taken: Vec<&str> = Vec::new();
    let mut blocks = Vec::new();
    for (i, run) in runs.iter().enumerate() {
        taken.extend(run.iter().map(String::as_str));
        if let Some(Region::Conflict { ours, theirs, .. }) = conflicts.get(i) {
            let start = taken.len();
            taken.extend(
                if is_ours { ours } else { theirs }
                    .iter()
                    .map(String::as_str),
            );
            blocks.push(start..taken.len());
        }
    }
    let matched = matches(&taken, side);
    // The closest matched line before and after each block.
    let mut before = Vec::with_capacity(blocks.len());
    let (mut i, mut last) = (0, 0);
    for block in &blocks {
        while i < block.start {
            last = matched[i].map_or(last, |m| m + 1);
            i += 1;
        }
        before.push(last);
    }
    let mut after = Vec::with_capacity(blocks.len());
    let (mut i, mut next) = (taken.len(), side.len());
    for block in blocks.iter().rev() {
        while i > block.end {
            i -= 1;
            next = matched[i].unwrap_or(next);
        }
        after.push(next);
    }
    after.reverse();

    let mut from = 0;
    blocks
        .iter()
        .zip(before.into_iter().zip(after))
        .map(|(block, (before, after))| {
            let lines = &taken[block.clone()];
            let guess = block
                .clone()
                .find_map(|i| matched[i].map(|m| m.saturating_sub(i - block.start)))
                .unwrap_or(before)
                .max(from);
            let place = if lines.is_empty() {
                guess..guess
            } else if let Some(start) = nearest(side, lines, guess, from, after) {
                start..start + lines.len()
            } else {
                // Edited between the markers: it stands for what was there.
                let start = before.max(from);
                start..after.max(start)
            };
            from = place.end;
            place
        })
        .collect()
}

/// Where `lines` are in `side`, as close to `guess` as possible. A diff can
/// match a repeated line, such as a closing brace, to its neighbor instead.
fn nearest(
    side: &[&str],
    lines: &[&str],
    guess: usize,
    from: usize,
    after: usize,
) -> Option<usize> {
    let last = side.len().checked_sub(lines.len())?;
    let low = from.max(guess.saturating_sub(SLACK));
    let high = last.min(after.max(guess) + SLACK);
    (low..=high)
        .filter(|&s| side[s..s + lines.len()].iter().zip(lines).all(same))
        .min_by_key(|s| s.abs_diff(guess))
}

/// Which line of `b` each line of `a` is, if any.
fn matches(a: &[&str], b: &[&str]) -> Vec<Option<usize>> {
    let mut input = InternedInput::default();
    input.update_before(a.iter().map(|l| bare(l)));
    input.update_after(b.iter().map(|l| bare(l)));
    let diff = diff_with_slider_heuristics(Algorithm::Histogram, &input);
    let mut out = vec![None; a.len()];
    let (mut i, mut j) = (0, 0);
    for hunk in diff.hunks() {
        while i < hunk.before.start as usize {
            out[i] = Some(j);
            (i, j) = (i + 1, j + 1);
        }
        (i, j) = (hunk.before.end as usize, hunk.after.end as usize);
    }
    while i < a.len() {
        out[i] = Some(j);
        (i, j) = (i + 1, j + 1);
    }
    out
}

/// A line without the `\r` it keeps in a file that mixes line breaks, which
/// doesn't make it another line.
/// A line without the `\r` of a CRLF line break.
pub(super) fn bare(line: &str) -> &str {
    line.strip_suffix('\r').unwrap_or(line)
}

fn same((a, b): (&&str, &&str)) -> bool {
    bare(a) == bare(b)
}

/// Adds one run between conflicts to `out`, split where the sides differ.
fn compare(run: &[String], ours: &[&str], theirs: &[&str], out: &mut Vec<Region>) {
    let lines: Vec<&str> = run.iter().map(String::as_str).collect();
    let in_ours = matches(&lines, ours);
    let in_theirs = matches(&lines, theirs);
    let (mut l, mut o, mut t) = (0, 0, 0);
    for i in 0..=lines.len() {
        let at = match (in_ours.get(i), in_theirs.get(i)) {
            (Some(&Some(a)), Some(&Some(b))) => (a, b),
            // One side doesn't have this line: part of what changed.
            (Some(_), _) => continue,
            (None, _) => (ours.len(), theirs.len()),
        };
        changed(&lines[l..i], &ours[o..at.0], &theirs[t..at.1], out);
        if let Some(line) = run.get(i) {
            common(line.clone(), out);
        }
        (l, o, t) = (i + 1, at.0 + 1, at.1 + 1);
    }
}

fn common(line: String, out: &mut Vec<Region>) {
    if let Some(Region::Common { lines }) = out.last_mut() {
        lines.push(line);
    } else {
        out.push(Region::Common { lines: vec![line] });
    }
}

fn changed(lines: &[&str], ours: &[&str], theirs: &[&str], out: &mut Vec<Region>) {
    if lines.is_empty() && ours.is_empty() && theirs.is_empty() {
        return;
    }
    let own = |l: &[&str]| l.iter().map(|&s| s.to_owned()).collect::<Vec<_>>();
    out.push(Region::Merged {
        lines: own(lines),
        ours: own(ours),
        theirs: own(theirs),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn own(lines: &[&str]) -> Vec<String> {
        lines.iter().map(|&l| l.to_owned()).collect()
    }

    fn common(lines: &[&str]) -> Region {
        Region::Common { lines: own(lines) }
    }

    fn merged(lines: &[&str], ours: &[&str], theirs: &[&str]) -> Region {
        Region::Merged {
            lines: own(lines),
            ours: own(ours),
            theirs: own(theirs),
        }
    }

    fn conflict(ours: &[&str], theirs: &[&str]) -> Region {
        Region::Conflict {
            ours: own(ours),
            base: None,
            theirs: own(theirs),
            ours_label: "HEAD".into(),
            theirs_label: "feature".into(),
        }
    }

    /// Each side's whole text, as the aligned regions have it.
    fn sides(regions: &[Region]) -> (Vec<String>, Vec<String>) {
        let mut both = (Vec::new(), Vec::new());
        for r in regions {
            let (a, b) = match r {
                Region::Common { lines } => (lines, lines),
                Region::Merged { ours, theirs, .. } | Region::Conflict { ours, theirs, .. } => {
                    (ours, theirs)
                }
            };
            both.0.extend(a.iter().cloned());
            both.1.extend(b.iter().cloned());
        }
        both
    }

    fn refs(lines: &[String]) -> Vec<&str> {
        lines.iter().map(String::as_str).collect()
    }

    #[test]
    fn shows_what_git_merged_from_each_side() {
        let ours = ["1", "a2", "3", "4", "ours", "6", "7"];
        let theirs = ["1", "2", "3", "b4", "theirs", "6", "7", "b8"];
        // Line 4 is next to the conflict, so git made it part of it.
        let regions = vec![
            common(&["1", "a2", "3"]),
            conflict(&["4", "ours"], &["b4", "theirs"]),
            common(&["6", "7", "b8"]),
        ];
        let out = align(regions, &ours, &theirs);
        assert_eq!(
            out,
            [
                common(&["1"]),
                merged(&["a2"], &["a2"], &["2"]),
                common(&["3"]),
                conflict(&["4", "ours"], &["b4", "theirs"]),
                common(&["6", "7"]),
                merged(&["b8"], &[], &["b8"]),
            ]
        );
        assert_eq!(sides(&out), (own(&ours), own(&theirs)));
    }

    #[test]
    fn a_conflict_one_side_has_no_lines_in() {
        let ours = ["1", "2", "3"];
        let theirs = ["1", "x", "2", "3"];
        let regions = vec![common(&["1"]), conflict(&[], &["x"]), common(&["2", "3"])];
        assert_eq!(align(regions.clone(), &ours, &theirs), regions);
    }

    #[test]
    fn repeated_lines_stay_with_their_conflict() {
        // Theirs added a block that ends like the conflict does.
        let ours = ["f {", "a", "}", "end"];
        let theirs = ["f {", "b", "}", "g {", "}", "end"];
        let regions = vec![
            common(&["f {"]),
            conflict(&["a", "}"], &["b", "}"]),
            common(&["g {", "}", "end"]),
        ];
        let out = align(regions, &ours, &theirs);
        assert_eq!(
            out,
            [
                common(&["f {"]),
                conflict(&["a", "}"], &["b", "}"]),
                merged(&["g {", "}"], &[], &["g {", "}"]),
                common(&["end"]),
            ]
        );
    }

    #[test]
    fn a_conflict_already_resolved_by_hand() {
        let ours = ["1", "a2", "3", "a4", "5"];
        let theirs = ["1", "b2", "3", "b4", "5"];
        let regions = vec![
            common(&["1", "both 2", "3"]),
            conflict(&["a4"], &["b4"]),
            common(&["5"]),
        ];
        let out = align(regions, &ours, &theirs);
        assert_eq!(
            out,
            [
                common(&["1"]),
                merged(&["both 2"], &["a2"], &["b2"]),
                common(&["3"]),
                conflict(&["a4"], &["b4"]),
                common(&["5"]),
            ]
        );
    }

    #[test]
    fn lines_edited_between_the_markers() {
        let ours = ["1", "a2", "3", "4"];
        let theirs = ["1", "b2", "3", "4"];
        let regions = vec![
            common(&["1"]),
            conflict(&["a2 edited"], &["b2"]),
            common(&["3", "4"]),
        ];
        assert_eq!(align(regions.clone(), &ours, &theirs), regions);
    }

    #[test]
    fn mixed_line_breaks_are_not_a_change() {
        let regions = vec![common(&["1\r", "2"])];
        assert_eq!(align(regions.clone(), &["1", "2"], &["1", "2"]), regions);
    }

    #[test]
    fn empty_files() {
        assert_eq!(align(vec![], &[], &[]), []);
        assert_eq!(align(vec![], &["a"], &[]), [merged(&[], &["a"], &[])]);
    }

    /// Whatever git merges, the aligned regions hold both whole files, and
    /// the result is what git wrote.
    #[test]
    fn keeps_every_line_of_random_merges() {
        use crate::git::test_support::temp_repo;
        use std::process::Command;
        let dir = temp_repo("align-random");
        // A small fixed generator (xorshift), so a failure repeats.
        let mut seed = 0x2545_f491_u32;
        let mut roll = |n: u32| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed % n
        };
        for round in 0..150 {
            // Few different lines, so they repeat a lot.
            let base: Vec<String> = (0..30).map(|_| format!("l{}", roll(8))).collect();
            let mut change = |name: &str| {
                let mut lines = base.clone();
                for _ in 0..1 + roll(5) {
                    let at = roll(u32::try_from(lines.len()).unwrap() + 1) as usize;
                    if roll(2) == 0 && at < lines.len() {
                        lines.remove(at);
                    } else {
                        let new = roll(6);
                        lines.insert(at, format!("{}{new}", if new < 3 { "l" } else { name }));
                    }
                }
                lines
            };
            let (ours, theirs) = (change("a"), change("b"));
            for (name, lines) in [("base", &base), ("ours", &ours), ("theirs", &theirs)] {
                std::fs::write(dir.join(name), lines.join("\n") + "\n").unwrap();
            }
            let out = Command::new("git")
                .args(["merge-file", "-p", "ours", "base", "theirs"])
                .current_dir(&dir)
                .output()
                .unwrap();
            let text = String::from_utf8(out.stdout).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            let regions = super::super::conflict::parse(&lines, 7).unwrap();
            let aligned = align(regions.clone(), &refs(&ours), &refs(&theirs));
            assert_eq!(sides(&aligned), (ours, theirs), "round {round}\n{text}");
            // The result, with each conflict as a placeholder.
            let result = |regions: &[Region]| -> Vec<String> {
                regions
                    .iter()
                    .flat_map(|r| match r {
                        Region::Common { lines } | Region::Merged { lines, .. } => lines.clone(),
                        Region::Conflict { ours, theirs, .. } => {
                            vec![format!("<{ours:?}|{theirs:?}>")]
                        }
                    })
                    .collect()
            };
            assert_eq!(result(&aligned), result(&regions), "round {round}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
