//! Fetch, pull and push. These go through the `git` CLI so credential
//! helpers, SSH agents and the user's remote config work as in a terminal.
//! [`cli`] sets `GIT_TERMINAL_PROMPT=0`, so a remote that needs credentials
//! git can't get fails with git's message instead of waiting on a prompt
//! nobody can see.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Deserialize;

use super::branch;
use super::cli::{self, Access};
use super::refspec;

/// How `pull` combines the fetched branch with local commits.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum PullMode {
    /// Whatever the user's git config says (`pull.rebase`, `pull.ff`).
    #[default]
    Default,
    /// Only fast-forward; fail if the branches have diverged.
    FfOnly,
    /// Merge, fast-forwarding when possible.
    Merge,
    /// Rebase local commits onto the fetched branch.
    Rebase,
}

/// Fetches every remote, pruning remote branches that were deleted there.
pub fn fetch(dir: &Path) -> Result<()> {
    cli::network(dir, Access::Write, &["fetch", "--all", "--prune"])?;
    Ok(())
}

/// Fetches like [`fetch`], for a timer rather than a click: it never asks for
/// credentials, and stops once `keep_going` says so.
pub fn fetch_unattended(dir: &Path, mut keep_going: impl FnMut() -> bool) -> Result<()> {
    if !keep_going() {
        return Err(cli::Cancelled.into());
    }
    let mut args = vec!["fetch", "--all", "--prune"];
    // Someone may be about to use the FETCH_HEAD of a fetch of their own.
    if cli::git_at_least(2, 29) {
        args.push("--no-write-fetch-head");
    }
    cli::network_unattended(dir, Access::Write, &args, &mut |_| keep_going())?;
    Ok(())
}

/// Pulls the current branch's upstream into it.
pub fn pull(dir: &Path, mode: PullMode) -> Result<()> {
    let branch =
        current_branch(dir)?.context("HEAD is detached; check out a branch to pull into")?;
    if upstream_remote(dir, &branch)?.is_none() {
        bail!(
            "'{branch}' has no upstream branch to pull from. Push it first, or set one with \
             `git branch --set-upstream-to`."
        );
    }
    let mut args = vec!["pull"];
    match mode {
        PullMode::Default => {}
        PullMode::FfOnly => args.push("--ff-only"),
        // --ff too, or pull.ff=false would still make a merge commit.
        PullMode::Merge => args.extend(["--no-rebase", "--ff"]),
        PullMode::Rebase => args.push("--rebase"),
    }
    cli::network(dir, Access::Write, &args)?;
    Ok(())
}

/// Pushes one local branch, `branch` or else the current one, whether or not
/// it's checked out, where git would send it if it were: the
/// remote is `branch.<name>.pushRemote`, then `remote.pushDefault`, then the
/// upstream's remote (or, without an upstream, the only remote or
/// `origin`; see [`push_remote`]); the destination comes from that remote's
/// `remote.<name>.push` mappings, else `push.default` (see
/// [`push_destination`]). A branch without an upstream that's pushed to a
/// branch starts tracking it. With `force`, pushes with `--force-with-lease`,
/// which refuses to overwrite commits on the remote that this repository
/// hasn't fetched, and `--force-if-includes`, which refuses to overwrite ones
/// it has fetched but that were never part of the branch. Without the second,
/// a background fetch would quietly turn off the protection of the first.
///
/// Each refspec names the branch (`refs/heads/<branch>:<dest>`), never HEAD,
/// so a branch switch while git runs can't change what's pushed, and
/// `push.default=matching` can't push other branches along with it.
pub fn push(dir: &Path, force: bool, branch: Option<&str>) -> Result<()> {
    let branch = match branch {
        Some(name) if branch::local_exists(dir, name)? => name.to_owned(),
        Some(name) => bail!("there's no local branch named '{name}'. Nothing was pushed."),
        None => current_branch(dir)?.context("HEAD is detached; check out a branch to push it")?,
    };
    let Route {
        remote,
        dests,
        mapped,
        first,
    } = route(dir, &branch)?;
    let mut args = vec!["push".to_owned()];
    if force {
        args.push("--force-with-lease".to_owned());
        if cli::git_at_least(2, 30) {
            args.push("--force-if-includes".to_owned());
        }
    }
    // A first push through push mappings tracks where it went. With one
    // destination, git's --set-upstream decides, as it would for a plain
    // push: it resolves a short name and sets nothing for a tag. With
    // several, it tracks the first branch among them, in config order.
    let mut track = None;
    if first && mapped && dests.len() > 1 {
        track = dests.iter().find(|d| d.starts_with("refs/heads/")).cloned();
    } else if first {
        args.push("--set-upstream".to_owned());
    }
    args.push(remote.clone());
    args.extend(
        dests
            .iter()
            .map(|dest| format!("refs/heads/{branch}:{dest}")),
    );
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    cli::network(dir, Access::Write, &args)?;
    if let Some(merge) = track {
        cli::write(
            dir,
            &["config", &format!("branch.{branch}.remote"), &remote],
            None,
        )?;
        cli::write(
            dir,
            &["config", &format!("branch.{branch}.merge"), &merge],
            None,
        )?;
    }
    Ok(())
}

