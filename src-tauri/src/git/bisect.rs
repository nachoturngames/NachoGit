//! Finding the commit that broke something with `git bisect`: git checks out
//! commits between one that works and one that doesn't, and is told of each
//! whether it works. Git keeps the state, so a bisect started in a terminal
//! shows here too, and the other way round.

use std::fs;
use std::path::Path;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use super::cli::{self, Access};
use super::merge;

/// The most commits listed when skipping left several it could be.
const MAX_SUSPECTS: usize = 50;

/// A bisect going on.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Bisect {
    /// The branch or commit that was checked out before, to go back to.
    pub start: String,
    /// The commit to try.
    pub current: Commit,
    /// Whether that's checked out. Not when it was started in a terminal with
    /// `--no-checkout`.
    pub checked_out: bool,
    /// How many commits it can still be; None until git knows one that works
    /// and one that doesn't.
    pub left: Option<u32>,
    /// About how many more to try, this one included.
    pub tries: u32,
    /// The commit that broke it, once that's certain.
    pub found: Option<Commit>,
    /// The commits it can be when all that are left were skipped.
    pub suspects: Vec<Commit>,
    /// No commit can have broken it, going by what was said of them, so there's
    /// nothing left but to stop.
    pub contradiction: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub id: String,
    pub summary: String,
    pub author: String,
}

/// What trying a commit showed.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    /// It works.
    Good,
    /// It's broken.
    Bad,
    /// It can't be told, such as when it doesn't build.
    Skip,
}

/// The bisect going on in this worktree, whoever started it.
pub fn state(dir: &Path) -> Result<Option<Bisect>> {
    state_in(dir, &merge::git_dir(dir)?)
}

/// [`state`], given the worktree's own git directory too.
pub(super) fn state_in(dir: &Path, git_dir: &Path) -> Result<Option<Bisect>> {
    let Ok(start) = fs::read_to_string(git_dir.join("BISECT_START")) else {
        return Ok(None);
    };
    let start = start.trim().to_owned();
    let checked_out = !git_dir.join("BISECT_HEAD").exists();
    let Some(current) = commits(dir, &["-1", next_to_try(checked_out)])?.pop() else {
        return Ok(None);
    };
    let mut state = Bisect {
        start,
        current,
        checked_out,
        contradiction: false,
        left: None,
        tries: 0,
        found: None,
        suspects: Vec::new(),
    };

    let (bad_term, good_term) = terms(git_dir);
    let good_prefix = format!("refs/bisect/{good_term}-");
    let refs = cli::read(
        dir,
        &[
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/bisect/",
        ],
    )?;
    let refs = String::from_utf8_lossy(&refs);
    let (mut bad, mut good, mut skipped) = (None, Vec::new(), Vec::new());
    for (name, id) in refs.lines().filter_map(|l| l.split_once(' ')) {
        if name == format!("refs/bisect/{bad_term}") {
            bad = Some(id);
        } else if name.starts_with(&good_prefix) {
            good.push(format!("^{id}"));
        } else if name.starts_with("refs/bisect/skip-") {
            skipped.push(id);
        }
    }
    let Some(bad) = bad.filter(|_| !good.is_empty()) else {
        return Ok(Some(state));
    };

    // The commits it's about, as narrowed down when it was started.
    let paths = paths(git_dir);
    let mut range = Vec::new();
    if git_dir.join("BISECT_FIRST_PARENT").exists() {
        range.push("--first-parent");
    }
    range.push(bad);
    range.extend(good.iter().map(String::as_str));
    range.push("--");
    range.extend(paths.iter().map(String::as_str));

    let mut args = vec!["rev-list", "--bisect-vars"];
    args.extend(&range);
    let Ok(vars) = cli::read(dir, &args) else {
        // Such as when a commit that works has the broken one in it. The rest
        // of the status is still of use, and so is a way to stop.
        state.contradiction = true;
        return Ok(Some(state));
    };
    let vars = String::from_utf8_lossy(&vars);
    let text = |name: &str| {
        vars.lines()
            .find_map(|l| l.strip_prefix(name)?.strip_prefix('='))
            .unwrap_or_default()
            .trim_matches('\'')
    };
    let var = |name: &str| text(name).parse::<u32>().unwrap_or(0);
    let left = var("bisect_all");
    state.left = Some(left);
    // Git first tries where the two parted, when neither is built on the
    // other, and notes here that there's no more need to.
    if !git_dir.join("BISECT_ANCESTORS_OK").exists() {
        state.tries = var("bisect_steps") + 2;
        return Ok(Some(state));
    }
    if left == 0 {
        // Limited to paths that none of them changed, or that broke nothing.
        state.contradiction = true;
        return Ok(Some(state));
    }
    // With paths, the last one left can be another than the one known to be
    // broken, and then it's still to be tried.
    if left == 1 && text("bisect_rev") == bad {
        state.found = commits(dir, &["-1", bad])?.pop();
        return Ok(Some(state));
    }
    if left as usize <= skipped.len() + 1 {
        let mut args = vec!["rev-list"];
        args.extend(&range);
        let ids = cli::read(dir, &args)?;
        let ids = String::from_utf8_lossy(&ids);
        if ids.lines().all(|id| id == bad || skipped.contains(&id)) {
            let max = format!("--max-count={MAX_SUSPECTS}");
            let mut args = vec![max.as_str()];
            args.extend(&range);
            state.suspects = commits(dir, &args)?;
            return Ok(Some(state));
        }
    }
    state.tries = var("bisect_steps") + 1;
    Ok(Some(state))
}

