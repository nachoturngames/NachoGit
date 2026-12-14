//! Interactive rebase: editing the commits after one of HEAD's ancestors
//! (reordering, rewording, squashing, dropping) by running `git rebase -i`
//! with a todo list NachoGit writes. A rebase that stops on conflicts is
//! finished like any other (see [`merge::resolve`]).

use std::fs;
use std::path::Path;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use super::cli;
use super::merge::{self, OperationKind, Outcome};

/// The most commits the editor lists.
const MAX_COMMITS: usize = 500;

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
pub(super) fn checked_out_branch(dir: &Path) -> Result<String> {
    let out = cli::read(dir, &["symbolic-ref", "-q", "--short", "HEAD"]).unwrap_or_default();
    let name = String::from_utf8_lossy(&out).trim().to_owned();
    if name.is_empty() {
        bail!("Check out a branch first: interactive rebase rewrites the branch checked out.");
    }
    Ok(name)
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
    let base_summary =
        String::from_utf8_lossy(&cli::read(dir, &["log", "-1", "--format=%s", &base])?)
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
/// list for it, with `message_file(i)` naming where reword `i`'s message is.
fn todo_text(
    plan: &[String],
    todo: &[TodoItem],
    message_file: impl Fn(usize) -> String,
) -> Result<String> {
    let mut wanted: Vec<&str> = plan.iter().map(String::as_str).collect();
    let mut given: Vec<&str> = todo.iter().map(|t| t.id.as_str()).collect();
    wanted.sort_unstable();
    given.sort_unstable();
    if wanted != given {
        bail!("The branch has changed since the list was made. Close it and start again.");
    }
    let mut lines = Vec::new();
    // A reword waits for the squashes and fixups melded into it, so its
    // message is the last word.
    let mut pending: Option<String> = None;
    let mut kept_any = false;
    for (i, item) in todo.iter().enumerate() {
        let id = &item.id;
        match item.action {
            Action::Drop => {
                lines.push(format!("drop {id}"));
                continue;
            }
            Action::Squash | Action::Fixup => {
                if !kept_any {
                    bail!(
                        "The first commit kept can't be squashed or fixed up: there's no \
                         commit before it to meld it into."
                    );
                }
                let verb = if item.action == Action::Squash {
                    "squash"
                } else {
                    "fixup"
                };
                lines.push(format!("{verb} {id}"));
                continue;
            }
            Action::Pick | Action::Reword => {}
        }
        if let Some(exec) = pending.take() {
            lines.push(exec);
        }
        kept_any = true;
        lines.push(format!("pick {id}"));
        if item.action == Action::Reword {
            let message = item.message.as_deref().unwrap_or("").trim();
            if message.is_empty() {
                bail!("A reworded commit needs a message.");
            }
            pending = Some(format!(
                "exec git commit --amend --allow-empty --no-verify --cleanup=strip -F {}",
                sh_quote(&message_file(i))
            ));
        }
    }
    if let Some(exec) = pending {
        lines.push(exec);
    }
    lines.push(String::new());
    Ok(lines.join("\n"))
}

/// Rebases the branch checked out onto `base` as `todo` says, oldest
/// first. `todo` must name every commit [`plan`] lists, each once.
pub fn run(dir: &Path, base: &str, todo: &[TodoItem]) -> Result<Outcome> {
    let plan = plan(dir, base)?;
    merge::ready(dir)?;
    let ids: Vec<String> = plan.commits.iter().map(|c| c.id.clone()).collect();

    // The todo list and messages live in the git directory: messages are
    // read by `exec` lines that may run only after a stop on conflicts.
    let work = merge::git_dir(dir)?.join("nachogit-rebase");
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work)?;
    let path_of = |name: &str| work.join(name).to_string_lossy().replace('\\', "/");
    let text = todo_text(&ids, todo, |i| path_of(&format!("message-{i}")))?;
    for (i, item) in todo.iter().enumerate() {
        if item.action == Action::Reword {
            let message = item.message.as_deref().unwrap_or("").trim();
            fs::write(work.join(format!("message-{i}")), format!("{message}\n"))?;
        }
    }
    let todo_path = path_of("todo");
    fs::write(&todo_path, text)?;

    let editor = format!("cp {}", sh_quote(&todo_path));
    // No autosquash or update-refs from the user's config: the list is
    // exactly what they chose.
    let args = [
        "-c",
        "rebase.autoSquash=false",
        "-c",
        "rebase.updateRefs=false",
        "-c",
        "rebase.missingCommitsCheck=ignore",
        "rebase",
        "-i",
        &plan.base,
    ];
    if let Err(e) = cli::write_rebase_interactive(dir, &args, &editor) {
        return match merge::stopped(dir, OperationKind::Rebase)? {
            Some(conflicts) => Ok(conflicts),
            None => Err(e),
        };
    }
    Ok(Outcome::Rebased)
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
        let text = todo_text(&plan, &todo, |i| format!("/g it's/m-{i}")).unwrap();
        assert_eq!(
            text,
            "pick a\nsquash c\ndrop b\nfixup d\n\
             exec git commit --amend --allow-empty --no-verify --cleanup=strip -F '/g it'\\''s/m-0'\n"
        );
    }

    #[test]
    fn refuses_a_list_that_doesnt_match() {
        let plan = ["a", "b"].map(String::from);
        assert!(todo_text(&plan, &[item("a", Action::Pick)], |_| String::new()).is_err());
        let twice = [item("a", Action::Pick), item("a", Action::Pick)];
        assert!(todo_text(&plan, &twice, |_| String::new()).is_err());
    }

    #[test]
    fn refuses_squashing_the_first_kept_commit() {
        let plan = ["a", "b"].map(String::from);
        let todo = [item("a", Action::Drop), item("b", Action::Fixup)];
        let e = todo_text(&plan, &todo, |_| String::new()).unwrap_err();
        assert!(e.to_string().contains("can't be squashed"));
    }

    #[test]
    fn refuses_an_empty_new_message() {
        let plan = ["a"].map(String::from);
        let mut reword = item("a", Action::Reword);
        reword.message = Some("  \n".into());
        assert!(todo_text(&plan, &[reword], |_| String::new()).is_err());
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
        git(dir, &["log", "--format=%B%x00", "main"])
            .split('\0')
            .map(|m| m.trim().to_owned())
            .filter(|m| !m.is_empty())
            .collect()
    }

    fn files(dir: &Path) -> String {
        git(dir, &["ls-tree", "--name-only", "main"])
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
        let done = undo::interactive_rebase(&dir, &base, &todo).unwrap();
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
        undo::interactive_rebase(&dir, &base, &todo).unwrap();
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
        let stopped = undo::interactive_rebase(&dir, &base, &todo).unwrap();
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
        let e = undo::interactive_rebase(&dir, &base, &todo)
            .unwrap_err()
            .to_string();
        assert!(e.contains("uncommitted"), "{e}");
    }
}