/// Where a push of a branch goes.
struct Route {
    remote: String,
    /// What it pushes to there, at least one.
    dests: Vec<String>,
    /// Whether they're from the remote's push mappings.
    mapped: bool,
    /// Whether the branch has no upstream yet.
    first: bool,
}

/// Works out where [`push`] sends the local branch `branch`.
fn route(dir: &Path, branch: &str) -> Result<Route> {
    let upstream = upstream_remote(dir, branch)?;
    let remote = match &upstream {
        Some(upstream) => match config_get(dir, &format!("branch.{branch}.pushRemote"))? {
            Some(r) => r,
            None => config_get(dir, "remote.pushDefault")?.unwrap_or_else(|| upstream.clone()),
        },
        None => push_remote(dir, branch)?,
    };
    let mapped = mapped_destinations(dir, &remote, branch)?;
    Ok(Route {
        mapped: mapped.is_some(),
        first: upstream.is_none(),
        dests: match (mapped, &upstream) {
            (Some(dests), _) => dests,
            (None, Some(upstream)) => vec![push_destination(dir, branch, &remote, upstream)?],
            (None, None) => vec![format!("refs/heads/{branch}")],
        },
        remote,
    })
}

/// The remote [`push`] sends the local branch `branch` to, and the branch it
/// becomes there.
pub fn destination(dir: &Path, branch: &str) -> Result<(String, String)> {
    let Route { remote, dests, .. } = route(dir, branch)?;
    let name = dests.iter().find_map(|dest| {
        let name = dest.strip_prefix("refs/heads/");
        name.or_else(|| (!dest.starts_with("refs/")).then_some(dest.as_str()))
    });
    match name {
        Some(name) => Ok((remote, name.to_owned())),
        None => bail!("'{branch}' doesn't push to a branch of '{remote}'"),
    }
}

/// The ref that keeps a copy of `remote`'s branch `branch`, such as
/// `refs/remotes/origin/dev`, whether or not it's been fetched. None when the
/// remote's fetch refspecs leave the branch out.
pub fn tracking_ref(dir: &Path, remote: &str, branch: &str) -> Result<Option<String>> {
    let full = format!("refs/heads/{branch}");
    let specs = config_get_all(dir, &format!("remote.{remote}.fetch"))?;
    Ok(specs
        .iter()
        .filter_map(|spec| refspec::sides(spec))
        .filter_map(|(src, dst)| refspec::map(src, dst, &full))
        .max_by_key(|(specificity, _)| *specificity)
        .map(|(_, to)| to)
        .filter(|to| to.starts_with("refs/remotes/")))
}

/// Pushes tag `name` to `remote`, under the same name, and nothing else.
/// Git refuses if the remote has another tag of that name.
pub fn push_tag(dir: &Path, remote: &str, name: &str) -> Result<()> {
    let full = format!("refs/tags/{name}");
    let spec = format!("{full}:{full}");
    // push.followTags would send other tags along with it.
    let args = ["push", "--no-follow-tags", "--", remote, &spec];
    cli::network(dir, Access::Write, &args)?;
    Ok(())
}

/// Deletes tag `name` on `remote`, whether or not it's here too.
pub fn delete_remote_tag(dir: &Path, remote: &str, name: &str) -> Result<()> {
    let full = format!("refs/tags/{name}");
    // Deleting a tag that isn't there counts as done to some servers, which
    // would look like it had been.
    let mut found = false;
    // A remote can push to several places, and the tag may be on just one.
    for url in push_urls(dir, remote)? {
        if url_has(dir, &url, &full)? {
            found = true;
            break;
        }
    }
    if !found {
        bail!("{remote} has no tag named '{name}'. Nothing was deleted.");
    }
    let spec = format!(":{full}");
    let args = ["push", "--no-follow-tags", "--", remote, &spec];
    cli::network(dir, Access::Write, &args)?;
    Ok(())
}

