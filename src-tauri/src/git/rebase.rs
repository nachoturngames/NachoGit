//! Interactive rebase: editing the commits after one of HEAD's ancestors
//! (reordering, rewording, squashing, dropping) by running `git rebase -i`
//! with a todo list NachoGit writes. A rebase that stops on conflicts is
//! finished like any other (see [`merge::resolve`]).

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};

use super::cli;
use super::merge::{self, OperationKind, Outcome};
use super::status;

/// The most commits the editor lists.
const MAX_COMMITS: usize = 500;

/// The message of the commit [`fixup`] makes of what's staged, to merge it.
/// It's of no use to anyone afterwards.
pub(super) const STAGED: &str = "nachogit: staged for a fixup";

/// The commits an interactive rebase from `base` would replay.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebasePlan {
    /// The branch checked out, which the rebase rewrites.
    pub branch: String,
    /// The commit they're replayed onto, which stays as it is.
    pub base: String,
    pub base_summary: String,
    /// Oldest first, the order git replays them in.
    pub commits: Vec<PlanCommit>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanCommit {
    pub id: String,
    pub summary: String,
    /// The whole message, for rewording.
    pub message: String,
    pub author: String,
    /// Author time, in seconds since the epoch.
    pub time: i64,
}

/// What to do with a commit.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Pick,
    /// Keep it with a new message.
    Reword,
    /// Meld it into the commit before, keeping both messages.
    Squash,
    /// Meld it into the commit before, keeping only that one's message.
    Fixup,
    Drop,
}

/// One line of the todo list.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TodoItem {
    pub id: String,
    pub action: Action,
    /// The new message, for `Reword`.
    pub message: Option<String>,
}

/// The branch checked out, or an error saying one must be.
fn checked_out_branch(dir: &Path) -> Result<String> {
    // The full name, not --short: with a tag of the same name, that's
    // "heads/main".
    let out = cli::read(dir, &["symbolic-ref", "-q", "HEAD"]).unwrap_or_default();
    match String::from_utf8_lossy(&out)
        .trim()
        .strip_prefix("refs/heads/")
    {
        Some(name) if !name.is_empty() => Ok(name.to_owned()),
        _ => bail!("Check out a branch first: interactive rebase rewrites the branch checked out."),
    }
}

/// What an interactive rebase from `base` would replay: the commits on the
/// branch checked out since `base`, which must be one of HEAD's ancestors.
/// Refuses a range with a merge in it, which this rebase would flatten.
pub fn plan(dir: &Path, base: &str) -> Result<RebasePlan> {
    let branch = checked_out_branch(dir)?;
    let base = merge::commit_of(dir, base)?;
    let head = merge::commit_of(dir, "HEAD")?;
    if base == head {
        bail!("There are no commits after this one on {branch} to edit.");
    }
    if cli::read(dir, &["merge-base", "--is-ancestor", &base, &head]).is_err() {
        bail!("That commit isn't on {branch}: pick one of the commits it's built on.");
    }
    let range = format!("{base}..{head}");
    let merges = cli::read(dir, &["rev-list", "--merges", "--count", &range])?;
    if String::from_utf8_lossy(&merges).trim() != "0" {
        bail!(
            "There's a merge among the commits after this one. Interactive rebase can only \
             edit a straight line of commits: pick a commit after the merge."
        );
    }
    let count = format!("--max-count={}", MAX_COMMITS + 1);
    let out = cli::read(
        dir,
        &[
            "log",
            "--no-show-signature",
            "-z",
            "--topo-order",
            &count,
            "--format=%H%x1f%an%x1f%at%x1f%B",
            &range,
        ],
    )?;
    let mut commits: Vec<PlanCommit> = String::from_utf8_lossy(&out)
        .split('\0')
        .filter(|r| !r.is_empty())
        .filter_map(|record| {
            let mut f = record.splitn(4, '\x1f');
            let id = f.next()?.trim_start_matches('\n').to_owned();
            let author = f.next()?.to_owned();
            let time = f.next()?.parse().unwrap_or(0);
            let message = f.next()?.trim_end().to_owned();
            let summary = message.lines().next().unwrap_or("").to_owned();
            Some(PlanCommit {
                id,
                summary,
                message,
                author,
                time,
            })
        })
        .collect();
    if commits.len() > MAX_COMMITS {
        bail!(
            "There are more than {MAX_COMMITS} commits after this one. Pick a later commit to \
             start from."
        );
    }
    commits.reverse();
    let base_summary = String::from_utf8_lossy(&cli::read(
        dir,
        &["log", "--no-show-signature", "-1", "--format=%s", &base],
    )?)
    .trim()
    .to_owned();
    Ok(RebasePlan {
        branch,
        base,
        base_summary,
        commits,
    })
}

