//! Creating, renaming, deleting and checking out branches, through the `git` CLI.

use std::path::Path;

use anyhow::{Result, bail};
use serde::Deserialize;

use super::cli::{self, Access};
use super::refspec;

/// What to check out. Mirrors the kinds of ref the UI shows.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CheckoutTarget {
    /// A local branch, by short name (`main`).
    Local { name: String },
    /// A remote-tracking branch, by short name (`origin/main`). Checks out a
    /// local branch tracking it, creating one if needed.
    Remote { name: String },
    /// Any commit-ish (a tag or a commit id), checked out as a detached HEAD.
    Detached { target: String },
}

/// Checks a branch name the way git does, so the user gets git's verdict
/// before anything runs. Also rejects a leading `-`, which git would read as
/// an option.
pub fn validate_name(dir: &Path, name: &str) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        bail!("the branch name is empty");
    }
    if trimmed != name {
        bail!("a branch name can't start or end with spaces");
    }
    if name.starts_with('-') {
        bail!("a branch name can't start with '-'");
    }
    let ok = cli::run(
        dir,
        Access::Read,
        &["check-ref-format", "--branch", name],
        None,
        &[1, 128],
    )
    .map(|out| !out.is_empty())?;
    if !ok {
        bail!("'{name}' isn't a valid branch name");
    }
    Ok(())
}

pub(super) fn local_exists(dir: &Path, name: &str) -> Result<bool> {
    let full = format!("refs/heads/{name}");
    let out = cli::run(
        dir,
        Access::Read,
        &["rev-parse", "--verify", "-q", &full],
        None,
        &[1],
    )?;
    Ok(!out.is_empty())
}

/// Creates branch `name` at `start` (a commit-ish; HEAD when None), and
/// switches to it when `checkout` is set.
pub fn create(dir: &Path, name: &str, start: Option<&str>, checkout: bool) -> Result<()> {
    validate_name(dir, name)?;
    if local_exists(dir, name)? {
        bail!("a branch named '{name}' already exists");
    }
    if start.is_some_and(|s| s.starts_with('-')) {
        bail!("'{}' isn't a commit", start.unwrap_or_default());
    }
    // Tracking follows the user's branch.autoSetupMerge, as in a terminal.
    let mut args = if checkout {
        vec!["switch", "-c", name]
    } else {
        vec!["branch", name]
    };
    args.extend(start);
    cli::write(dir, &args, None)?;
    Ok(())
}

/// Renames a local branch. Its upstream and reflog move with it.
pub fn rename(dir: &Path, old: &str, new: &str) -> Result<()> {
    validate_name(dir, new)?;
    if !local_exists(dir, old)? {
        bail!("there's no local branch named '{old}'");
    }
    if old != new && local_exists(dir, new)? {
        bail!("a branch named '{new}' already exists");
    }
    cli::write(dir, &["branch", "-m", old, new], None)?;
    Ok(())
}

/// Deletes a local branch. Without `force`, git refuses when the branch has
/// commits that aren't merged into its upstream or HEAD, and its message
/// says so; the UI then offers to force it.
pub fn delete(dir: &Path, name: &str, force: bool) -> Result<()> {
    if !local_exists(dir, name)? {
        bail!("there's no local branch named '{name}'");
    }
    let flag = if force { "-D" } else { "-d" };
    cli::write(dir, &["branch", flag, name], None)?;
    Ok(())
}

/// The remote and branch name there for a remote-tracking branch's short
/// name (`origin/topic` → `origin`, `topic`), found by mapping
/// `refs/remotes/<short>` back through the remotes' fetch refspecs, so
/// remotes with slashes in their names, remotes that fetch into another
/// folder (`upstream` into `refs/remotes/review/*`) and exact or mid-pattern
/// mappings all work. The most specific mapping wins. None when no fetch
/// refspec maps to it.
pub(super) fn remote_branch_source(dir: &Path, short: &str) -> Result<Option<(String, String)>> {
    let out = cli::run(
        dir,
        Access::Read,
        &["config", "--get-regexp", r"^remote\..*\.fetch$"],
        None,
        &[1],
    )?;
    let full = format!("refs/remotes/{short}");
    let text = String::from_utf8_lossy(&out);
    Ok(text
        .lines()
        .filter_map(|line| {
            let (key, spec) = line.split_once(' ')?;
            let remote = key.strip_prefix("remote.")?.strip_suffix(".fetch")?;
            let (src, dst) = refspec::sides(spec)?;
            let (specificity, source) = refspec::map(dst, src, &full)?;
            let branch = source.strip_prefix("refs/heads/")?;
            (!branch.is_empty()).then(|| (specificity, remote.to_owned(), branch.to_owned()))
        })
        .max_by_key(|(specificity, ..)| *specificity)
        .map(|(_, remote, branch)| (remote, branch)))
}