/// Every destination `remote.<remote>.push` gives `branch`, as git would
/// push it. Destinations are passed on as written, so git resolves an
/// abbreviated one (`review`) against the remote's refs as it always does.
/// A matching mapping (`:`) pushes the branch under its own name only if the
/// remote already has it. None when the remote has no push mappings; an
/// error when none of them covers the branch, since git would push nothing.
fn mapped_destinations(dir: &Path, remote: &str, branch: &str) -> Result<Option<Vec<String>>> {
    let specs = config_get_all(dir, &format!("remote.{remote}.push"))?;
    if specs.is_empty() {
        return Ok(None);
    }
    let full = format!("refs/heads/{branch}");
    let qualify = |side: &str| match side {
        "HEAD" | "@" => full.clone(),
        s if s.starts_with("refs/") => s.to_owned(),
        s => format!("refs/heads/{s}"),
    };
    let mut dests: Vec<String> = Vec::new();
    for spec in &specs {
        let dest = if spec.trim().trim_start_matches('+') == ":" {
            remote_has(dir, remote, &full)?.then(|| full.clone())
        } else {
            refspec::sides(spec)
                .filter(|(src, dst)| !src.is_empty() && !dst.is_empty())
                .and_then(|(src, dst)| refspec::map(&qualify(src), dst, &full))
                .map(|(_, dest)| dest)
        };
        if let Some(dest) = dest.filter(|d| !dests.contains(d)) {
            dests.push(dest);
        }
    }
    if dests.is_empty() {
        bail!(
            "remote.{remote}.push doesn't include '{branch}', so git wouldn't push it. Nothing was pushed."
        );
    }
    Ok(Some(dests))
}

/// Whether the place `remote` pushes to has the ref `full`. Asks its push
/// URL, which can differ from the one it fetches from (`remote.<name>.pushurl`).
fn remote_has(dir: &Path, remote: &str, full: &str) -> Result<bool> {
    let urls = push_urls(dir, remote)?;
    url_has(dir, urls.first().map_or("", String::as_str), full)
}

/// Every URL a push to `remote` goes to.
fn push_urls(dir: &Path, remote: &str) -> Result<Vec<String>> {
    let args = ["remote", "get-url", "--push", "--all", "--", remote];
    let out = cli::read(dir, &args)?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect())
}

/// Whether the repository at `url` has the ref `full`.
fn url_has(dir: &Path, url: &str, full: &str) -> Result<bool> {
    let out = cli::network(dir, Access::Read, &["ls-remote", "--", url, full])?;
    Ok(!out.is_empty())
}

/// Where `push.default` sends a tracked branch, as git would, including
/// git's refusals.
fn push_destination(dir: &Path, branch: &str, remote: &str, upstream: &str) -> Result<String> {
    let same_name = format!("refs/heads/{branch}");
    let to_upstream = remote == upstream;
    let mode = config_get(dir, "push.default")?.unwrap_or_else(|| "simple".to_owned());
    // Only this branch, even under `matching`: the user asked to push it.
    match mode.as_str() {
        "nothing" => {
            bail!("push.default is 'nothing', so git pushes no branch without being told which.")
        }
        "current" | "matching" => return Ok(same_name),
        "upstream" | "tracking" if !to_upstream => bail!(
            "'{branch}' pushes to '{remote}', which isn't its upstream's remote, and push.default is \
             'upstream'."
        ),
        "upstream" | "tracking" => {}
        _ if !to_upstream => return Ok(same_name),
        _ => {}
    }
    let merges = config_get_all(dir, &format!("branch.{branch}.merge"))?;
    let [merge] = merges.as_slice() else {
        bail!(
            "'{branch}' has {} upstream branches (branch.{branch}.merge), so git won't choose one to \
             push to.",
            merges.len()
        );
    };
    if mode != "simple" || *merge == same_name {
        return Ok(merge.clone());
    }
    bail!(
        "'{branch}' tracks '{merge}', a branch of another name, and push.default 'simple' only pushes \
         to a branch of the same name. Set push.default to 'upstream' to push there."
    )
}