/// Quotes `s` for the POSIX shell git runs editors and `exec` lines with
/// (Git for Windows brings one).
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Checks `todo` against the commits it must cover, and writes git's todo
/// list for it.
fn todo_text(plan: &[String], todo: &[TodoItem]) -> Result<String> {
    let mut wanted: Vec<&str> = plan.iter().map(String::as_str).collect();
    let mut given: Vec<&str> = todo.iter().map(|t| t.id.as_str()).collect();
    wanted.sort_unstable();
    given.sort_unstable();
    if wanted != given {
        bail!("The branch has changed since the list was made. Close it and start again.");
    }
    let mut lines = Vec::new();
    let mut kept_any = false;
    for item in todo {
        let id = &item.id;
        let verb = match item.action {
            Action::Pick => "pick",
            Action::Reword => "reword",
            Action::Squash => "squash",
            Action::Fixup => "fixup",
            Action::Drop => "drop",
        };
        match item.action {
            Action::Squash | Action::Fixup if !kept_any => bail!(
                "The first commit kept can't be squashed or fixed up: there's no commit \
                 before it to meld it into."
            ),
            Action::Reword if new_message(item).is_empty() => {
                bail!("A reworded commit needs a message.")
            }
            Action::Pick | Action::Reword => kept_any = true,
            _ => {}
        }
        lines.push(format!("{verb} {id}"));
    }
    lines.push(String::new());
    Ok(lines.join("\n"))
}

fn new_message(item: &TodoItem) -> &str {
    item.message.as_deref().unwrap_or("").trim()
}

/// Where NachoGit keeps a rebase's todo list, new messages and editor, in
/// the git directory: a rebase that stops is continued later.
fn work_dir(dir: &Path) -> Result<PathBuf> {
    Ok(merge::git_dir(dir)?.join("nachogit-rebase"))
}

fn slashed(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// The editor git runs on messages during the rebase. When the last todo
/// line done is a reword, it puts that commit's new message in place;
/// otherwise, as for a squash's combined message, it keeps git's own. So a
/// reworded commit that's skipped takes its new message with it.
fn editor_script(git_dir: &Path, work: &Path) -> String {
    let done = sh_quote(&slashed(&git_dir.join("rebase-merge").join("done")));
    let work = sh_quote(&slashed(work));
    format!(
        r#"# NachoGit's message editor for an interactive rebase. $1 is the message file.
last=$(tail -n 1 {done} 2>/dev/null)
cmd=${{last%% *}}
rest=${{last#* }}
sha=${{rest%% *}}
case "$cmd" in reword|r) ;; *) exit 0 ;; esac
[ -n "$sha" ] || exit 0
for f in {work}/message-*; do
  case "${{f##*/message-}}" in "$sha"*) cat "$f" > "$1"; exit $? ;; esac
done
exit 0
"#
    )
}

/// The editor to continue a stopped interactive rebase with, if NachoGit
/// started it: one that still has new messages to put in.
pub(super) fn message_editor(dir: &Path) -> Option<String> {
    let git_dir = merge::git_dir(dir).ok()?;
    let work = git_dir.join("nachogit-rebase");
    let started = fs::read_to_string(work.join("orig-head")).ok()?;
    let now = fs::read_to_string(git_dir.join("rebase-merge").join("orig-head")).ok()?;
    (started.trim() == now.trim())
        .then(|| format!("sh {}", sh_quote(&slashed(&work.join("editor.sh")))))
}

/// Removes what [`run`] kept for a rebase once it's no longer in progress.
pub(super) fn clean_up(dir: &Path) {
    if let Ok(None) = merge::in_progress(dir)
        && let Ok(work) = work_dir(dir)
    {
        let _ = fs::remove_dir_all(work);
    }
}

