//! Bringing a local branch up to date with a remote one without combining
//! histories: checking out a remote branch, and pulling into a branch that
//! isn't checked out. Both only ever fast-forward. When the two have
//! diverged they leave the branch alone and say so, since a merge or rebase
//! should never start from a double-click.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Serialize;

use super::branch;
use super::cli::{self, Access};
use super::pick;
use super::remote;
use super::undo::{self, Step};

/// How bringing a branch up to date went.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Update {
    /// The branch moved forward to the remote one.
    Updated,
    /// The remote branch has nothing the local one lacks.
    UpToDate,
    /// Both have commits the other lacks, so this needs a merge or rebase.
    Diverged {
        /// The remote branch's short name, such as `origin/dev`.
        upstream: String,
        ahead: u32,
        behind: u32,
    },
    /// The branch could move forward but git wouldn't, usually because of
    /// uncommitted changes to the same files.
    Blocked { message: String },
    /// The remote couldn't be reached. The branch is as up to date as the
    /// last fetch allows.
    FetchFailed { message: String },
    /// The local branch follows another remote branch than the one asked for.
    OtherUpstream { upstream: String },
}

/// What a checkout or a pull did to a branch, and how to undo it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Updated {
    /// The local branch's short name.
    pub branch: String,
    pub update: Update,
    pub step: Option<Step>,
}

/// Checks out the local branch for the remote branch `name` (`origin/dev`),
/// making it if needed, then fetches that remote and moves the branch
/// forward to it. Fails only if the checkout does, or if something else
/// checks out another branch meanwhile: a branch that can't be updated is
/// still checked out, and the [`Update`] says why.
pub fn checkout_remote(dir: &Path, name: &str) -> Result<Updated> {
    checkout_remote_as(dir, name, None)
}

/// [`checkout_remote`], with the local branch called `local`.
pub(super) fn checkout_remote_as(dir: &Path, name: &str, local: Option<&str>) -> Result<Updated> {
    let Some((remote, theirs)) = branch::remote_branch_source(dir, name)? else {
        bail!("'{name}' isn't a remote branch");
    };
    let branch = local.map_or(theirs, str::to_owned);
    let before = undo::head(dir)?;
    let existing = undo::branch_id(dir, &branch)?;
    branch::checkout_remote(dir, name, Some(&branch))?;

    let update = match fast_forward_checked_out(dir, &remote, &branch, name) {
        Ok(update) => update,
        Err(e) => Update::Blocked {
            message: format!("{e:#}"),
        },
    };

    let after = undo::head(dir)?;
    if after.branch.as_deref() != Some(&*branch) {
        bail!(
            "Something else checked out {} while '{branch}' was being brought up to date, so \
             NachoGit stopped there.",
            after.branch.as_deref().unwrap_or("a single commit")
        );
    }
    let step = match (before.id.clone(), existing, after.id.clone()) {
        // From a branch with no commits there's nothing to go back to.
        (None, ..) | (.., None) => None,
        (Some(_), None, Some(id)) => Some(Step::CreateBranch {
            config: undo::branch_config(dir, &branch)?,
            name: branch.clone(),
            id,
            switched_from: Some(before),
        }),
        (Some(_), Some(old), Some(new)) if old != new => Some(Step::MoveHead {
            operation: "pull".to_owned(),
            switched_from: (before.branch.as_deref() != Some(&*branch)).then_some(before),
            branch: Some(branch.clone()),
            before: old,
            after: new,
        }),
        _ if before != after => Some(Step::Checkout { before, after }),
        _ => None,
    };
    Ok(Updated {
        branch,
        update,
        step,
    })
}