/// Short name of the checked-out branch; None when HEAD is detached.
fn current_branch(dir: &Path) -> Result<Option<String>> {
    // The full ref, not --short: with a tag of the same name, --short gives
    // "heads/<name>".
    let out = cli::run(
        dir,
        Access::Read,
        &["symbolic-ref", "-q", "HEAD"],
        None,
        &[1],
    )?;
    let full = String::from_utf8_lossy(&out).trim().to_owned();
    Ok(full.strip_prefix("refs/heads/").map(str::to_owned))
}

fn config_get_all(dir: &Path, key: &str) -> Result<Vec<String>> {
    let out = cli::run(dir, Access::Read, &["config", "--get-all", key], None, &[1])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect())
}

pub(super) fn config_get(dir: &Path, key: &str) -> Result<Option<String>> {
    let out = cli::run(dir, Access::Read, &["config", "--get", key], None, &[1])?;
    let value = String::from_utf8_lossy(&out).trim().to_owned();
    Ok((!value.is_empty()).then_some(value))
}

/// The remote `branch` tracks, if it has an upstream.
pub(super) fn upstream_remote(dir: &Path, branch: &str) -> Result<Option<String>> {
    if config_get(dir, &format!("branch.{branch}.merge"))?.is_none() {
        return Ok(None);
    }
    config_get(dir, &format!("branch.{branch}.remote"))
}

