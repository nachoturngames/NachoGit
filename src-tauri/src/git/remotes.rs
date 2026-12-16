//! Listing and managing a repository's remotes. Fetching from them and
//! pushing to them is in [`super::remote`].

use std::path::Path;

use anyhow::{Result, bail};
use gix::bstr::ByteSlice;
use serde::Serialize;

use super::cli::{self, Access};

/// A remote, as the repository's config has it.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteInfo {
    pub name: String,
    /// Where it fetches from, as written in the config. None when the remote
    /// has settings but no URL.
    pub url: Option<String>,
    /// Where it pushes to, when that's set apart from `url`.
    pub push_url: Option<String>,
}

/// The remotes `git remote` would list, by name.
pub fn list(repo: &gix::Repository) -> Vec<RemoteInfo> {
    use gix::config::Source;

    let config = repo.config_snapshot();
    let Some(sections) = config.plumbing().sections_by_name("remote") else {
        return Vec::new();
    };
    let mut found: Vec<(RemoteInfo, bool)> = Vec::new();
    for section in sections {
        let Some(name) = section.header().subsection_name() else {
            continue;
        };
        let name = name.to_str_lossy();
        let at = match found.iter().position(|(r, _)| r.name == name) {
            Some(at) => at,
            None => {
                let remote = RemoteInfo {
                    name: name.into_owned(),
                    url: None,
                    push_url: None,
                };
                found.push((remote, false));
                found.len() - 1
            }
        };
        let (remote, here) = &mut found[at];
        let first = |key: &str| {
            let values = section.values(key);
            values.first().map(|v| v.to_str_lossy().into_owned())
        };
        remote.url = remote.url.take().or_else(|| first("url"));
        remote.push_url = remote.push_url.take().or_else(|| first("pushurl"));
        *here |= matches!(section.meta().source, Source::Local | Source::Worktree);
    }
    // The user's own config can hold settings for `origin` everywhere, which
    // doesn't give every repository that remote.
    let mut remotes: Vec<RemoteInfo> = found
        .into_iter()
        .filter(|(r, here)| *here || r.url.is_some())
        .map(|(r, _)| r)
        .collect();
    remotes.sort_by(|a, b| a.name.cmp(&b.name));
    remotes
}

fn checked_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() {
        bail!("the remote's name is empty");
    }
    // Git takes such a name, but then can't be told to use the remote.
    if name.starts_with('-') {
        bail!("'{name}' isn't a valid remote name");
    }
    Ok(name)
}

fn checked_url(url: &str) -> Result<&str> {
    let url = url.trim();
    if url.is_empty() {
        bail!("the remote's URL is empty");
    }
    if url.starts_with('-') {
        bail!("{url} isn't a repository URL");
    }
    Ok(url)
}

/// Adds a remote, without fetching from it.
pub fn add(dir: &Path, name: &str, url: &str) -> Result<()> {
    let (name, url) = (checked_name(name)?, checked_url(url)?);
    cli::write(dir, &["remote", "add", "--", name, url], None)?;
    Ok(())
}

/// Renames a remote, and with it its remote-tracking branches and the
/// settings of the branches that track them.
pub fn rename(dir: &Path, old: &str, new: &str) -> Result<()> {
    let new = checked_name(new)?;
    if old == new {
        return Ok(());
    }
    cli::write(dir, &["remote", "rename", "--", old, new], None)?;
    Ok(())
}

/// Changes where a remote fetches from, and where it pushes to unless it has
/// a push URL of its own.
pub fn set_url(dir: &Path, name: &str, url: &str) -> Result<()> {
    let url = checked_url(url)?;
    // Git fetches from the first URL it reads. One from another file, such as
    // an included one, would still come before the new one.
    let key = format!("remote.{name}.url");
    let first = |scope: &[&str]| -> Result<Option<String>> {
        let args = [&["config"], scope, &["--get-all", &key]].concat();
        let out = cli::run(dir, Access::Read, &args, None, &[1])?;
        Ok(String::from_utf8_lossy(&out)
            .lines()
            .next()
            .map(str::to_owned))
    };
    let used = first(&[])?;
    if used.is_some() && used != first(&["--local", "--no-includes"])? {
        bail!(
            "{name}'s URL is set outside this repository's own git config, so it can only be changed there"
        );
    }
    cli::write(dir, &["remote", "set-url", "--", name, url], None)?;
    Ok(())
}

