//! Which of a repository's remotes are on GitHub or GitLab, read from their
//! URLs.

use std::collections::HashMap;
use std::path::Path;
use std::process::{Command, Stdio};

use anyhow::{Result, bail};

use super::accounts::Host;
use super::{Kind, Project};
use crate::git::cli;

/// The projects to ask about a repository's commits. Someone who adds a
/// remote for every contributor shouldn't have all of them asked.
const MAX_PROJECTS: usize = 3;

/// A remote that's on a forge.
#[derive(Clone, Debug)]
pub struct Located {
    pub remote: String,
    pub project: Project,
    url: String,
}

impl Located {
    /// The URL of the project at `path` on the same host, written the way this
    /// remote's is, so that the same keys or credentials work for it.
    pub fn url_of(&self, path: &str) -> Result<String> {
        let url = self.url.trim_end_matches('/');
        let (url, end) = match url.strip_suffix(".git") {
            Some(url) => (url, ".git"),
            None => (url, ""),
        };
        match url.strip_suffix(&*self.project.path) {
            Some(start) => Ok(format!("{start}{path}{end}")),
            None => bail!("{} can't be told apart in its URL", self.project),
        }
    }
}

/// The remotes of the repository at `dir` that are on GitHub or GitLab, the
/// likeliest to run its CI first. `hosts` are the ones some account is signed
/// in to, which is how a self-hosted one is recognised.
pub fn located(dir: &Path, hosts: &[Host]) -> Result<Vec<Located>> {
    // Unlike the config, this applies `url.<base>.insteadOf`.
    let out = cli::read(dir, &["remote", "-v"])?;
    let remotes = parse_remotes(&String::from_utf8_lossy(&out));
    Ok(detect(remotes, hosts, ssh_host_name))
}

/// The project that pushing to `remote` goes to, which may be another than
/// the one it fetches from. None when it's on neither forge.
pub fn pushed_to(dir: &Path, remote: &str, hosts: &[Host]) -> Result<Option<Project>> {
    let out = cli::read(dir, &["remote", "get-url", "--push", "--", remote])?;
    let text = String::from_utf8_lossy(&out);
    let url = text.lines().next().unwrap_or_default().to_owned();
    let found = detect(vec![(remote.to_owned(), url)], hosts, ssh_host_name);
    Ok(found.into_iter().next().map(|l| l.project))
}

/// The projects to ask about a repository's commits, from its remotes.
pub fn projects(located: &[Located]) -> Vec<Project> {
    let mut found: Vec<Project> = Vec::new();
    for Located { project, .. } in located {
        if found.len() < MAX_PROJECTS && !found.iter().any(|p| p.is(project)) {
            found.push(project.clone());
        }
    }
    found
}

/// Reads `git remote -v`: `name<TAB>url (fetch)`, with a partial clone's
/// filter after that.
fn parse_remotes(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let (name, rest) = line.split_once('\t')?;
            let end = rest.rfind(" (fetch)")?;
            Some((name.to_owned(), rest[..end].to_owned()))
        })
        .collect()
}

/// `alias` gives the real host behind a name from the user's SSH config.
fn detect(
    mut remotes: Vec<(String, String)>,
    hosts: &[Host],
    alias: impl Fn(&str) -> Option<String>,
) -> Vec<Located> {
    remotes.sort_by_key(|(name, _)| match name.as_str() {
        "origin" => 0,
        "upstream" => 1,
        _ => 2,
    });
    let mut found = Vec::new();
    // Someone with many remotes likely has them all on one host.
    let mut aliases: HashMap<String, Option<String>> = HashMap::new();
    for (remote, url) in remotes {
        let Some(address) = parse_url(&url) else {
            continue;
        };
        let known = find_host(&address.host, &address, hosts).or_else(|| {
            // `git@github-work:…`, as people with two accounts have it.
            if !address.ssh {
                return None;
            }
            let real = aliases
                .entry(address.host.clone())
                .or_insert_with(|| alias(&address.host))
                .as_ref()?;
            find_host(&real.to_ascii_lowercase(), &address, hosts)
        });
        let Some((kind, host, path)) = known else {
            continue;
        };
        let parts = path.split('/').count();
        if parts < 2 || (kind == Kind::GitHub && parts != 2) {
            continue;
        }
        let project = Project { kind, host, path };
        found.push(Located {
            remote,
            project,
            url,
        });
    }
    found
}

