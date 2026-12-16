//! Checking out the branch of a pull request, or a merge request on GitLab,
//! wherever it is.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Serialize;

use super::branch::{self, CheckoutTarget};
use super::cli::{self, Access};
use super::pick;
use super::remote;
use super::undo::{self, Step};
use super::update::{self, Update, Updated};

/// Where the branch to check out is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// On a remote of this repository.
    Remote(String),
    /// In a fork there's no remote for yet, at `url`. `owner` and then `name`
    /// are what to call the remote, if that isn't taken.
    Fork {
        owner: String,
        name: String,
        url: String,
    },
    /// Its repository is gone, which leaves the ref `from` (a remote or a
    /// URL) keeps for the pull request.
    Ref { from: String, name: String },
}

/// What a checkout did.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckedOut {
    #[serde(flatten)]
    pub updated: Updated,
    /// The remote branch it's from, as a full ref name, unless its repository
    /// is gone.
    pub from: Option<String>,
    /// The remote added for it.
    pub added: Option<String>,
}

/// Checks out `branch`, fetched first, for pull request `number`, whose newest
/// commit is `head`. A branch in a fork gets a remote for that fork, so it can
/// be pulled, and pushed to if its owner allows it.
pub fn checkout(
    dir: &Path,
    place: &Place,
    branch: &str,
    number: u64,
    head: Option<&str>,
) -> Result<CheckedOut> {
    // It's put in refspecs.
    branch::validate_name(dir, branch)?;
    let ((updated, from), added) = match place {
        Place::Remote(remote) => (from_remote(dir, remote, branch)?, None),
        Place::Fork { owner, name, url } => {
            let remote = free_remote(dir, owner, name)?;
            // Only this branch, and no tags: the rest of the fork is clutter.
            let add = [
                "remote",
                "add",
                "--no-tags",
                "-t",
                &matching(branch),
                "--",
                &remote,
                url,
            ];
            cli::write(dir, &add, None)?;
            match from_remote(dir, &remote, branch) {
                Ok(done) => (done, Some(remote)),
                Err(e) => {
                    // Unless a branch follows it already.
                    if branches_following(dir, &remote)? == 0 {
                        let _ = cli::write(dir, &["remote", "remove", "--", &remote], None);
                    }
                    return Err(e);
                }
            }
        }
        Place::Ref { from, name } => {
            let updated = from_ref(dir, from, name, branch, number, head)?;
            ((updated, None), None)
        }
    };
    Ok(CheckedOut {
        updated,
        from,
        added,
    })
}

/// Checks out `remote`'s branch `branch`, and gives the ref that keeps a copy
/// of it.
fn from_remote(dir: &Path, remote: &str, branch: &str) -> Result<(Updated, Option<String>)> {
    let tracking = match remote::tracking_ref(dir, remote, branch)? {
        Some(tracking) => tracking,
        None => {
            // Only some of its branches are fetched, as in a fork added above.
            let args = [
                "remote",
                "set-branches",
                "--add",
                "--",
                remote,
                &matching(branch),
            ];
            cli::write(dir, &args, None)?;
            format!("refs/remotes/{remote}/{branch}")
        }
    };
    if undo::resolve(dir, &tracking)?.is_none() {
        cli::network(dir, Access::Write, &["fetch", "--", remote])?;
        if undo::resolve(dir, &tracking)?.is_none() {
            bail!("{remote} has no branch named '{branch}' any more");
        }
    }
    let name = tracking
        .strip_prefix("refs/remotes/")
        .unwrap_or(&tracking)
        .to_owned();
    // A fork's `main` isn't the `main` here, which follows another.
    let taken = match update::upstream_ref(dir, branch)? {
        Some(upstream) => upstream != tracking,
        // One that was pushed there without following it is the same branch.
        None => {
            undo::branch_id(dir, branch)?.is_some()
                && remote::destination(dir, branch).map_or(true, |(to, _)| to != remote)
        }
    };
    let local = taken.then(|| format!("{remote}-{branch}"));
    if let Some(local) = &local
        && undo::branch_id(dir, local)?.is_some()
        && update::upstream_ref(dir, local)?.as_deref() != Some(&*tracking)
    {
        bail!("'{branch}' and '{local}' are both other branches here. Rename one, then try again.");
    }
    let updated = update::checkout_remote_as(dir, &name, local.as_deref())?;
    Ok((updated, Some(tracking)))
}