/// Removes a remote with its remote-tracking branches and settings. Local
/// branches that tracked it stay, without an upstream.
pub fn remove(dir: &Path, name: &str) -> Result<()> {
    cli::write(dir, &["remote", "remove", "--", name], None)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::git::test_support::{bare_remote, commit, git, temp_repo};

    fn remotes(dir: &Path) -> Vec<RemoteInfo> {
        list(&gix::discover(dir).unwrap())
    }

    fn remote(name: &str, url: &str) -> RemoteInfo {
        RemoteInfo {
            name: name.into(),
            url: Some(url.into()),
            push_url: None,
        }
    }

    #[test]
    fn adds_lists_and_changes_remotes() {
        let dir = temp_repo("remotes-edit");
        assert_eq!(remotes(&dir), []);
        add(&dir, " upstream ", " https://example.com/up.git ").unwrap();
        add(&dir, "origin", "git@example.com:me/fork.git").unwrap();
        assert_eq!(
            remotes(&dir),
            [
                remote("origin", "git@example.com:me/fork.git"),
                remote("upstream", "https://example.com/up.git"),
            ]
        );
        set_url(&dir, "origin", "https://example.com/new.git").unwrap();
        git(
            &dir,
            &["remote", "set-url", "--push", "origin", "ssh://push/x.git"],
        );
        let origin = remotes(&dir).remove(0);
        assert_eq!(origin.url.as_deref(), Some("https://example.com/new.git"));
        assert_eq!(origin.push_url.as_deref(), Some("ssh://push/x.git"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn doesnt_change_a_url_that_another_config_file_sets() {
        let dir = temp_repo("remotes-included");
        fs::write(
            dir.join(".git/shared"),
            "[remote \"origin\"]\n\turl = https://example.com/shared.git\n",
        )
        .unwrap();
        git(&dir, &["config", "include.path", "shared"]);
        let err = set_url(&dir, "origin", "https://example.com/new.git").unwrap_err();
        assert!(err.to_string().contains("outside this repository"), "{err}");
        assert_eq!(
            git(&dir, &["config", "--get-all", "remote.origin.url"]),
            "https://example.com/shared.git"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_bad_names_and_urls() {
        let dir = temp_repo("remotes-bad");
        add(&dir, "origin", "https://example.com/a.git").unwrap();
        for (name, url) in [
            ("", "x"),
            ("-x", "x"),
            ("a b", "x"),
            ("origin", "x"),
            ("new", " "),
            ("new", "--upload-pack=x"),
        ] {
            assert!(add(&dir, name, url).is_err(), "{name:?} {url:?}");
        }
        assert!(rename(&dir, "origin", "-x").is_err());
        assert!(rename(&dir, "missing", "other").is_err());
        assert!(set_url(&dir, "missing", "x").is_err());
        assert!(set_url(&dir, "origin", "-x").is_err());
        assert!(remove(&dir, "missing").is_err());
        assert_eq!(
            remotes(&dir),
            [remote("origin", "https://example.com/a.git")]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn renaming_and_removing_take_the_tracking_along() {
        let server = bare_remote("remotes-server");
        let dir = temp_repo("remotes-tracking");
        commit(&dir, "a.txt", "1\n", "one", 1_000);
        add(&dir, "origin", server.to_str().unwrap()).unwrap();
        git(&dir, &["push", "-q", "-u", "origin", "main"]);

        rename(&dir, "origin", "team").unwrap();
        assert_eq!(git(&dir, &["config", "branch.main.remote"]), "team");
        assert_eq!(
            git(
                &dir,
                &["for-each-ref", "--format=%(refname)", "refs/remotes"]
            ),
            "refs/remotes/team/main"
        );

        remove(&dir, "team").unwrap();
        assert_eq!(remotes(&dir), []);
        assert_eq!(git(&dir, &["for-each-ref", "refs/remotes"]), "");
        assert_eq!(
            git(&dir, &["for-each-ref", "refs/heads"]).lines().count(),
            1
        );
        assert!(!git(&dir, &["config", "--local", "--list"]).contains("branch.main"));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&server);
    }
}