/// What names the commit to try.
fn next_to_try(checked_out: bool) -> &'static str {
    if checked_out { "HEAD" } else { "BISECT_HEAD" }
}

/// The paths this bisect is limited to, which can be given when it's started
/// in a terminal. Git keeps them quoted for a shell.
fn paths(git_dir: &Path) -> Vec<String> {
    let text = fs::read_to_string(git_dir.join("BISECT_NAMES")).unwrap_or_default();
    let mut paths = Vec::new();
    let mut path: Option<String> = None;
    let mut quoted = false;
    let mut chars = text.trim().chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' => {
                quoted = !quoted;
                path.get_or_insert_default();
            }
            '\\' if !quoted => path.get_or_insert_default().extend(chars.next()),
            c if c.is_whitespace() && !quoted => paths.extend(path.take()),
            c => path.get_or_insert_default().push(c),
        }
    }
    paths.extend(path);
    paths
}

/// What this bisect calls a broken commit and one that works, which can be
/// chosen when it's started in a terminal.
fn terms(git_dir: &Path) -> (String, String) {
    let text = fs::read_to_string(git_dir.join("BISECT_TERMS")).unwrap_or_default();
    let mut lines = text.lines().map(|l| l.trim().to_owned());
    match (lines.next(), lines.next()) {
        (Some(bad), Some(good)) if !bad.is_empty() && !good.is_empty() => (bad, good),
        _ => ("bad".to_owned(), "good".to_owned()),
    }
}

fn commits(dir: &Path, revs: &[&str]) -> Result<Vec<Commit>> {
    let mut args = vec![
        "log",
        "-z",
        "--no-show-signature",
        "--format=%H%x1f%s%x1f%an",
    ];
    args.extend(revs);
    let out = cli::read(dir, &args)?;
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter_map(|record| {
            let mut fields = record.trim_matches('\n').splitn(3, '\x1f');
            Some(Commit {
                id: fields.next().filter(|id| !id.is_empty())?.to_owned(),
                summary: fields.next()?.to_owned(),
                author: fields.next()?.to_owned(),
            })
        })
        .collect())
}

/// Starts looking for what broke between `good`, which works, and `bad`,
/// which doesn't, and checks out the first commit to try.
pub fn start(dir: &Path, good: &str, bad: &str) -> Result<()> {
    if state(dir)?.is_some() {
        bail!("A search for a broken commit is already going on. Stop it first.");
    }
    merge::ready(dir)?;
    let good = merge::commit_of(dir, good)?;
    let bad = merge::commit_of(dir, bad)?;
    if good == bad {
        bail!("That's the same commit twice. Pick one that works and a later one that doesn't.");
    }
    if cli::read(dir, &["merge-base", "--is-ancestor", &bad, &good]).is_ok() {
        bail!("The commit that works has to come before the one that doesn't.");
    }
    if let Err(e) = cli::write(dir, &["bisect", "start", &bad, &good], None) {
        // It can fail after it has begun, and leave it at that.
        let _ = cli::write(dir, &["bisect", "reset"], None);
        return Err(e);
    }
    Ok(())
}