/// What runs on `name`, if it's a host we know, the name its API goes by, and
/// the path there of the project at `address`.
fn find_host(name: &str, address: &Address, hosts: &[Host]) -> Option<(Kind, String, String)> {
    let path = || address.path.clone();
    match name {
        // The second of each is for SSH over port 443.
        "github.com" | "ssh.github.com" | "www.github.com" => {
            return Some((Kind::GitHub, "github.com".to_owned(), path()));
        }
        "gitlab.com" | "altssh.gitlab.com" => {
            return Some((Kind::GitLab, "gitlab.com".to_owned(), path()));
        }
        _ => {}
    }
    hosts
        .iter()
        .filter_map(|h| {
            let (at, root) = h.name.split_once('/').unwrap_or((&h.name, ""));
            // Over SSH, the path that a GitLab is under isn't part of the URL.
            if root.is_empty() || address.ssh {
                let domain = at.split(':').next();
                let same = match &h.ssh_name {
                    Some(ssh) if ssh == name => true,
                    None if !root.is_empty() => domain == Some(name),
                    _ => root.is_empty() && at == name,
                };
                return same.then(|| (h, path()));
            }
            let path = address.path.strip_prefix(root)?.strip_prefix('/')?;
            (at == name).then(|| (h, path.to_owned()))
        })
        // One under a path is likelier than one beside it that has the rest.
        .max_by_key(|(h, _)| h.name.len())
        .map(|(h, path)| (h.kind, h.name.clone(), path))
}

#[derive(Debug, PartialEq, Eq)]
struct Address {
    /// In lower case, with the port if the URL is a web one that has one.
    host: String,
    /// `owner/repo`, or `group/subgroup/repo`.
    path: String,
    ssh: bool,
}

fn parse_url(url: &str) -> Option<Address> {
    let (ssh, authority, path) = if let Some((scheme, rest)) = url.split_once("://") {
        let ssh = match scheme.to_ascii_lowercase().as_str() {
            "https" | "http" | "git" => false,
            "ssh" | "git+ssh" | "ssh+git" => true,
            _ => return None,
        };
        let (authority, path) = rest.split_once('/')?;
        (ssh, authority, path)
    } else {
        // `git@host:owner/repo`. A slash before the colon makes it a path.
        let (authority, path) = url.split_once(':')?;
        // `C:\code` or `C:/code`.
        if authority.contains(['/', '\\']) || authority.len() == 1 {
            return None;
        }
        (true, authority, path)
    };
    // A user name, and maybe a password, can come before the host.
    let host = authority.rsplit('@').next()?;
    // SSH's port says nothing about the web server.
    let host = if ssh { host.split(':').next()? } else { host };
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':');
    if host.is_empty() || host.starts_with('-') || !host.chars().all(plain) {
        return None;
    }
    if path.split('/').any(str::is_empty) {
        return None;
    }
    Some(Address {
        host: host.to_ascii_lowercase(),
        path: path.to_owned(),
        ssh,
    })
}

/// The host in a remote's URL.
pub fn host_name(url: &str) -> Option<String> {
    parse_url(url).map(|address| address.host)
}