/// Fetches `remote` and fast-forwards the checked-out `branch` to the remote
/// branch `name`.
fn fast_forward_checked_out(dir: &Path, remote: &str, branch: &str, name: &str) -> Result<Update> {
    let tracking = format!("refs/remotes/{name}");
    if let Some(upstream) = upstream_ref(dir, branch)?
        && upstream != tracking
    {
        return Ok(Update::OtherUpstream {
            upstream: short(&upstream).to_owned(),
        });
    }
    let fetched = cli::network(dir, Access::Write, &["fetch", "--", remote]);
    // Even offline, the last fetch may have brought in more than the branch has.
    let (ahead, behind) = compare(dir, &format!("refs/heads/{branch}"), &tracking)?;
    if behind > 0 && ahead > 0 {
        return Ok(Update::Diverged {
            upstream: name.to_owned(),
            ahead,
            behind,
        });
    }
    if behind > 0 {
        // The fetch may have taken a while, and a merge goes into whichever
        // branch is checked out.
        pick::ensure_on(dir, Some(branch))?;
        if let Err(e) = cli::write(dir, &["merge", "--ff-only", &tracking], None) {
            return Ok(Update::Blocked {
                message: format!("{e:#}"),
            });
        }
    }
    Ok(match fetched {
        Err(e) => Update::FetchFailed {
            message: format!("{e:#}"),
        },
        Ok(_) if behind > 0 => Update::Updated,
        Ok(_) => Update::UpToDate,
    })
}

/// Fetches the upstream of local branch `name`, which isn't checked out, and
/// moves the branch forward to it. No files change, so it works whatever the
/// working tree holds.
pub fn pull_branch(dir: &Path, name: &str) -> Result<Updated> {
    let Some(old) = undo::branch_id(dir, name)? else {
        bail!("there's no local branch named '{name}'");
    };
    ensure_not_checked_out(dir, name)?;
    let Some(remote) = remote::upstream_remote(dir, name)? else {
        bail!(
            "'{name}' has no upstream branch to pull from. Push it first, or set one with \
             `git branch --set-upstream-to`."
        );
    };
    let upstream = upstream_ref(dir, name)?.with_context(|| {
        format!("'{name}' follows a branch this repository doesn't keep a copy of. Check it out to pull it.")
    })?;
    // "." means it follows another local branch.
    if remote != "." {
        cli::network(dir, Access::Write, &["fetch", "--", &remote])?;
    }
    let Some(new) = undo::resolve(dir, &upstream)? else {
        bail!(
            "{} is gone, so there's nothing to pull into '{name}'.",
            short(&upstream)
        );
    };
    let full = format!("refs/heads/{name}");
    let (ahead, behind) = compare(dir, &old, &new)?;
    let (update, step) = if behind == 0 {
        (Update::UpToDate, None)
    } else if ahead > 0 {
        let upstream = short(&upstream).to_owned();
        (
            Update::Diverged {
                upstream,
                ahead,
                behind,
            },
            None,
        )
    } else {
        // Again: it may have been checked out during the fetch, and its files
        // would stay behind.
        ensure_not_checked_out(dir, name)?;
        undo::set_ref(
            dir,
            &full,
            Some(&new),
            Some(&old),
            "NachoGit: pull (fast-forward)",
        )?;
        (
            Update::Updated,
            Some(Step::MoveBranch {
                operation: "pull".to_owned(),
                name: name.to_owned(),
                before: old,
                after: new,
            }),
        )
    };
    Ok(Updated {
        branch: name.to_owned(),
        update,
        step,
    })
}

fn ensure_not_checked_out(dir: &Path, name: &str) -> Result<()> {
    if let Some(place) = undo::checked_out_in(dir, name)? {
        bail!("'{name}' is checked out in {place}. Pull it there.");
    }
    Ok(())
}

/// The full name of the ref that local branch `name` follows, such as
/// `refs/remotes/origin/dev`. None without an upstream, or when no fetch
/// refspec keeps a copy of it.
pub(super) fn upstream_ref(dir: &Path, name: &str) -> Result<Option<String>> {
    let full = format!("refs/heads/{name}");
    // The pattern also matches branches inside `name/`, so check the name.
    let out = cli::read(
        dir,
        &["for-each-ref", "--format=%(refname)%00%(upstream)", &full],
    )?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|line| line.split_once('\0'))
        .find(|(refname, _)| *refname == full)
        .map(|(_, upstream)| upstream.to_owned())
        .filter(|u| !u.is_empty()))
}