/// Checks out what the ref `name` of `from` has, as a branch without an
/// upstream.
fn from_ref(
    dir: &Path,
    from: &str,
    name: &str,
    branch: &str,
    number: u64,
    head: Option<&str>,
) -> Result<Updated> {
    let here = undo::branch_id(dir, branch)?;
    let local = if here.is_none() || here.as_deref() == head {
        branch.to_owned()
    } else {
        format!("pr-{number}")
    };
    let before = undo::head(dir)?;
    let exists = undo::branch_id(dir, &local)?;
    if exists.is_some() && before.branch.as_deref() == Some(&*local) {
        return update_from_ref(dir, from, name, local, head);
    }
    if exists.is_none() || exists.as_deref() != head {
        let spec = format!("{name}:refs/heads/{local}");
        let args = ["fetch", "--no-tags", "--", from, &spec];
        cli::network(dir, Access::Write, &args)?;
    }
    let target = CheckoutTarget::Local {
        name: local.clone(),
    };
    let mut step = undo::checkout(dir, &target)?;
    if exists.is_none()
        && before.id.is_some()
        && let Some(id) = undo::branch_id(dir, &local)?
    {
        step = Some(Step::CreateBranch {
            config: undo::branch_config(dir, &local)?,
            name: local.clone(),
            id,
            switched_from: Some(before),
        });
    }
    Ok(Updated {
        branch: local,
        update: Update::UpToDate,
        step,
    })
}

/// Brings `local`, which is checked out, up to the ref `name` of `from`. Git
/// won't fetch into it directly.
fn update_from_ref(
    dir: &Path,
    from: &str,
    name: &str,
    local: String,
    head: Option<&str>,
) -> Result<Updated> {
    let done = |update, step| Updated {
        branch: local.clone(),
        update,
        step,
    };
    if undo::branch_id(dir, &local)?.as_deref() == head {
        return Ok(done(Update::UpToDate, None));
    }
    cli::network(
        dir,
        Access::Write,
        &["fetch", "--no-tags", "--", from, name],
    )?;
    let Some(new) = undo::resolve(dir, "FETCH_HEAD")? else {
        bail!("{name} wasn't there to fetch");
    };
    let (ahead, behind) = update::compare(dir, &format!("refs/heads/{local}"), &new)?;
    if behind == 0 {
        return Ok(done(Update::UpToDate, None));
    }
    if ahead > 0 {
        let message = "It has commits the pull request doesn't, so the new ones weren't added.";
        let message = message.to_owned();
        return Ok(done(Update::Blocked { message }, None));
    }
    let moved = undo::record_move(dir, "pull", || {
        pick::ensure_on(dir, Some(&local))?;
        cli::write(dir, &["merge", "--ff-only", &new], None)?;
        Ok(())
    });
    Ok(match moved {
        Ok(step) => done(Update::Updated, step),
        Err(e) => {
            let message = format!("{e:#}");
            done(Update::Blocked { message }, None)
        }
    })
}

/// A pattern to fetch `branch` by. With just its name, every fetch would fail
/// once it's deleted there, as it often is when the pull request is merged.
fn matching(branch: &str) -> String {
    format!("{branch}*")
}

/// A name no remote has yet: `owner`, `owner-name`, or that with a number.
fn free_remote(dir: &Path, owner: &str, name: &str) -> Result<String> {
    let out = cli::read(dir, &["remote"])?;
    let text = String::from_utf8_lossy(&out);
    let taken = |name: &str| text.lines().any(|r| r.eq_ignore_ascii_case(name));
    let both = format!("{owner}-{name}");
    let numbered = (2..).map(|n| format!("{both}-{n}"));
    Ok([owner.to_owned(), both.clone()]
        .into_iter()
        .chain(numbered)
        .find(|name| !taken(name))
        .unwrap_or(both))
}