/// The host that `name` stands for in the user's SSH config. This reads the
/// config without connecting to anything.
fn ssh_host_name(name: &str) -> Option<String> {
    let mut cmd = Command::new("ssh");
    cmd.args(["-G", name])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    super::accounts::no_window(&mut cmd);
    let out = cmd.output().ok().filter(|out| out.status.success())?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|line| line.strip_prefix("hostname "))
        .map(|host| host.trim().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(kind: Kind, name: &str, ssh_name: Option<&str>) -> Host {
        Host {
            kind,
            name: name.to_owned(),
            ssh_name: ssh_name.map(str::to_owned),
        }
    }

    fn found(urls: &[(&str, &str)], hosts: &[Host]) -> Vec<String> {
        let remotes = urls
            .iter()
            .map(|(name, url)| ((*name).to_owned(), (*url).to_owned()))
            .collect();
        let alias = |name: &str| (name == "github-work").then(|| "GitHub.com".to_owned());
        projects(&detect(remotes, hosts, alias))
            .iter()
            .map(|p| format!("{:?} {} {}", p.kind, p.host, p.path))
            .collect()
    }

    fn one(url: &str) -> String {
        found(&[("origin", url)], &[]).join(", ")
    }

    #[test]
    fn reads_every_way_to_write_a_url() {
        let expected = "GitHub github.com owner/repo";
        for url in [
            "https://github.com/owner/repo.git",
            "https://github.com/owner/repo",
            "https://github.com/owner/repo/",
            "https://me:secret@GitHub.com/owner/repo.git",
            "git@github.com:owner/repo.git",
            "github.com:owner/repo",
            "ssh://git@github.com/owner/repo.git",
            "ssh://git@ssh.github.com:443/owner/repo.git",
            "git://github.com/owner/repo.git",
            "git@github-work:owner/repo.git",
        ] {
            assert_eq!(one(url), expected, "{url}");
        }
        assert_eq!(
            one("git@gitlab.com:group/sub/repo.git"),
            "GitLab gitlab.com group/sub/repo"
        );
    }

    #[test]
    fn leaves_other_remotes_alone() {
        for url in [
            "https://bitbucket.org/owner/repo.git",
            "https://github.com.evil.example/owner/repo.git",
            "https://evil.example/github.com/repo.git",
            "git@example.com:owner/repo.git",
            "https://github.com/owner",
            "https://github.com/owner/repo/more",
            "https://github.com//repo",
            "/srv/git/repo.git",
            "../repo",
            "C:\\code\\repo",
            "C:/code/repo",
            "file:///srv/git/repo.git",
            "ssh://-oProxyCommand=x/owner/repo",
        ] {
            assert_eq!(one(url), "", "{url}");
        }
    }

    #[test]
    fn knows_the_hosts_an_account_is_signed_in_to() {
        let hosts = [
            host(Kind::GitHub, "github.corp.example", None),
            host(
                Kind::GitLab,
                "gitlab.corp.example",
                Some("ssh.corp.example"),
            ),
            host(Kind::GitLab, "code.example:8443", None),
        ];
        let urls = [
            ("a", "https://github.corp.example/owner/repo"),
            ("b", "git@ssh.corp.example:group/repo.git"),
            ("c", "https://code.example:8443/group/repo.git"),
        ];
        assert_eq!(
            found(&urls, &hosts),
            [
                "GitHub github.corp.example owner/repo",
                "GitLab gitlab.corp.example group/repo",
                "GitLab code.example:8443 group/repo",
            ]
        );
    }

    #[test]
    fn knows_a_gitlab_under_a_path() {
        let name = "example.com/gitlab";
        let project = "GitLab example.com/gitlab group/repo";
        for ssh in [None, Some("example.com")] {
            let hosts = [host(Kind::GitLab, name, ssh)];
            let one = |url: &str| found(&[("origin", url)], &hosts).join(", ");
            assert_eq!(one("https://example.com/gitlab/group/repo.git"), project);
            assert_eq!(one("git@example.com:group/repo.git"), project);
            assert_eq!(one("ssh://git@example.com:2222/group/repo.git"), project);
            // Something else on the same server.
            for url in ["group/repo", "gitlab2/group/repo", "gitlab/group"] {
                assert_eq!(one(&format!("https://example.com/{url}")), "", "{url}");
            }
        }
        let elsewhere = [host(Kind::GitLab, name, Some("ssh.example.com"))];
        let url = [("origin", "git@ssh.example.com:group/repo.git")];
        assert_eq!(found(&url, &elsewhere), [project]);
        let url = [("origin", "git@example.com:group/repo.git")];
        assert!(found(&url, &elsewhere).is_empty());

        // With another at the root.
        let both = [
            host(Kind::GitLab, "example.com", None),
            host(Kind::GitLab, name, Some("ssh.example.com")),
        ];
        let urls = [
            ("a", "https://example.com/gitlab/group/repo"),
            ("b", "https://example.com/group/repo"),
        ];
        let root = "GitLab example.com group/repo";
        assert_eq!(found(&urls, &both), [project, root]);
    }

    #[test]
    fn asks_origin_and_upstream_first_and_not_too_many() {
        let urls = [
            ("ana", "https://github.com/ana/repo"),
            ("ben", "https://github.com/ben/repo"),
            ("upstream", "https://github.com/main/repo"),
            ("origin", "https://github.com/me/repo"),
            ("also-me", "git@github.com:Me/Repo.git"),
        ];
        assert_eq!(
            found(&urls, &[]),
            [
                "GitHub github.com me/repo",
                "GitHub github.com main/repo",
                "GitHub github.com ana/repo",
            ]
        );
    }

    #[test]
    fn writes_a_forks_url_like_the_remotes() {
        let of = |url: &str, path: &str| {
            let remotes = vec![("origin".to_owned(), url.to_owned())];
            let alias = |name: &str| (name == "work").then(|| "github.com".to_owned());
            detect(remotes, &[], alias)[0].url_of(path).unwrap()
        };
        for (url, fork) in [
            ("git@github.com:a/b.git", "git@github.com:me/c.git"),
            ("work:a/b", "work:me/c"),
            ("https://github.com/a/b/", "https://github.com/me/c"),
            (
                "ssh://git@ssh.github.com:443/a/b.git",
                "ssh://git@ssh.github.com:443/me/c.git",
            ),
        ] {
            assert_eq!(of(url, "me/c"), fork);
        }
        let under = [host(Kind::GitLab, "example.com/gitlab", None)];
        let url = "https://example.com/gitlab/team/b.git".to_owned();
        let found = detect(vec![("origin".to_owned(), url)], &under, |_| None);
        assert_eq!(
            found[0].url_of("me/b").unwrap(),
            "https://example.com/gitlab/me/b.git"
        );
        assert_eq!(
            of("git@gitlab.com:team/sub/b.git", "me/b"),
            "git@gitlab.com:me/b.git"
        );
    }

    #[test]
    fn reads_git_remote_output() {
        let text = "origin\tgit@github.com:a/b.git (fetch) [blob:none]\n\
                    origin\tgit@github.com:a/b.git (push)\n\
                    disk\t/srv/my repo (fetch)\n";
        assert_eq!(
            parse_remotes(text),
            [
                ("origin".to_owned(), "git@github.com:a/b.git".to_owned()),
                ("disk".to_owned(), "/srv/my repo".to_owned()),
            ]
        );
    }
}