/// How many commits `ours` has that `theirs` lacks, and the other way round.
pub fn compare(dir: &Path, ours: &str, theirs: &str) -> Result<(u32, u32)> {
    let range = format!("{ours}...{theirs}");
    let out = cli::read(dir, &["rev-list", "--left-right", "--count", &range, "--"])?;
    let text = String::from_utf8_lossy(&out);
    let mut counts = text.split_whitespace().map(str::parse);
    match (counts.next(), counts.next()) {
        (Some(Ok(ahead)), Some(Ok(behind))) => Ok((ahead, behind)),
        _ => bail!("git gave no counts for {range}"),
    }
}

fn short(full: &str) -> &str {
    full.strip_prefix("refs/remotes/")
        .or_else(|| full.strip_prefix("refs/heads/"))
        .unwrap_or(full)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{bare_remote, clone_of, commit, git};
    use std::fs;
    use std::path::PathBuf;

    /// A server with `main` and `dev`, Ana's clone with both checked out
    /// before, on main, and Bo's clone on dev.
    struct Setup {
        server: PathBuf,
        ana: PathBuf,
        bo: PathBuf,
    }

    impl Setup {
        fn new(name: &str) -> Self {
            let server = bare_remote(&format!("update-{name}-server"));
            let ana = clone_of(&server, &format!("update-{name}-ana"));
            commit(&ana, "a.txt", "1\n", "base", 1_000);
            git(&ana, &["branch", "dev"]);
            git(&ana, &["push", "-q", "-u", "origin", "main", "dev"]);
            let bo = clone_of(&server, &format!("update-{name}-bo"));
            git(&bo, &["switch", "-q", "dev"]);
            Setup { server, ana, bo }
        }

        /// Bo pushes another commit to dev, which Ana hasn't fetched.
        fn bo_pushes(&self, file: &str, contents: &str) -> String {
            commit(&self.bo, file, contents, "bo's work", 2_000);
            git(&self.bo, &["push", "-q"]);
            rev(&self.bo, "dev")
        }
    }

    impl Drop for Setup {
        fn drop(&mut self) {
            for dir in [&self.server, &self.ana, &self.bo] {
                let _ = fs::remove_dir_all(dir);
            }
        }
    }

    /// Makes the next fetches in `dir` also check out `branch` there, as
    /// someone in a terminal might meanwhile.
    fn switch_during_fetch(dir: &Path, branch: &str) {
        let path = dir.to_str().unwrap().replace('\\', "/");
        let command = format!("git -C '{path}' switch -q {branch} && git upload-pack");
        git(dir, &["config", "remote.origin.uploadpack", &command]);
    }

    #[test]
    fn a_branch_switch_during_the_fetch_moves_neither_branch() {
        let s = Setup::new("switched");
        let (main, dev) = (rev(&s.ana, "main"), rev(&s.ana, "dev"));
        let new = s.bo_pushes("b.txt", "bo\n");
        switch_during_fetch(&s.ana, "main");

        let err = checkout_remote(&s.ana, "origin/dev")
            .unwrap_err()
            .to_string();
        assert!(err.contains("checked out main"), "{err}");
        assert_eq!(current(&s.ana), "main");
        assert_eq!(rev(&s.ana, "origin/dev"), new);
        assert_eq!((rev(&s.ana, "main"), rev(&s.ana, "dev")), (main, dev));
    }

    #[test]
    fn a_branch_checked_out_during_its_pull_is_left_alone() {
        let s = Setup::new("taken");
        let dev = rev(&s.ana, "dev");
        let new = s.bo_pushes("b.txt", "bo\n");
        switch_during_fetch(&s.ana, "dev");

        let err = pull_branch(&s.ana, "dev").unwrap_err().to_string();
        assert!(err.contains("is checked out in"), "{err}");
        assert_eq!(rev(&s.ana, "origin/dev"), new);
        assert_eq!(rev(&s.ana, "dev"), dev);
        assert_eq!(git(&s.ana, &["status", "--porcelain"]), "");
    }

    fn rev(dir: &Path, r: &str) -> String {
        git(dir, &["rev-parse", r])
    }

    fn current(dir: &Path) -> String {
        git(dir, &["branch", "--show-current"])
    }

    #[test]
    fn checking_out_a_remote_branch_brings_in_the_latest() {
        let s = Setup::new("latest");
        let old = rev(&s.ana, "dev");
        let new = s.bo_pushes("b.txt", "bo\n");

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!(
            (done.branch.as_str(), done.update),
            ("dev", Update::Updated)
        );
        assert_eq!(current(&s.ana), "dev");
        assert_eq!(rev(&s.ana, "HEAD"), new);
        assert!(s.ana.join("b.txt").exists());

        // One undo takes back the pull and the checkout, and redo both again.
        let step = done.step.unwrap();
        undo::undo(&s.ana, &step, false).unwrap();
        assert_eq!(current(&s.ana), "main");
        assert_eq!(rev(&s.ana, "dev"), old);
        undo::redo(&s.ana, &step, false).unwrap();
        assert_eq!(current(&s.ana), "dev");
        assert_eq!(rev(&s.ana, "dev"), new);
    }

    #[test]
    fn works_on_the_branch_already_checked_out() {
        let s = Setup::new("already");
        git(&s.ana, &["switch", "-q", "dev"]);
        let old = rev(&s.ana, "dev");
        let new = s.bo_pushes("b.txt", "bo\n");

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!(done.update, Update::Updated);
        assert_eq!(rev(&s.ana, "HEAD"), new);
        undo::undo(&s.ana, &done.step.unwrap(), false).unwrap();
        assert_eq!(current(&s.ana), "dev");
        assert_eq!(rev(&s.ana, "HEAD"), old);

        let again = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!(again.update, Update::Updated);
        let idle = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!((idle.update, idle.step), (Update::UpToDate, None));
    }

    #[test]
    fn makes_the_local_branch_at_the_latest_commit() {
        let s = Setup::new("create");
        git(&s.ana, &["branch", "-q", "-D", "dev"]);
        let new = s.bo_pushes("b.txt", "bo\n");

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!(done.update, Update::Updated);
        assert_eq!(rev(&s.ana, "dev"), new);
        assert_eq!(rev(&s.ana, "dev@{upstream}"), new);

        undo::undo(&s.ana, &done.step.unwrap(), false).unwrap();
        assert_eq!(current(&s.ana), "main");
        assert!(git(&s.ana, &["branch", "--list", "dev"]).is_empty());
    }

    #[test]
    fn diverged_branches_are_left_alone() {
        let s = Setup::new("diverged");
        git(&s.ana, &["switch", "-q", "dev"]);
        commit(&s.ana, "ana.txt", "ana\n", "ana's work", 2_000);
        let mine = rev(&s.ana, "dev");
        git(&s.ana, &["switch", "-q", "main"]);
        s.bo_pushes("b.txt", "bo\n");

        let diverged = Update::Diverged {
            upstream: "origin/dev".into(),
            ahead: 1,
            behind: 1,
        };
        // Pulling it from another branch doesn't touch it either.
        let pulled = pull_branch(&s.ana, "dev").unwrap();
        assert_eq!((&pulled.update, &pulled.step), (&diverged, &None));

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!(done.update, diverged);
        assert_eq!(current(&s.ana), "dev");
        assert_eq!(rev(&s.ana, "dev"), mine);
        assert!(matches!(done.step, Some(Step::Checkout { .. })));
    }

    #[test]
    fn local_commits_the_remote_lacks_are_up_to_date() {
        let s = Setup::new("ahead");
        git(&s.ana, &["switch", "-q", "dev"]);
        commit(&s.ana, "ana.txt", "ana\n", "ana's work", 2_000);
        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!((done.update, done.step), (Update::UpToDate, None));
    }

    #[test]
    fn uncommitted_changes_in_the_way_are_kept() {
        let s = Setup::new("blocked");
        let old = rev(&s.ana, "dev");
        s.bo_pushes("a.txt", "bo\n");
        fs::write(s.ana.join("a.txt"), "mine\n").unwrap();

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert!(matches!(done.update, Update::Blocked { .. }), "{done:?}");
        assert_eq!(current(&s.ana), "dev");
        assert_eq!(rev(&s.ana, "dev"), old);
        assert_eq!(fs::read_to_string(s.ana.join("a.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn an_unreachable_remote_still_checks_out() {
        let s = Setup::new("offline");
        // Fetched earlier but not pulled.
        let new = s.bo_pushes("b.txt", "bo\n");
        git(&s.ana, &["fetch", "-q"]);
        let missing = s.server.with_extension("missing");
        git(
            &s.ana,
            &["remote", "set-url", "origin", missing.to_str().unwrap()],
        );

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert!(
            matches!(done.update, Update::FetchFailed { .. }),
            "{done:?}"
        );
        assert_eq!(current(&s.ana), "dev");
        assert_eq!(rev(&s.ana, "dev"), new);
        // Pulling a branch in the background has nothing else to offer, so it fails.
        assert!(pull_branch(&s.ana, "main").is_err());
    }

    #[test]
    fn a_branch_following_another_remote_branch_isnt_pulled() {
        let s = Setup::new("other");
        git(
            &s.ana,
            &["branch", "-q", "--set-upstream-to=origin/main", "dev"],
        );
        let old = rev(&s.ana, "dev");
        s.bo_pushes("b.txt", "bo\n");

        let done = checkout_remote(&s.ana, "origin/dev").unwrap();
        assert_eq!(
            done.update,
            Update::OtherUpstream {
                upstream: "origin/main".into()
            }
        );
        assert_eq!(rev(&s.ana, "dev"), old);
    }

    #[test]
    fn pulls_a_branch_that_isnt_checked_out() {
        let s = Setup::new("pull-other");
        let old = rev(&s.ana, "dev");
        let new = s.bo_pushes("a.txt", "bo\n");
        // Uncommitted changes here have nothing to do with dev.
        fs::write(s.ana.join("a.txt"), "mine\n").unwrap();

        let done = pull_branch(&s.ana, "dev").unwrap();
        assert_eq!(done.update, Update::Updated);
        assert_eq!(rev(&s.ana, "dev"), new);
        assert_eq!(current(&s.ana), "main");
        assert_eq!(fs::read_to_string(s.ana.join("a.txt")).unwrap(), "mine\n");

        let step = done.step.unwrap();
        undo::undo(&s.ana, &step, false).unwrap();
        assert_eq!(rev(&s.ana, "dev"), old);
        undo::redo(&s.ana, &step, false).unwrap();
        assert_eq!(rev(&s.ana, "dev"), new);

        // Once it's checked out, moving it alone would leave the files behind.
        git(&s.ana, &["checkout", "-q", "-f", "dev"]);
        let err = undo::undo(&s.ana, &step, false).unwrap_err().to_string();
        assert!(err.starts_with(undo::STALE), "{err}");
        assert!(pull_branch(&s.ana, "dev").is_err());
    }

    #[test]
    fn pulling_needs_an_upstream() {
        let s = Setup::new("no-upstream");
        git(&s.ana, &["branch", "-q", "--no-track", "lonely"]);
        let err = pull_branch(&s.ana, "lonely").unwrap_err().to_string();
        assert!(err.contains("no upstream"), "{err}");
    }
}