fn branches_following(dir: &Path, remote: &str) -> Result<usize> {
    let args = ["config", "--get-regexp", r"^branch\..*\.remote$"];
    let out = cli::run(dir, Access::Read, &args, None, &[1])?;
    let text = String::from_utf8_lossy(&out);
    let follows = |line: &&str| line.split_once(' ').is_some_and(|(_, r)| r == remote);
    Ok(text.lines().filter(follows).count())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::git::test_support::{bare_remote, clone_of, commit, git};

    /// A clone of a server with `main`, and a fork of that with a commit on
    /// `fix` and one on its own `main`.
    fn setup(name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let server = bare_remote(&format!("{name}-server"));
        let dir = clone_of(&server, name);
        commit(&dir, "a.txt", "1", "base", 1_000);
        git(&dir, &["push", "-q", "-u", "origin", "main"]);
        let fork = bare_remote(&format!("{name}-fork"));
        let grace = clone_of(&server, &format!("{name}-grace"));
        git(
            &grace,
            &["remote", "set-url", "origin", fork.to_str().unwrap()],
        );
        commit(&grace, "b.txt", "1", "theirs", 2_000);
        git(&grace, &["tag", "fork-tag"]);
        git(&grace, &["push", "-q", "origin", "main", "fork-tag"]);
        git(&grace, &["switch", "-q", "-c", "fix"]);
        commit(&grace, "c.txt", "1", "fix", 3_000);
        git(&grace, &["push", "-q", "origin", "fix"]);
        (dir, server, fork)
    }

    fn place(fork: &Path) -> Place {
        Place::Fork {
            owner: "grace".to_owned(),
            name: "repo".to_owned(),
            url: fork.to_str().unwrap().to_owned(),
        }
    }

    fn config(dir: &Path, key: &str) -> String {
        git(dir, &["config", "--get-all", key])
    }

    #[test]
    fn adds_a_remote_for_a_fork_with_just_the_branch() {
        let (dir, _, fork) = setup("pr-fork");
        let done = checkout(&dir, &place(&fork), "fix", 7, None).unwrap();
        assert_eq!(done.added.as_deref(), Some("grace"));
        assert_eq!(done.from.as_deref(), Some("refs/remotes/grace/fix"));
        assert_eq!(done.updated.branch, "fix");
        assert!(matches!(done.updated.step, Some(Step::CreateBranch { .. })));
        assert_eq!(config(&dir, "branch.fix.remote"), "grace");
        assert_eq!(
            git(
                &dir,
                &["for-each-ref", "--format=%(refname)", "refs/remotes/grace"]
            ),
            "refs/remotes/grace/fix"
        );
        assert_eq!(git(&dir, &["tag"]), "");

        // Its `main` goes by another name, as there's one here, and the
        // remote now has both.
        let again = Place::Remote("grace".to_owned());
        let done = checkout(&dir, &again, "main", 8, None).unwrap();
        assert_eq!(
            (done.updated.branch.as_str(), done.added),
            ("grace-main", None)
        );
        assert_eq!(config(&dir, "branch.grace-main.merge"), "refs/heads/main");
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "theirs");
        assert_eq!(config(&dir, "branch.main.remote"), "origin");
        // And is found again.
        git(&dir, &["switch", "-q", "main"]);
        let done = checkout(&dir, &again, "main", 8, None).unwrap();
        assert_eq!(done.updated.branch, "grace-main");
        assert_eq!(done.updated.update, Update::UpToDate);
    }

    #[test]
    fn leaves_a_branch_that_follows_nothing_alone() {
        let (dir, _, fork) = setup("pr-untracked");
        git(&dir, &["branch", "fix"]);
        let done = checkout(&dir, &place(&fork), "fix", 7, None).unwrap();
        assert_eq!(done.updated.branch, "grace-fix");
        let at = |rev| git(&dir, &["rev-parse", rev]);
        assert_eq!(at("fix"), at("main"));

        // Nor is the other name taken from a branch that has it.
        git(&dir, &["switch", "-q", "main"]);
        git(&dir, &["branch", "--unset-upstream", "grace-fix"]);
        let again = Place::Remote("grace".to_owned());
        assert!(checkout(&dir, &again, "fix", 7, None).is_err());

        // But one pushed to the remote it's on is the one.
        git(&dir, &["branch", "mine"]);
        git(&dir, &["push", "-q", "origin", "mine"]);
        let origin = Place::Remote("origin".to_owned());
        let done = checkout(&dir, &origin, "mine", 9, None).unwrap();
        assert_eq!(done.updated.branch, "mine");
    }

    #[test]
    fn still_fetches_once_the_branch_is_deleted() {
        let (dir, _, fork) = setup("pr-merged");
        checkout(&dir, &place(&fork), "fix", 7, None).unwrap();
        git(&fork, &["branch", "-D", "fix"]);
        git(&dir, &["fetch", "-q", "--all", "--prune"]);
        let left = ["for-each-ref", "refs/remotes/grace"];
        assert_eq!(git(&dir, &left), "");
        assert_eq!(git(&dir, &["branch", "--show-current"]), "fix");
        // Another one of theirs can still be checked out.
        checkout(&dir, &Place::Remote("grace".to_owned()), "main", 8, None).unwrap();
    }

    #[test]
    fn leaves_no_remote_behind_when_the_fork_cant_be_fetched() {
        let (dir, server, fork) = setup("pr-fork-gone");
        assert!(checkout(&dir, &place(&fork), "no-such", 7, None).is_err());
        let nowhere = server.with_file_name("not-there");
        assert!(checkout(&dir, &place(&nowhere), "fix", 7, None).is_err());
        assert_eq!(git(&dir, &["remote"]), "origin");
        assert_eq!(git(&dir, &["branch", "--show-current"]), "main");
        assert!(checkout(&dir, &place(&fork), "a:b", 7, None).is_err());
    }

    #[test]
    fn doesnt_take_another_remotes_name() {
        let (dir, _, fork) = setup("pr-taken");
        let url = "https://example.com/x.git";
        git(&dir, &["remote", "add", "Grace", url]);
        let done = checkout(&dir, &place(&fork), "fix", 7, None).unwrap();
        assert_eq!(done.added.as_deref(), Some("grace-repo"));
        assert_eq!(config(&dir, "remote.Grace.url"), url);
    }

    #[test]
    fn checks_out_the_ref_kept_for_a_fork_thats_gone() {
        let (dir, server, fork) = setup("pr-gone");
        let fork = fork.to_str().unwrap();
        git(
            &server,
            &["fetch", "-q", fork, "refs/heads/fix:refs/pull/7/head"],
        );
        let head = git(&server, &["rev-parse", "refs/pull/7/head"]);
        let place = Place::Ref {
            from: "origin".to_owned(),
            name: "refs/pull/7/head".to_owned(),
        };
        let done = checkout(&dir, &place, "fix", 7, Some(&head)).unwrap();
        assert_eq!(done.updated.branch, "fix");
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), head);
        let Some(step) = done.updated.step else {
            panic!("it can be undone");
        };
        undo::undo(&dir, &step, false).unwrap();
        assert_eq!(git(&dir, &["branch", "--format=%(refname:short)"]), "main");

        // A `fix` of one's own is left alone.
        git(&dir, &["branch", "fix"]);
        let done = checkout(&dir, &place, "fix", 7, Some(&head)).unwrap();
        assert_eq!(done.updated.branch, "pr-7");
        assert_eq!(
            git(&dir, &["rev-parse", "fix"]),
            git(&dir, &["rev-parse", "main"])
        );

        // Still checked out when the pull request gets another commit.
        let newer = git(&server, &["rev-parse", "refs/pull/7/head"]);
        let newer = git(
            &server,
            &[
                "commit-tree",
                "-p",
                &newer,
                "-m",
                "more",
                &format!("{newer}^{{tree}}"),
            ],
        );
        git(&server, &["update-ref", "refs/pull/7/head", &newer]);
        let done = checkout(&dir, &place, "fix", 7, Some(&newer)).unwrap();
        assert_eq!(done.updated.branch, "pr-7");
        assert_eq!(done.updated.update, Update::Updated);
        assert!(matches!(done.updated.step, Some(Step::MoveHead { .. })));
        assert_eq!(git(&dir, &["rev-parse", "HEAD"]), newer);
        // With something of one's own on it, it's left as it is.
        git(&server, &["update-ref", "refs/pull/7/head", &head]);
        git(&dir, &["reset", "-q", "--hard", &head]);
        commit(&dir, "d.txt", "1", "mine", 9_000);
        git(&server, &["update-ref", "refs/pull/7/head", &newer]);
        let done = checkout(&dir, &place, "fix", 7, Some(&newer)).unwrap();
        assert!(matches!(done.updated.update, Update::Blocked { .. }));
        assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "mine");
    }
}