/// Where to push a branch that has no upstream yet, in git's own order:
/// `branch.<name>.pushRemote`, then `remote.pushDefault`, then the only
/// remote, or `origin` when there are several.
fn push_remote(dir: &Path, branch: &str) -> Result<String> {
    if let Some(remote) = config_get(dir, &format!("branch.{branch}.pushRemote"))? {
        return Ok(remote);
    }
    if let Some(remote) = config_get(dir, "remote.pushDefault")? {
        return Ok(remote);
    }
    let out = cli::read(dir, &["remote"])?;
    let remotes: Vec<String> = String::from_utf8_lossy(&out)
        .lines()
        .map(str::to_owned)
        .collect();
    match remotes.as_slice() {
        [] => bail!(
            "this repository has no remote to push to. Add one with `git remote add <name> <url>`."
        ),
        [only] => Ok(only.clone()),
        _ if remotes.iter().any(|r| r == "origin") => Ok("origin".to_owned()),
        _ => bail!(
            "this repository has several remotes ({}) and none is the default. Set \
             remote.pushDefault to choose one.",
            remotes.join(", ")
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::status;
    use crate::git::test_support::{bare_remote, clone_of, commit, git, temp_repo};
    use std::fs;

    /// A bare "server" with one commit on main, and two clones of it.
    struct Setup {
        server: std::path::PathBuf,
        ana: std::path::PathBuf,
        bo: std::path::PathBuf,
    }

    impl Setup {
        fn new(name: &str) -> Self {
            let server = bare_remote(&format!("{name}-server"));
            let ana = clone_of(&server, &format!("{name}-ana"));
            commit(&ana, "a.txt", "1\n", "base", 1_000);
            push(&ana, false, None).unwrap();
            let bo = clone_of(&server, &format!("{name}-bo"));
            Setup { server, ana, bo }
        }
    }

    impl Drop for Setup {
        fn drop(&mut self) {
            for dir in [&self.server, &self.ana, &self.bo] {
                let _ = fs::remove_dir_all(dir);
            }
        }
    }

    fn ahead_behind(dir: &Path) -> (u32, u32) {
        let s = status::read(dir).unwrap();
        (s.ahead, s.behind)
    }

    fn head(dir: &Path, rev: &str) -> String {
        git(dir, &["rev-parse", rev])
    }

    #[test]
    fn first_push_sets_the_upstream() {
        let s = Setup::new("first-push");
        let st = status::read(&s.ana).unwrap();
        assert_eq!(st.upstream.as_deref(), Some("origin/main"));
        assert_eq!((st.ahead, st.behind), (0, 0));
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));

        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        assert_eq!(ahead_behind(&s.ana), (1, 0));
        push(&s.ana, false, None).unwrap();
        assert_eq!(ahead_behind(&s.ana), (0, 0));
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));
    }

    #[test]
    fn new_branches_push_under_the_same_name() {
        let s = Setup::new("push-branch");
        git(&s.ana, &["switch", "-q", "-c", "feature/x"]);
        commit(&s.ana, "b.txt", "1\n", "feature", 2_000);
        assert_eq!(status::read(&s.ana).unwrap().upstream, None);
        push(&s.ana, false, None).unwrap();
        let st = status::read(&s.ana).unwrap();
        assert_eq!(st.upstream.as_deref(), Some("origin/feature/x"));
        assert_eq!(head(&s.server, "feature/x"), head(&s.ana, "HEAD"));
    }

    #[test]
    fn fetch_counts_behind_and_pull_catches_up() {
        let s = Setup::new("fetch-pull");
        commit(&s.bo, "b.txt", "from bo\n", "bo's work", 2_000);
        push(&s.bo, false, None).unwrap();

        // Nothing is known until a fetch.
        assert_eq!(ahead_behind(&s.ana), (0, 0));
        fetch(&s.ana).unwrap();
        assert_eq!(ahead_behind(&s.ana), (0, 1));

        pull(&s.ana, PullMode::Default).unwrap();
        assert_eq!(ahead_behind(&s.ana), (0, 0));
        assert_eq!(
            fs::read_to_string(s.ana.join("b.txt")).unwrap(),
            "from bo\n"
        );
    }

    #[test]
    fn diverged_branches() {
        let s = Setup::new("diverged");
        commit(&s.bo, "b.txt", "bo\n", "bo's work", 2_000);
        push(&s.bo, false, None).unwrap();
        commit(&s.ana, "c.txt", "ana\n", "ana's work", 3_000);

        let err = push(&s.ana, false, None).unwrap_err().to_string();
        assert!(err.contains("rejected"), "{err}");
        fetch(&s.ana).unwrap();
        assert_eq!(ahead_behind(&s.ana), (1, 1));

        let err = pull(&s.ana, PullMode::FfOnly).unwrap_err().to_string();
        assert!(err.contains("fast-forward"), "{err}");
        pull(&s.ana, PullMode::Rebase).unwrap();
        assert_eq!(ahead_behind(&s.ana), (1, 0));
        // Rebased, not merged: history stays linear.
        assert_eq!(
            git(&s.ana, &["rev-list", "--count", "--merges", "HEAD"]),
            "0"
        );
        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));
    }

    #[test]
    fn pull_merge_creates_a_merge_commit() {
        let s = Setup::new("pull-merge");
        commit(&s.bo, "b.txt", "bo\n", "bo's work", 2_000);
        push(&s.bo, false, None).unwrap();
        commit(&s.ana, "c.txt", "ana\n", "ana's work", 3_000);
        pull(&s.ana, PullMode::Merge).unwrap();
        assert_eq!(
            git(&s.ana, &["rev-list", "--count", "--merges", "HEAD"]),
            "1"
        );
        assert_eq!(ahead_behind(&s.ana), (2, 0));
    }

    #[test]
    fn pull_merge_fast_forwards_even_when_config_says_not_to() {
        let s = Setup::new("pull-merge-ff");
        commit(&s.bo, "b.txt", "bo\n", "bo's work", 2_000);
        push(&s.bo, false, None).unwrap();
        git(&s.ana, &["config", "pull.ff", "false"]);
        pull(&s.ana, PullMode::Merge).unwrap();
        assert_eq!(
            git(&s.ana, &["rev-list", "--count", "--merges", "HEAD"]),
            "0"
        );
        assert_eq!(head(&s.ana, "HEAD"), head(&s.bo, "HEAD"));
    }

    #[test]
    fn first_push_follows_the_branch_push_remote() {
        let s = Setup::new("push-remote");
        let fork = bare_remote("push-remote-fork");
        git(&s.ana, &["remote", "add", "fork", fork.to_str().unwrap()]);
        git(&s.ana, &["config", "remote.pushDefault", "origin"]);
        git(&s.ana, &["switch", "-q", "-c", "topic"]);
        git(&s.ana, &["config", "branch.topic.pushRemote", "fork"]);
        commit(&s.ana, "t.txt", "1\n", "topic", 2_000);

        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&fork, "topic"), head(&s.ana, "HEAD"));
        assert_eq!(
            status::read(&s.ana).unwrap().upstream.as_deref(),
            Some("fork/topic")
        );
        let _ = fs::remove_dir_all(&fork);
    }

    #[test]
    fn force_push_with_lease_replaces_a_rewritten_commit() {
        let s = Setup::new("force");
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        push(&s.ana, false, None).unwrap();
        git(
            &s.ana,
            &["commit", "-q", "--amend", "-m", "second, reworded"],
        );
        assert_eq!(ahead_behind(&s.ana), (1, 1));

        assert!(push(&s.ana, false, None).is_err());
        push(&s.ana, true, None).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));
    }

    #[test]
    fn pushes_a_named_branch_whatever_is_checked_out() {
        let s = Setup::new("named");
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        git(&s.ana, &["switch", "-q", "-c", "other"]);
        push(&s.ana, false, Some("main")).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "main"));
        assert!(git(&s.server, &["branch", "--list", "other"]).is_empty());

        // A first push sets that branch's upstream, not the current one's.
        git(&s.ana, &["branch", "third"]);
        push(&s.ana, false, Some("third")).unwrap();
        assert_eq!(
            git(&s.ana, &["rev-parse", "--abbrev-ref", "third@{upstream}"]),
            "origin/third"
        );
        assert_eq!(status::read(&s.ana).unwrap().upstream, None);

        let err = push(&s.ana, true, Some("gone")).unwrap_err().to_string();
        assert!(err.contains("Nothing was pushed"), "{err}");
    }

    #[test]
    fn a_background_fetch_doesnt_let_a_force_push_drop_remote_work() {
        if !cli::git_at_least(2, 30) {
            return;
        }
        let s = Setup::new("if-includes");
        commit(&s.bo, "b.txt", "bo\n", "bo's work", 2_000);
        push(&s.bo, false, None).unwrap();
        let bo_head = head(&s.bo, "HEAD");
        git(&s.ana, &["commit", "-q", "--amend", "-m", "base, reworded"]);
        // The lease alone is satisfied once this has seen Bo's commit.
        fetch_unattended(&s.ana, || true).unwrap();
        assert!(!s.ana.join(".git/FETCH_HEAD").exists());

        assert!(push(&s.ana, true, None).is_err());
        assert_eq!(head(&s.server, "main"), bo_head);
    }

    #[test]
    fn an_unattended_fetch_can_be_stopped() {
        let s = Setup::new("stop-fetch");
        let err = fetch_unattended(&s.ana, || false).unwrap_err();
        assert!(err.is::<cli::Cancelled>(), "{err}");
    }

    #[test]
    fn a_force_push_replaces_only_the_checked_out_branch_even_when_matching() {
        let s = Setup::new("matching");
        git(&s.ana, &["config", "push.default", "matching"]);
        git(&s.ana, &["switch", "-q", "-c", "feature"]);
        push(&s.ana, false, None).unwrap();
        // Rewrite both branches; a plain `git push --force-with-lease` would
        // replace both on the server.
        for b in ["feature", "main"] {
            git(&s.ana, &["switch", "-q", b]);
            git(
                &s.ana,
                &["commit", "-q", "--amend", "-m", &format!("{b}, reworded")],
            );
        }
        let old_feature = head(&s.server, "feature");

        push(&s.ana, true, Some("main")).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "main"));
        assert_eq!(head(&s.server, "feature"), old_feature);
    }

    #[test]
    fn push_follows_an_upstream_of_another_name() {
        let s = Setup::new("other-name");
        git(
            &s.ana,
            &["switch", "-q", "-c", "local-name", "--track", "origin/main"],
        );
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);

        // `simple` refuses, as git does.
        let err = push(&s.ana, false, None).unwrap_err().to_string();
        assert!(err.contains("push.default"), "{err}");
        assert!(git(&s.server, &["branch", "--list", "local-name"]).is_empty());

        git(&s.ana, &["config", "push.default", "upstream"]);
        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));
        assert_eq!(ahead_behind(&s.ana), (0, 0));
    }

    #[test]
    fn push_follows_the_remotes_push_mapping() {
        let s = Setup::new("push-map");
        git(
            &s.ana,
            &[
                "config",
                "remote.origin.push",
                "refs/heads/main:refs/heads/review",
            ],
        );
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        let main_before = head(&s.server, "main");

        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "review"), head(&s.ana, "HEAD"));
        assert_eq!(head(&s.server, "main"), main_before);

        // A mapping that doesn't cover the branch: git would push nothing.
        git(&s.ana, &["switch", "-q", "-c", "other"]);
        let err = push(&s.ana, false, None).unwrap_err().to_string();
        assert!(err.contains("remote.origin.push"), "{err}");
        assert!(git(&s.server, &["branch", "--list", "other"]).is_empty());
    }

    #[test]
    fn push_sends_the_branch_to_every_mapped_destination() {
        let s = Setup::new("push-maps");
        for spec in [
            "refs/heads/*:refs/heads/archive/*",
            "refs/heads/main:review",
        ] {
            git(&s.ana, &["config", "--add", "remote.origin.push", spec]);
        }
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        push(&s.ana, false, None).unwrap();
        let local = head(&s.ana, "HEAD");
        assert_eq!(head(&s.server, "archive/main"), local);
        assert_eq!(head(&s.server, "review"), local);
    }

    #[test]
    fn a_matching_push_mapping_pushes_only_existing_branches() {
        let s = Setup::new("push-colon");
        git(&s.ana, &["config", "remote.origin.push", ":"]);
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));

        // Not on the remote: `:` pushes nothing for it, as git would.
        git(&s.ana, &["switch", "-q", "-c", "local-only"]);
        assert!(push(&s.ana, false, None).is_err());
        assert!(git(&s.server, &["branch", "--list", "local-only"]).is_empty());
    }

    #[test]
    fn a_mapped_first_push_tracks_the_branch_it_went_to() {
        let s = Setup::new("map-track");
        git(
            &s.ana,
            &["config", "remote.origin.push", "refs/heads/*:refs/heads/*"],
        );
        git(&s.ana, &["switch", "-q", "-c", "topic"]);
        commit(&s.ana, "t.txt", "1\n", "topic", 2_000);
        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "topic"), head(&s.ana, "HEAD"));
        assert_eq!(
            status::read(&s.ana).unwrap().upstream.as_deref(),
            Some("origin/topic")
        );
    }

    #[test]
    fn a_mapped_first_push_to_a_short_name_tracks_it() {
        let s = Setup::new("map-short");
        git(&s.ana, &["switch", "-q", "-c", "topic"]);
        git(
            &s.ana,
            &["config", "remote.origin.push", "refs/heads/topic:topic"],
        );
        push(&s.ana, false, None).unwrap();
        assert_eq!(
            status::read(&s.ana).unwrap().upstream.as_deref(),
            Some("origin/topic")
        );

        // A tag destination pushes but sets no upstream.
        git(&s.ana, &["switch", "-q", "-c", "tagged"]);
        git(
            &s.ana,
            &[
                "config",
                "remote.origin.push",
                "refs/heads/tagged:refs/tags/v1",
            ],
        );
        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "refs/tags/v1"), head(&s.ana, "HEAD"));
        assert_eq!(status::read(&s.ana).unwrap().upstream, None);
    }

    #[test]
    fn a_matching_mapping_asks_the_push_url() {
        let s = Setup::new("pushurl");
        let push_server = bare_remote("pushurl-push");
        git(
            &s.ana,
            &[
                "remote",
                "set-url",
                "--push",
                "origin",
                push_server.to_str().unwrap(),
            ],
        );
        git(&s.ana, &["config", "remote.origin.push", ":"]);
        // main is on the fetch server but not the push server: nothing to push.
        assert!(push(&s.ana, false, None).is_err());
        assert!(git(&push_server, &["branch", "--list", "main"]).is_empty());
        let _ = fs::remove_dir_all(&push_server);
    }

    #[test]
    fn push_refuses_several_upstream_branches() {
        let s = Setup::new("multi-merge");
        git(&s.ana, &["config", "push.default", "upstream"]);
        git(
            &s.ana,
            &["config", "--add", "branch.main.merge", "refs/heads/other"],
        );
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        let before = head(&s.server, "main");

        let err = push(&s.ana, false, None).unwrap_err().to_string();
        assert!(err.contains("upstream branches"), "{err}");
        assert_eq!(head(&s.server, "main"), before);

        // `current` doesn't use the upstream, so it still pushes.
        git(&s.ana, &["config", "push.default", "current"]);
        push(&s.ana, false, None).unwrap();
        assert_eq!(head(&s.server, "main"), head(&s.ana, "HEAD"));
    }

    #[test]
    fn a_tag_named_like_the_branch_doesnt_confuse_push_or_pull() {
        let s = Setup::new("tag-clash");
        git(&s.ana, &["tag", "main"]);
        commit(&s.ana, "a.txt", "2\n", "second", 2_000);
        push(&s.ana, false, None).unwrap();
        pull(&s.ana, PullMode::Default).unwrap();
        assert_eq!(head(&s.server, "refs/heads/main"), head(&s.ana, "HEAD"));
    }

    #[test]
    fn force_with_lease_refuses_unfetched_remote_work() {
        let s = Setup::new("lease");
        // Bo pushes work Ana hasn't fetched; Ana's forced push must not erase it.
        commit(&s.bo, "b.txt", "bo\n", "bo's work", 2_000);
        push(&s.bo, false, None).unwrap();
        let bo_head = head(&s.bo, "HEAD");
        git(&s.ana, &["commit", "-q", "--amend", "-m", "base, reworded"]);

        let err = push(&s.ana, true, None).unwrap_err().to_string();
        assert!(
            err.contains("stale info") || err.contains("rejected"),
            "{err}"
        );
        assert_eq!(head(&s.server, "main"), bo_head);
    }

    #[test]
    fn a_tag_is_pushed_alone_and_deleted_on_the_remote() {
        let s = Setup::new("remote-tag");
        git(&s.ana, &["config", "push.followTags", "true"]);
        git(&s.ana, &["tag", "-a", "-m", "one", "v1"]);
        git(&s.ana, &["tag", "-a", "-m", "two", "v2"]);
        // A branch of the same name mustn't be pushed or deleted instead.
        git(&s.ana, &["branch", "v1"]);
        git(
            &s.ana,
            &["push", "-q", "--no-follow-tags", "origin", "refs/heads/v1"],
        );
        push_tag(&s.ana, "origin", "v1").unwrap();
        assert_eq!(git(&s.server, &["tag"]), "v1");
        assert_eq!(
            head(&s.server, "refs/tags/v1"),
            head(&s.ana, "refs/tags/v1")
        );

        // Moved here since: the remote's stays.
        git(&s.ana, &["tag", "-f", "-a", "-m", "again", "v1"]);
        let err = push_tag(&s.ana, "origin", "v1").unwrap_err().to_string();
        assert!(err.contains("already exists"), "{err}");

        delete_remote_tag(&s.ana, "origin", "v1").unwrap();
        assert_eq!(git(&s.server, &["tag"]), "");
        assert_eq!(git(&s.ana, &["tag"]), "v1\nv2");
        assert!(git(&s.server, &["branch"]).contains("v1"));
        let err = delete_remote_tag(&s.ana, "origin", "v1")
            .unwrap_err()
            .to_string();
        assert!(err.contains("has no tag named 'v1'"), "{err}");

        // On the second of two places the remote pushes to, as when an
        // earlier try only got as far as the first.
        let mirror = crate::git::test_support::bare_remote("remote-tag-mirror");
        for url in [&s.server, &mirror] {
            let url = url.to_str().unwrap();
            git(
                &s.ana,
                &["remote", "set-url", "--add", "--push", "origin", url],
            );
        }
        let spec = "refs/tags/v2:refs/tags/v2";
        let to = mirror.to_str().unwrap();
        git(&s.ana, &["push", "-q", "--no-follow-tags", to, spec]);
        delete_remote_tag(&s.ana, "origin", "v2").unwrap();
        assert_eq!(git(&mirror, &["tag"]), "");
        let _ = fs::remove_dir_all(&mirror);
    }

    #[test]
    fn helpful_errors_without_upstream_or_remote() {
        let s = Setup::new("no-upstream");
        git(&s.ana, &["switch", "-q", "-c", "local-only"]);
        let err = pull(&s.ana, PullMode::Default).unwrap_err().to_string();
        assert!(err.contains("no upstream"), "{err}");

        git(&s.ana, &["switch", "-q", "--detach"]);
        let err = push(&s.ana, false, None).unwrap_err().to_string();
        assert!(err.contains("detached"), "{err}");

        let lonely = temp_repo("no-remote");
        commit(&lonely, "a.txt", "1\n", "base", 1_000);
        let err = push(&lonely, false, None).unwrap_err().to_string();
        assert!(err.contains("no remote"), "{err}");
        let _ = fs::remove_dir_all(&lonely);
    }

    #[test]
    fn git_errors_from_an_unreachable_remote_are_passed_on() {
        let s = Setup::new("unreachable");
        let missing = s.server.with_extension("missing");
        git(
            &s.ana,
            &["remote", "set-url", "origin", missing.to_str().unwrap()],
        );
        let err = fetch(&s.ana).unwrap_err().to_string();
        assert!(err.starts_with("git fetch failed:"), "{err}");
        assert!(
            err.contains("does not appear to be a git repository"),
            "{err}"
        );
    }
}