/// Rebases `branch`, which must be checked out, onto `base` as `todo`
/// says, oldest first. `todo` must name every commit [`plan`] lists, each
/// once.
pub fn run(dir: &Path, branch: &str, base: &str, todo: &[TodoItem]) -> Result<Outcome> {
    let plan = plan(dir, base)?;
    if plan.branch != branch {
        bail!(
            "{branch} is no longer checked out: {} is. Close the list and start again.",
            plan.branch
        );
    }
    merge::ready(dir)?;
    let ids: Vec<String> = plan.commits.iter().map(|c| c.id.clone()).collect();
    let text = todo_text(&ids, todo)?;

    let git_dir = merge::git_dir(dir)?;
    let work = work_dir(dir)?;
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work)?;
    for item in todo.iter().filter(|t| t.action == Action::Reword) {
        fs::write(
            work.join(format!("message-{}", item.id)),
            format!("{}\n", new_message(item)),
        )?;
    }
    fs::write(work.join("todo"), text)?;
    fs::write(work.join("editor.sh"), editor_script(&git_dir, &work))?;
    // Ties the messages to this rebase, which git notes the same way.
    fs::write(work.join("orig-head"), merge::commit_of(dir, "HEAD")?)?;

    let sequence_editor = format!("cp {}", sh_quote(&slashed(&work.join("todo"))));
    let editor = format!("sh {}", sh_quote(&slashed(&work.join("editor.sh"))));
    // The list is exactly what was chosen: none of the user's settings that
    // add to it or shorten it.
    let args = [
        "-c",
        "rebase.autoSquash=false",
        "-c",
        "rebase.updateRefs=false",
        "-c",
        "rebase.missingCommitsCheck=ignore",
        "-c",
        "rebase.abbreviateCommands=false",
        "rebase",
        "-i",
        &plan.base,
    ];
    let result = cli::write_rebase(dir, &args, &editor, Some(&sequence_editor));
    clean_up(dir);
    if let Err(e) = result {
        return match merge::stopped(dir, OperationKind::Rebase)? {
            Some(conflicts) => Ok(conflicts),
            None => Err(e),
        };
    }
    Ok(Outcome::Rebased)
}

/// Melds what's staged into commit `id`, an earlier one on `branch`, which
/// must be checked out. If a later commit is in the way, that's the error and
/// nothing has changed.
///
/// The new commits are made beside the old ones and the branch is only moved
/// to them at the end, rather than by a rebase in the working folder. The
/// files there don't have to change: with the staged changes committed, the
/// branch has the same ones either way. A rebase would go through every
/// commit's files in between, and could stop halfway, or delete a local file
/// that an earlier commit still had.
pub fn fixup(dir: &Path, id: &str, branch: &str) -> Result<()> {
    if !cli::git_at_least(2, 40) {
        bail!("Adding to an earlier commit needs Git 2.40 or newer. Update Git and try again.");
    }
    let id = merge::commit_of(dir, id)?;
    let st = status::read(dir)?;
    if let Some(op) = &st.operation {
        bail!("Finish or abort the {} in progress first.", op.kind.noun());
    }
    if !st.conflicted.is_empty() {
        bail!("Resolve the conflicts first.");
    }
    if st.staged.is_empty() {
        bail!("Nothing is staged. Stage the changes that belong in that commit first.");
    }
    let before = merge::commit_of(dir, "HEAD")?;
    let parent = cli::run(
        dir,
        cli::Access::Read,
        &["rev-parse", "-q", "--verify", &format!("{id}^")],
        None,
        &[1],
    )?;
    let parent = text(&parent);
    if parent.is_empty() {
        bail!("That's the first commit of the repository, which can't be fixed up this way.");
    }
    // Says what's wrong before anything is changed.
    let plan = plan(dir, &parent)?;
    if plan.branch != branch {
        bail!("{branch} is no longer checked out: {} is.", plan.branch);
    }
    // The commit before it can be on the branch when it isn't.
    let Some(at) = plan.commits.iter().position(|c| c.id == id) else {
        bail!("That commit isn't on {branch}.");
    };

    // It may well change what's staged, so before looking at that.
    let hook = ["hook", "run", "--ignore-missing", "pre-commit"];
    cli::write_no_editor(dir, &hook)?;
    let staged = text(&cli::write(dir, &["write-tree"], None)?);
    let head_tree = tree_of(dir, &before)?;
    if staged == head_tree {
        bail!("Nothing is staged any more. Stage the changes that belong in that commit first.");
    }
    let in_the_way = || {
        anyhow!(
            "A later commit changes the same lines, so the staged changes can't go into that \
             commit by themselves. Nothing was changed."
        )
    };
    // Merging takes commits, so what's staged has to be one for a moment.
    let args = ["commit-tree", &staged, "-p", &before, "-m", STAGED];
    let staged_commit = text(&cli::write(dir, &args, None)?);
    let fixed = replayed(dir, &before, &id, &staged_commit)?.ok_or_else(in_the_way)?;
    if fixed == tree_of(dir, &parent)? {
        bail!(
            "The staged changes take back everything that commit did, which would leave it \
             empty. Drop the commit instead."
        );
    }
    let sign = cli::run(
        dir,
        cli::Access::Read,
        &["config", "--type=bool", "--get", "commit.gpgSign"],
        None,
        &[1],
    )?;
    let sign = text(&sign) == "true";
    let mut last = rewritten(dir, &id, &fixed, &parent, sign)?;
    for commit in &plan.commits[at + 1..] {
        let onto = format!("{}^", commit.id);
        let tree = replayed(dir, &onto, &last, &commit.id)?.ok_or_else(in_the_way)?;
        last = rewritten(dir, &commit.id, &tree, &last, sign)?;
    }
    // Only the order of the changes differs, so the files must not.
    if tree_of(dir, &last)? != staged {
        return Err(in_the_way());
    }
    // Fails if the branch has moved meanwhile.
    let reason = format!("fixup: {}", plan.commits[at].summary);
    let args = ["update-ref", "-m", &reason, "HEAD", &last, &before];
    cli::write(dir, &args, None)?;
    Ok(())
}