/// Says of commit `id`, or of the one to try, whether it works, and
/// checks out the next to try unless that settles it.
pub fn mark(dir: &Path, verdict: Verdict, id: Option<&str>) -> Result<()> {
    let Some(now) = state(dir)? else {
        bail!("The search for a broken commit is over.");
    };
    let (bad, good) = terms(&merge::git_dir(dir)?);
    let id = merge::commit_of(dir, id.unwrap_or(next_to_try(now.checked_out)))?;
    let word = match verdict {
        Verdict::Good => &good,
        Verdict::Bad => &bad,
        Verdict::Skip => "skip",
    };
    // Exit code 2: all that are left were skipped, which `state` tells.
    cli::run(dir, Access::Write, &["bisect", word, &id], None, &[2])?;
    Ok(())
}

/// Ends the bisect, and checks out what was checked out before it.
pub fn stop(dir: &Path) -> Result<()> {
    cli::write(dir, &["bisect", "reset"], None)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::git::status;
    use crate::git::test_support::{commit, git, temp_repo};

    /// Ten commits, "c1" to "c10", of which the seventh broke it.
    fn broken(name: &str) -> PathBuf {
        let dir = temp_repo(name);
        for i in 1..=10 {
            let text = if i < 7 { "fine" } else { "broken" };
            let text = format!("{text} {i}\n");
            commit(&dir, "a.txt", &text, &format!("c{i}"), 1_000 + i);
        }
        dir
    }

    fn rev(dir: &Path, name: &str) -> String {
        git(dir, &["rev-parse", name])
    }

    #[test]
    fn finds_the_commit_that_broke_it() {
        let dir = broken("bisect");
        assert_eq!(state(&dir).unwrap(), None);
        start(&dir, &rev(&dir, "HEAD~9"), "main").unwrap();
        let first = status::read(&dir).unwrap().bisect.unwrap();
        assert_eq!(first.start, "main");
        assert_eq!(first.left, Some(9));
        let mut tried = 0;
        let found = loop {
            let now = state(&dir).unwrap().unwrap();
            if let Some(found) = now.found {
                break found;
            }
            assert!(now.tries > 0);
            tried += 1;
            assert!(tried < 6);
            let works = fs::read_to_string(dir.join("a.txt"))
                .unwrap()
                .starts_with("fine");
            let verdict = if works { Verdict::Good } else { Verdict::Bad };
            mark(&dir, verdict, None).unwrap();
        };
        assert_eq!(found.summary, "c7");
        stop(&dir).unwrap();
        assert_eq!(state(&dir).unwrap(), None);
        assert_eq!(git(&dir, &["branch", "--show-current"]), "main");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lists_what_it_can_be_when_the_rest_was_skipped() {
        let dir = broken("bisect-skip");
        start(&dir, &rev(&dir, "HEAD~3"), "main").unwrap();
        mark(&dir, Verdict::Skip, None).unwrap();
        assert!(state(&dir).unwrap().unwrap().suspects.is_empty());
        mark(&dir, Verdict::Skip, None).unwrap();
        let now = state(&dir).unwrap().unwrap();
        assert_eq!(now.found, None);
        let names: Vec<&str> = now.suspects.iter().map(|c| c.summary.as_str()).collect();
        assert_eq!(names, ["c10", "c9", "c8"]);
        stop(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn shows_one_started_in_a_terminal_with_words_of_its_own() {
        let dir = broken("bisect-terms");
        git(&dir, &["bisect", "start", "--term-old=ok", "--term-new=no"]);
        let now = state(&dir).unwrap().unwrap();
        assert_eq!((now.left, now.found), (None, None));
        mark(&dir, Verdict::Bad, None).unwrap();
        mark(&dir, Verdict::Good, Some(&rev(&dir, "main~2"))).unwrap();
        assert_eq!(state(&dir).unwrap().unwrap().current.summary, "c9");
        mark(&dir, Verdict::Good, None).unwrap();
        assert_eq!(state(&dir).unwrap().unwrap().found.unwrap().summary, "c10");
        stop(&dir).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_what_it_cannot_search() {
        let dir = broken("bisect-refuse");
        let err = |good: &str, bad: &str| start(&dir, good, bad).unwrap_err().to_string();
        assert!(err("main", "main").contains("same commit"));
        assert!(err("main", "main~3").contains("has to come before"));
        assert!(mark(&dir, Verdict::Good, None).is_err());
        fs::write(dir.join("a.txt"), "edited\n").unwrap();
        assert!(err("main~3", "main").contains("uncommitted changes"));
        assert_eq!(state(&dir).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn tries_where_two_branches_parted_first() {
        let dir = broken("bisect-parted");
        git(&dir, &["switch", "-q", "-c", "side", "main~7"]);
        commit(&dir, "b.txt", "b\n", "side", 5_000);
        start(&dir, "side", "main").unwrap();
        let now = state(&dir).unwrap().unwrap();
        assert_eq!(now.current.summary, "c3");
        assert_eq!(now.found, None);
        mark(&dir, Verdict::Good, None).unwrap();
        assert!(state(&dir).unwrap().unwrap().tries > 0);
        stop(&dir).unwrap();
        assert_eq!(git(&dir, &["branch", "--show-current"]), "side");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn follows_a_bisect_limited_to_paths_or_first_parents() {
        let dir = broken("bisect-paths");
        commit(&dir, "it's b.txt", "b\n", "c11", 2_000);
        commit(&dir, "a.txt", "c12\n", "c12", 2_001);
        let good = rev(&dir, "HEAD~11");
        git(
            &dir,
            &["bisect", "start", "main", &good, "--", "it's b.txt"],
        );
        let now = state(&dir).unwrap().unwrap();
        assert_eq!(now.left, Some(1));
        stop(&dir).unwrap();

        git(&dir, &["switch", "-q", "-c", "side", &good]);
        for i in 0..4 {
            commit(&dir, "side.txt", &format!("{i}\n"), "side", 1_100 + i);
        }
        git(&dir, &["switch", "-q", "main"]);
        git(&dir, &["merge", "-q", "--no-ff", "-m", "merge", "side"]);
        git(&dir, &["bisect", "start", "--first-parent", "main", &good]);
        // The merge and the eleven before it, without the side branch.
        assert_eq!(state(&dir).unwrap().unwrap().left, Some(12));
        stop(&dir).unwrap();
    }

    #[test]
    fn follows_a_bisect_that_checks_nothing_out() {
        let dir = broken("bisect-no-checkout");
        let head = rev(&dir, "HEAD");
        let good = rev(&dir, "HEAD~9");
        git(&dir, &["bisect", "start", "--no-checkout", "main", &good]);
        let now = state(&dir).unwrap().unwrap();
        assert!(!now.checked_out && now.current.id != head);
        mark(&dir, Verdict::Good, None).unwrap();
        assert!(state(&dir).unwrap().unwrap().left < now.left);
        assert_eq!(rev(&dir, "HEAD"), head);
        stop(&dir).unwrap();
    }

    #[test]
    fn can_still_be_stopped_after_a_contradiction() {
        let dir = broken("bisect-contradiction");
        start(&dir, &rev(&dir, "main~9"), "main~2").unwrap();
        assert!(mark(&dir, Verdict::Good, Some("main")).is_err());
        let now = status::read(&dir).unwrap().bisect.unwrap();
        assert!(now.contradiction);
        stop(&dir).unwrap();
        assert_eq!(state(&dir).unwrap(), None);
    }

    #[test]
    fn tries_the_last_one_that_changed_the_paths() {
        let dir = temp_repo("bisect-last-path");
        for (i, file) in ["a.txt", "b.txt", "a.txt", "a.txt"].iter().enumerate() {
            commit(
                &dir,
                file,
                &format!("{i}\n"),
                &format!("c{i}"),
                1_000 + u32::try_from(i).unwrap(),
            );
        }
        let good = rev(&dir, "HEAD~3");
        let begin = || git(&dir, &["bisect", "start", "main", &good, "--", "b.txt"]);
        begin();
        let now = state(&dir).unwrap().unwrap();
        assert_eq!((now.current.summary.as_str(), now.found), ("c1", None));
        assert!(now.tries > 0);
        mark(&dir, Verdict::Bad, None).unwrap();
        let now = state(&dir).unwrap().unwrap();
        assert_eq!(now.found.unwrap().summary, "c1");
        stop(&dir).unwrap();

        // It wasn't that one either.
        begin();
        let _ = mark(&dir, Verdict::Good, None);
        let now = state(&dir).unwrap().unwrap();
        assert!(now.contradiction && now.found.is_none());
        stop(&dir).unwrap();
    }
}