/// Switches to a branch or commit. Local changes are carried over when they
/// don't conflict; otherwise git refuses and its message is the error.
pub fn checkout(dir: &Path, target: &CheckoutTarget) -> Result<()> {
    match target {
        CheckoutTarget::Local { name } => {
            if !local_exists(dir, name)? {
                bail!("there's no local branch named '{name}'");
            }
            cli::write(dir, &["switch", "--no-guess", name], None)?;
        }
        CheckoutTarget::Remote { name } => {
            let Some((remote, branch)) = remote_branch_source(dir, name)? else {
                bail!("'{name}' isn't a remote branch");
            };
            let branch = branch.as_str();
            if branch == "HEAD" {
                bail!("'{name}' isn't a branch");
            }
            if local_exists(dir, branch)? {
                // A local branch of that name already exists: use it rather
                // than failing or creating a second one.
                cli::write(dir, &["switch", "--no-guess", branch], None)?;
            } else {
                // Track the remote and branch found above. --track would make
                // git work them out again from the tracking ref, and with
                // overlapping fetch mappings it can pick a different one.
                let full = format!("refs/remotes/{name}");
                cli::write(
                    dir,
                    &["switch", "--no-guess", "--no-track", "-c", branch, &full],
                    None,
                )?;
                cli::write(
                    dir,
                    &["config", &format!("branch.{branch}.remote"), &remote],
                    None,
                )?;
                let merge = format!("refs/heads/{branch}");
                cli::write(
                    dir,
                    &["config", &format!("branch.{branch}.merge"), &merge],
                    None,
                )?;
                // --no-track skips branch.autoSetupRebase too; apply it as
                // --track would for a remote branch.
                let out = cli::run(
                    dir,
                    Access::Read,
                    &["config", "--get", "branch.autoSetupRebase"],
                    None,
                    &[1],
                )?;
                if matches!(String::from_utf8_lossy(&out).trim(), "always" | "remote") {
                    cli::write(
                        dir,
                        &["config", &format!("branch.{branch}.rebase"), "true"],
                        None,
                    )?;
                }
            }
        }
        CheckoutTarget::Detached { target } => {
            if target.starts_with('-') {
                bail!("'{target}' isn't a commit");
            }
            cli::write(dir, &["switch", "--detach", target], None)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};
    use std::fs;

    fn branches(dir: &Path) -> Vec<String> {
        git(dir, &["branch", "--format=%(refname:short)"])
            .lines()
            .map(str::to_owned)
            .collect()
    }

    fn current(dir: &Path) -> String {
        git(dir, &["branch", "--show-current"])
    }

    #[test]
    fn create_rename_and_delete() {
        let dir = temp_repo("branch-crud");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        let base = git(&dir, &["rev-parse", "HEAD"]);
        commit(&dir, "a.txt", "2\n", "second", 2_000);

        create(&dir, "feature", Some(&base), false).unwrap();
        assert_eq!(branches(&dir), ["feature", "main"]);
        assert_eq!(current(&dir), "main");
        assert_eq!(git(&dir, &["rev-parse", "feature"]), base);

        create(&dir, "topic/one", None, true).unwrap();
        assert_eq!(current(&dir), "topic/one");
        assert_eq!(
            git(&dir, &["rev-parse", "HEAD"]),
            git(&dir, &["rev-parse", "main"])
        );

        assert!(create(&dir, "feature", None, false).is_err());
        let err = create(&dir, "bad..name", None, false).unwrap_err();
        assert!(err.to_string().contains("isn't a valid"), "{err}");
        assert!(create(&dir, "-x", None, false).is_err());
        assert!(create(&dir, " spaced", None, false).is_err());

        rename(&dir, "topic/one", "topic/two").unwrap();
        assert_eq!(current(&dir), "topic/two");
        assert!(rename(&dir, "topic/two", "feature").is_err());
        assert!(rename(&dir, "missing", "whatever").is_err());

        // `feature` is behind main, so it's merged and deletes without force.
        delete(&dir, "feature", false).unwrap();
        assert_eq!(branches(&dir), ["main", "topic/two"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleting_an_unmerged_branch_needs_force() {
        let dir = temp_repo("branch-unmerged");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        create(&dir, "side", None, true).unwrap();
        commit(&dir, "b.txt", "1\n", "side work", 2_000);
        checkout(
            &dir,
            &CheckoutTarget::Local {
                name: "main".into(),
            },
        )
        .unwrap();

        let err = delete(&dir, "side", false).unwrap_err().to_string();
        assert!(err.contains("not fully merged"), "{err}");
        assert!(branches(&dir).contains(&"side".to_owned()));
        delete(&dir, "side", true).unwrap();
        assert_eq!(branches(&dir), ["main"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkout_local_and_detached() {
        let dir = temp_repo("checkout");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        git(&dir, &["tag", "v1"]);
        create(&dir, "other", None, false).unwrap();
        checkout(
            &dir,
            &CheckoutTarget::Local {
                name: "other".into(),
            },
        )
        .unwrap();
        assert_eq!(current(&dir), "other");

        checkout(
            &dir,
            &CheckoutTarget::Detached {
                target: "v1".into(),
            },
        )
        .unwrap();
        assert_eq!(current(&dir), "");
        assert!(
            checkout(
                &dir,
                &CheckoutTarget::Local {
                    name: "nope".into()
                }
            )
            .is_err()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checkout_remote_branch_creates_a_tracking_branch() {
        use crate::git::test_support::{bare_remote, clone_of};
        let server = bare_remote("checkout-remote-server");
        let ana = clone_of(&server, "checkout-remote-ana");
        commit(&ana, "a.txt", "1\n", "base", 1_000);
        git(&ana, &["push", "-q", "-u", "origin", "main"]);
        git(&ana, &["switch", "-q", "-c", "feature"]);
        commit(&ana, "b.txt", "1\n", "feature", 2_000);
        git(&ana, &["push", "-q", "origin", "feature"]);
        let bo = clone_of(&server, "checkout-remote-bo");

        let target = CheckoutTarget::Remote {
            name: "origin/feature".into(),
        };
        checkout(&bo, &target).unwrap();
        assert_eq!(current(&bo), "feature");
        assert_eq!(
            git(&bo, &["rev-parse", "--abbrev-ref", "@{u}"]),
            "origin/feature"
        );
        // Again, now that a local branch exists: switches to it.
        checkout(
            &bo,
            &CheckoutTarget::Local {
                name: "main".into(),
            },
        )
        .unwrap();
        checkout(&bo, &target).unwrap();
        assert_eq!(current(&bo), "feature");
        assert_eq!(branches(&bo), ["feature", "main"]);

        // A remote whose name has a slash: the branch keeps its own slashes.
        git(&bo, &["remote", "add", "team/up", server.to_str().unwrap()]);
        git(&ana, &["switch", "-q", "-c", "topic/sub"]);
        git(&ana, &["push", "-q", "origin", "topic/sub"]);
        git(&bo, &["fetch", "-q", "team/up"]);
        let nested = CheckoutTarget::Remote {
            name: "team/up/topic/sub".into(),
        };
        checkout(&bo, &nested).unwrap();
        assert_eq!(current(&bo), "topic/sub");
        assert_eq!(
            git(&bo, &["rev-parse", "--abbrev-ref", "@{u}"]),
            "team/up/topic/sub"
        );

        // A remote that fetches into a folder of another name.
        git(
            &bo,
            &["remote", "add", "upstream", server.to_str().unwrap()],
        );
        git(
            &bo,
            &[
                "config",
                "remote.upstream.fetch",
                "+refs/heads/*:refs/remotes/review/*",
            ],
        );
        git(&ana, &["switch", "-q", "-c", "mapped"]);
        git(&ana, &["push", "-q", "origin", "mapped"]);
        git(&bo, &["fetch", "-q", "upstream"]);
        let mapped = CheckoutTarget::Remote {
            name: "review/mapped".into(),
        };
        checkout(&bo, &mapped).unwrap();
        assert_eq!(current(&bo), "mapped");
        assert_eq!(git(&bo, &["config", "branch.mapped.remote"]), "upstream");

        // The snapshot names the same branches, for labels such as "Check out topic/sub".
        let refs = crate::git::repo::load(&bo).unwrap().refs;
        let followed = |short: &str| {
            refs.iter()
                .find(|r| r.short == short)
                .and_then(|r| r.branch.clone())
        };
        assert_eq!(followed("team/up/topic/sub").as_deref(), Some("topic/sub"));
        assert_eq!(followed("review/mapped").as_deref(), Some("mapped"));
        assert_eq!(followed("origin/main").as_deref(), Some("main"));

        // Exact, mid-pattern and empty-match mappings.
        for b in ["exact", "qa1release", "qa"] {
            git(&ana, &["switch", "-q", "-c", b, "main"]);
            git(&ana, &["push", "-q", "origin", b]);
        }
        for spec in [
            "+refs/heads/exact:refs/remotes/pinned/exact",
            "+refs/heads/qa*release:refs/remotes/rel/qa*release",
            "+refs/heads/qa*:refs/remotes/qas/qa*",
        ] {
            git(&bo, &["config", "--add", "remote.upstream.fetch", spec]);
        }
        git(&bo, &["fetch", "-q", "upstream"]);
        for (name, branch) in [
            ("pinned/exact", "exact"),
            ("rel/qa1release", "qa1release"),
            ("qas/qa", "qa"),
        ] {
            checkout(&bo, &CheckoutTarget::Remote { name: name.into() }).unwrap();
            assert_eq!(current(&bo), branch);
            assert_eq!(
                git(&bo, &["config", &format!("branch.{branch}.remote")]),
                "upstream"
            );
            assert_eq!(
                git(&bo, &["config", &format!("branch.{branch}.merge")]),
                format!("refs/heads/{branch}")
            );
        }

        // Overlapping mappings: the upstream is the branch the chosen
        // mapping names, not whichever mapping git would try first.
        git(&ana, &["switch", "-q", "-c", "b", "main"]);
        git(&ana, &["push", "-q", "origin", "b"]);
        git(&bo, &["remote", "add", "overlap", server.to_str().unwrap()]);
        git(
            &bo,
            &[
                "config",
                "remote.overlap.fetch",
                "+refs/heads/qa*release:refs/remotes/ov/*",
            ],
        );
        git(
            &bo,
            &[
                "config",
                "--add",
                "remote.overlap.fetch",
                "+refs/heads/b:refs/remotes/ov/x",
            ],
        );
        git(&bo, &["fetch", "-q", "overlap"]);
        checkout(
            &bo,
            &CheckoutTarget::Remote {
                name: "ov/x".into(),
            },
        )
        .unwrap();
        assert_eq!(current(&bo), "b");
        assert_eq!(git(&bo, &["config", "branch.b.remote"]), "overlap");
        assert_eq!(git(&bo, &["config", "branch.b.merge"]), "refs/heads/b");

        // branch.autoSetupRebase still applies.
        git(&bo, &["config", "branch.autoSetupRebase", "remote"]);
        git(&ana, &["switch", "-q", "-c", "rebased", "main"]);
        git(&ana, &["push", "-q", "origin", "rebased"]);
        git(&bo, &["fetch", "-q", "origin"]);
        checkout(
            &bo,
            &CheckoutTarget::Remote {
                name: "origin/rebased".into(),
            },
        )
        .unwrap();
        assert_eq!(git(&bo, &["config", "branch.rebased.rebase"]), "true");

        for dir in [server, ana, bo] {
            let _ = fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn checkout_refuses_to_overwrite_local_changes() {
        let dir = temp_repo("checkout-dirty");
        commit(&dir, "a.txt", "1\n", "base", 1_000);
        create(&dir, "other", None, true).unwrap();
        commit(&dir, "a.txt", "other\n", "other", 2_000);
        checkout(
            &dir,
            &CheckoutTarget::Local {
                name: "main".into(),
            },
        )
        .unwrap();
        fs::write(dir.join("a.txt"), "dirty\n").unwrap();

        let err = checkout(
            &dir,
            &CheckoutTarget::Local {
                name: "other".into(),
            },
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("a.txt"), "{err}");
        assert_eq!(current(&dir), "main");
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "dirty\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