fn text(out: &[u8]) -> String {
    String::from_utf8_lossy(out).trim().to_owned()
}

fn tree_of(dir: &Path, rev: &str) -> Result<String> {
    let args = ["rev-parse", "--verify", &format!("{rev}^{{tree}}")];
    Ok(text(&cli::read(dir, &args)?))
}

/// The files of `onto` with what `commit` changed since `base`, as a tree, or
/// None if those conflict.
fn replayed(dir: &Path, base: &str, onto: &str, commit: &str) -> Result<Option<String>> {
    let base = format!("--merge-base={base}");
    let args = [
        "merge-tree",
        "--write-tree",
        "--no-messages",
        "--name-only",
        &base,
        onto,
        commit,
    ];
    // Exit code 1: they conflict, and the files that do come after the tree.
    let out = text(&cli::run(dir, cli::Access::Write, &args, None, &[1])?);
    let mut lines = out.lines();
    let tree = lines.next().unwrap_or_default().to_owned();
    Ok(lines.next().is_none().then_some(tree))
}

/// Commit `id` again, with other files and another parent.
fn rewritten(dir: &Path, id: &str, tree: &str, parent: &str, sign: bool) -> Result<String> {
    let raw = cli::read(dir, &["cat-file", "commit", id])?;
    let short = &id[..7];
    let Ok(raw) = std::str::from_utf8(&raw) else {
        bail!("NachoGit can't make {short} again: its message or author isn't in UTF-8.");
    };
    let (headers, message) = raw.split_once("\n\n").unwrap_or((raw, ""));
    // `author Ana <ana@example.com> 1700000000 +0100`
    let author = headers
        .lines()
        .find_map(|line| line.strip_prefix("author "))
        .and_then(|line| {
            let (name, rest) = line.split_once(" <")?;
            let (email, date) = rest.rsplit_once("> ")?;
            Some(cli::Author { name, email, date })
        });
    let Some(author) = author else {
        bail!("NachoGit can't make {short} again: it doesn't say who wrote it.");
    };
    let mut args = vec!["commit-tree", tree, "-p", parent, "-F", "-"];
    if sign {
        args.push("-S");
    }
    Ok(text(&cli::commit_tree(dir, &args, message, &author)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use crate::git::undo;
    use std::path::PathBuf;

    fn item(id: &str, action: Action) -> TodoItem {
        TodoItem {
            id: id.into(),
            action,
            message: None,
        }
    }

    #[test]
    fn writes_the_todo_list() {
        let plan = ["a", "b", "c", "d"].map(String::from);
        let mut reword = item("a", Action::Reword);
        reword.message = Some("New".into());
        let todo = [
            reword,
            item("c", Action::Squash),
            item("b", Action::Drop),
            item("d", Action::Fixup),
        ];
        let text = todo_text(&plan, &todo).unwrap();
        assert_eq!(text, "reword a\nsquash c\ndrop b\nfixup d\n");
    }

    #[test]
    fn refuses_a_list_that_doesnt_match() {
        let plan = ["a", "b"].map(String::from);
        assert!(todo_text(&plan, &[item("a", Action::Pick)]).is_err());
        let twice = [item("a", Action::Pick), item("a", Action::Pick)];
        assert!(todo_text(&plan, &twice).is_err());
    }

    #[test]
    fn refuses_squashing_the_first_kept_commit() {
        let plan = ["a", "b"].map(String::from);
        let todo = [item("a", Action::Drop), item("b", Action::Fixup)];
        let e = todo_text(&plan, &todo).unwrap_err();
        assert!(e.to_string().contains("can't be squashed"));
    }

    #[test]
    fn refuses_an_empty_new_message() {
        let plan = ["a"].map(String::from);
        let mut reword = item("a", Action::Reword);
        reword.message = Some("  \n".into());
        assert!(todo_text(&plan, &[reword]).is_err());
    }

    /// main: base, then one, two, three, each adding its own file.
    fn line(name: &str) -> (PathBuf, String, Vec<String>) {
        let dir = temp_repo(name);
        commit(&dir, "base.txt", "base\n", "base", 1_000);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        let mut ids = Vec::new();
        for (i, n) in ["one", "two", "three"].iter().enumerate() {
            commit(
                &dir,
                &format!("{n}.txt"),
                &format!("{n}\n"),
                n,
                2_000 + i as u32,
            );
            ids.push(git(&dir, &["rev-parse", "HEAD"]));
        }
        (dir, base, ids)
    }

    fn messages(dir: &Path) -> Vec<String> {
        git(dir, &["log", "--format=%B%x00", "refs/heads/main"])
            .split('\0')
            .map(|m| m.trim().to_owned())
            .filter(|m| !m.is_empty())
            .collect()
    }

    fn files(dir: &Path) -> String {
        git(dir, &["ls-tree", "--name-only", "refs/heads/main"])
    }

    #[test]
    fn plans_the_commits_after_the_base_oldest_first() {
        let (dir, base, ids) = line("irebase-plan");
        let plan = plan(&dir, &base).unwrap();
        assert_eq!(plan.branch, "main");
        assert_eq!(plan.base_summary, "base");
        let got: Vec<_> = plan
            .commits
            .iter()
            .map(|c| (c.id.clone(), c.summary.clone()))
            .collect();
        let want: Vec<_> = ids
            .into_iter()
            .zip(["one", "two", "three"].map(String::from))
            .collect();
        assert_eq!(got, want);
    }

    #[test]
    fn refuses_what_it_cant_plan() {
        let (dir, base, ids) = line("irebase-refuse");
        let e = plan(&dir, &ids[2]).unwrap_err().to_string();
        assert!(e.contains("no commits after"), "{e}");
        git(&dir, &["switch", "-q", "-c", "side", &base]);
        commit(&dir, "side.txt", "side\n", "side", 5_000);
        let e = plan(&dir, &ids[0]).unwrap_err().to_string();
        assert!(e.contains("isn't on side"), "{e}");
        git(&dir, &["switch", "-q", "main"]);
        git(
            &dir,
            &["merge", "-q", "--no-ff", "-m", "merge side", "side"],
        );
        let e = plan(&dir, &base).unwrap_err().to_string();
        assert!(e.contains("merge among"), "{e}");
        git(&dir, &["switch", "-q", "--detach", "main"]);
        let e = plan(&dir, &base).unwrap_err().to_string();
        assert!(e.contains("Check out a branch"), "{e}");
    }

    #[test]
    fn reorders_drops_squashes_and_rewords() {
        // A quote and a space in the path, which the editor command must survive.
        let (dir, base, ids) = line("irebase it's");
        let todo = [
            TodoItem {
                id: ids[2].clone(),
                action: Action::Reword,
                message: Some("Three, reworded\n\nWith a body.".into()),
            },
            item(&ids[0], Action::Fixup),
            item(&ids[1], Action::Drop),
        ];
        let done = undo::interactive_rebase(&dir, "main", &base, &todo).unwrap();
        assert_eq!(done.outcome, Outcome::Rebased);
        assert_eq!(messages(&dir), ["Three, reworded\n\nWith a body.", "base"]);
        assert_eq!(files(&dir), "base.txt\none.txt\nthree.txt");

        // Undo puts the branch back as it was.
        let step = done.step.expect("an undo step");
        undo::undo(&dir, &step, false).unwrap();
        assert_eq!(git(&dir, &["rev-parse", "main"]), ids[2]);
    }

    #[test]
    fn squash_keeps_both_messages() {
        let (dir, base, ids) = line("irebase-squash");
        let todo = [
            item(&ids[0], Action::Pick),
            item(&ids[1], Action::Squash),
            item(&ids[2], Action::Pick),
        ];
        undo::interactive_rebase(&dir, "main", &base, &todo).unwrap();
        assert_eq!(messages(&dir), ["three", "one\n\ntwo", "base"]);
    }

    #[test]
    fn stops_on_conflicts_and_rewords_once_continued() {
        let dir = temp_repo("irebase-conflict");
        commit(&dir, "a.txt", "base\n", "base", 1_000);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "one\n", "one", 2_000);
        let one = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "two\n", "two", 3_000);
        let two = git(&dir, &["rev-parse", "HEAD"]);
        // Two first: it changes a line one hasn't written yet.
        let todo = [
            TodoItem {
                id: two.clone(),
                action: Action::Reword,
                message: Some("Two first".into()),
            },
            item(&one, Action::Pick),
        ];
        let stopped = undo::interactive_rebase(&dir, "main", &base, &todo).unwrap();
        assert_eq!(
            stopped.outcome,
            Outcome::Conflicts {
                files: vec!["a.txt".into()]
            }
        );
        assert!(stopped.step.is_none());
        std::fs::write(dir.join("a.txt"), "two\n").unwrap();
        let next =
            undo::resolve_operation(&dir, OperationKind::Rebase, merge::Step::Continue).unwrap();
        // One now conflicts with two in turn.
        assert!(
            matches!(next.outcome, Outcome::Conflicts { .. }),
            "{next:?}"
        );
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        let done =
            undo::resolve_operation(&dir, OperationKind::Rebase, merge::Step::Continue).unwrap();
        assert_eq!(done.outcome, Outcome::Rebased);
        assert_eq!(messages(&dir), ["one", "Two first", "base"]);
        assert!(done.step.is_some());
    }

    #[test]
    fn refuses_with_uncommitted_changes() {
        let (dir, base, ids) = line("irebase-dirty");
        std::fs::write(dir.join("one.txt"), "changed\n").unwrap();
        let todo: Vec<_> = ids.iter().map(|i| item(i, Action::Pick)).collect();
        let e = undo::interactive_rebase(&dir, "main", &base, &todo)
            .unwrap_err()
            .to_string();
        assert!(e.contains("uncommitted"), "{e}");
    }

    fn reword(id: &str, message: &str) -> TodoItem {
        TodoItem {
            id: id.into(),
            action: Action::Reword,
            message: Some(message.into()),
        }
    }

    /// base, then one and two, each rewriting a.txt.
    fn clashing(name: &str) -> (PathBuf, String, String, String) {
        let dir = temp_repo(name);
        commit(&dir, "a.txt", "base\n", "base", 1_000);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "one\n", "one", 2_000);
        let one = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "two\n", "two", 3_000);
        let two = git(&dir, &["rev-parse", "HEAD"]);
        (dir, base, one, two)
    }

    #[test]
    fn skipping_a_reworded_commit_leaves_the_others_alone() {
        let (dir, base, one, two) = clashing("irebase-skip");
        let todo = [reword(&two, "Two first"), item(&one, Action::Pick)];
        let stopped = undo::interactive_rebase(&dir, "main", &base, &todo).unwrap();
        assert!(matches!(stopped.outcome, Outcome::Conflicts { .. }));
        let done = undo::resolve_operation(&dir, OperationKind::Rebase, merge::Step::Skip).unwrap();
        assert_eq!(done.outcome, Outcome::Rebased);
        // Two is gone with its new message; base keeps its own.
        assert_eq!(messages(&dir), ["one", "base"]);
        assert_eq!(git(&dir, &["rev-parse", "main~1"]), base);
        assert!(!work_dir(&dir).unwrap().exists());
    }

    #[test]
    fn squashing_into_a_reworded_commit_keeps_both_messages() {
        let (dir, base, ids) = line("irebase-squash-reword");
        let todo = [
            reword(&ids[0], "One, reworded"),
            item(&ids[1], Action::Squash),
            item(&ids[2], Action::Pick),
        ];
        undo::interactive_rebase(&dir, "main", &base, &todo).unwrap();
        assert_eq!(messages(&dir), ["three", "One, reworded\n\ntwo", "base"]);
    }

    #[test]
    fn undoes_a_branch_that_shares_its_name_with_a_tag() {
        let (dir, base, ids) = line("irebase-tag");
        git(&dir, &["tag", "main", &base]);
        let todo = [
            item(&ids[0], Action::Pick),
            item(&ids[1], Action::Drop),
            item(&ids[2], Action::Pick),
        ];
        let done = undo::interactive_rebase(&dir, "main", &base, &todo).unwrap();
        assert_eq!(files(&dir), "base.txt\none.txt\nthree.txt");
        undo::undo(&dir, &done.step.expect("an undo step"), false).unwrap();
        assert_eq!(git(&dir, &["rev-parse", "refs/heads/main"]), ids[2]);
    }

    #[test]
    fn refuses_once_another_branch_is_checked_out() {
        let (dir, base, ids) = line("irebase-switched");
        git(&dir, &["switch", "-q", "-c", "other"]);
        let todo: Vec<_> = ids.iter().map(|i| item(i, Action::Pick)).collect();
        let e = undo::interactive_rebase(&dir, "main", &base, &todo)
            .unwrap_err()
            .to_string();
        assert!(e.contains("main is no longer checked out"), "{e}");
    }

    /// Three commits to `a.txt` and `b.txt`, and the id of the second.
    fn to_fix(name: &str) -> (PathBuf, String) {
        let dir = temp_repo(name);
        commit(&dir, "a.txt", "one\n", "first", 1);
        commit(&dir, "a.txt", "one\ntwo\n", "second", 2);
        let second = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "b.txt", "b\n", "third", 3);
        (dir, second)
    }

    #[test]
    fn fixes_up_an_earlier_commit_with_what_is_staged() {
        let (dir, second) = to_fix("fixup");
        fs::write(dir.join("a.txt"), "one\ntwo fixed\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        // Not staged, so it stays as it is.
        fs::write(dir.join("b.txt"), "b edited\n").unwrap();
        let step = undo::fixup(&dir, &second, "main").unwrap().unwrap();
        assert_eq!(git(&dir, &["log", "--format=%s"]), "third\nsecond\nfirst");
        assert_eq!(git(&dir, &["show", "HEAD~1:a.txt"]), "one\ntwo fixed");
        assert_eq!(git(&dir, &["status", "--short"]), "M b.txt");
        assert_eq!(git(&dir, &["stash", "list"]), "");

        undo::undo(&dir, &step, false).unwrap();
        assert_eq!(git(&dir, &["rev-parse", "HEAD~1"]), second);
        assert_eq!(git(&dir, &["status", "--short"]), "M  a.txt\n M b.txt");
        undo::redo(&dir, &step, false).unwrap();
        assert_eq!(git(&dir, &["show", "HEAD~1:a.txt"]), "one\ntwo fixed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fixes_up_the_last_commit_by_amending_it() {
        let (dir, _) = to_fix("fixup-head");
        fs::write(dir.join("b.txt"), "b2\n").unwrap();
        git(&dir, &["add", "b.txt"]);
        undo::fixup(&dir, "HEAD", "main").unwrap().unwrap();
        assert_eq!(git(&dir, &["log", "--format=%s"]), "third\nsecond\nfirst");
        assert_eq!(git(&dir, &["show", "HEAD:b.txt"]), "b2");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn puts_everything_back_when_a_fixup_conflicts() {
        let (dir, second) = to_fix("fixup-conflict");
        commit(&dir, "a.txt", "one\ntwo\nthree\n", "fourth", 4);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        fs::write(dir.join("a.txt"), "one\ntwo\nthree!\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        fs::write(dir.join("b.txt"), "b edited\n").unwrap();
        let err = undo::fixup(&dir, &second, "main").unwrap_err().to_string();
        assert!(err.contains("Nothing was changed"), "{err}");
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head);
        assert_eq!(git(&dir, &["status", "--short"]), "M  a.txt\n M b.txt");
        assert_eq!(git(&dir, &["stash", "list"]), "");
        assert!(!dir.join(".git/nachogit-rebase").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_a_fixup_it_cannot_do() {
        let (dir, second) = to_fix("fixup-refuse");
        let head = git(&dir, &["rev-parse", "HEAD"]);
        let err = |id: &str| undo::fixup(&dir, id, "main").unwrap_err().to_string();
        assert!(err(&second).contains("Nothing is staged"));
        fs::write(dir.join("a.txt"), "x\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        assert!(err("HEAD~2").contains("first commit"));
        git(&dir, &["branch", "side", "HEAD~1"]);
        git(&dir, &["stash", "-q"]);
        git(&dir, &["switch", "-q", "side"]);
        commit(&dir, "c.txt", "c\n", "elsewhere", 5);
        git(&dir, &["switch", "-q", "main"]);
        git(&dir, &["stash", "pop", "-q", "--index"]);
        assert!(err("side").contains("isn't on main"));
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head);
        let _ = fs::remove_dir_all(&dir);
    }

    /// Nothing in the folder may change, whatever the reason it's refused.
    #[test]
    fn refuses_a_fixup_that_takes_back_a_later_change() {
        let (dir, second) = to_fix("fixup-revert");
        commit(&dir, "a.txt", "ONE\ntwo\n", "fourth", 4);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        fs::write(dir.join("a.txt"), "one\ntwo\nedited\n").unwrap();
        assert!(undo::fixup(&dir, &second, "main").is_err());
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head);
        assert_eq!(git(&dir, &["status", "--short"]), "MM a.txt");
        assert_eq!(git(&dir, &["show", ":a.txt"]), "one\ntwo");
        assert_eq!(git(&dir, &["stash", "list"]), "");
    }

    #[test]
    fn a_fixup_leaves_ignored_files_an_earlier_commit_had() {
        let dir = temp_repo("fixup-ignored");
        commit(&dir, "a.txt", "one\n", "first", 1);
        commit(&dir, "local.cfg", "old\n", "second", 2);
        let second = git(&dir, &["rev-parse", "HEAD"]);
        git(&dir, &["rm", "-q", "--cached", "local.cfg"]);
        commit(&dir, ".gitignore", "local.cfg\n", "third", 3);
        fs::write(dir.join("local.cfg"), "mine\n").unwrap();
        fs::write(dir.join("a.txt"), "one!\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        undo::fixup(&dir, &second, "main").unwrap();
        assert_eq!(fs::read_to_string(dir.join("local.cfg")).unwrap(), "mine\n");
        assert_eq!(git(&dir, &["show", "HEAD~1:a.txt"]), "one!");
        assert_eq!(git(&dir, &["status", "--short"]), "");
    }

    #[test]
    fn a_fixup_keeps_authors_and_messages() {
        let (dir, second) = to_fix("fixup-author");
        fs::write(dir.join("c.txt"), "c\n").unwrap();
        git(&dir, &["add", "c.txt"]);
        let author = "--author=Bo Ünal <bo@example.com>";
        let args = ["commit", "-q", author, "--date=@1234567 +0230", "-m"];
        let message = "fourth\n\nWith # a body\n\n  and spaces";
        git(&dir, &[&args[..], &[message]].concat());
        let format = "--format=%an|%ae|%ad|%B";
        let show = || git(&dir, &["log", "-3", "--date=raw", format]);
        let before = show();
        fs::write(dir.join("a.txt"), "one\ntwo fixed\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        undo::fixup(&dir, &second, "main").unwrap();
        assert_eq!(show(), before);
        assert!(before.contains("1234567 +0230"), "{before}");
    }

    #[cfg(unix)]
    #[test]
    fn a_fixup_asks_the_pre_commit_hook() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, second) = to_fix("fixup-hook");
        let hook = dir.join(".git/hooks/pre-commit");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\necho not today >&2\nexit 1\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(dir.join("a.txt"), "one\ntwo fixed\n").unwrap();
        git(&dir, &["add", "a.txt"]);
        let head = git(&dir, &["rev-parse", "HEAD"]);
        let err = undo::fixup(&dir, &second, "main").unwrap_err().to_string();
        assert!(err.contains("not today"), "{err}");
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head);
    }
}
