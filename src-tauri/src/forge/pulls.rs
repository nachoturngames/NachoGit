//! Pull requests, which GitLab calls merge requests: listing the open ones,
//! checking one out, and making one.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::http::Trouble;
use super::remotes::{self, Located};
use super::{Forge, Kind, Offer, Project, github, gitlab, sooner};
use crate::git::cli;
use crate::git::pull_request::{self, CheckedOut, Place};
use crate::git::{remote, update};

/// The largest description template to fill in, in bytes.
const MAX_TEMPLATE: usize = 64 * 1024;

/// An open pull request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub kind: Kind,
    /// Where it would be merged: the host and the project's path there.
    pub project: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub draft: bool,
    pub author: Option<String>,
    /// The branch it would merge, and the one it would go into.
    pub branch: String,
    pub base: String,
    /// The newest commit on `branch`, once the forge knows.
    pub head: Option<String>,
    /// The path of the project `branch` is in; None when that's gone, or this
    /// account can't see it.
    pub source: Option<String>,
    /// Whether that's another project than the one it would be merged in.
    pub fork: bool,
    /// The remote that has `branch`, if one of the repository's does.
    pub remote: Option<String>,
    /// In ISO 8601.
    pub updated: String,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequests {
    /// What the repository is on; None if there's no one to ask.
    pub kind: Option<Kind>,
    pub sign_in: Option<Offer>,
    /// The most recently updated first.
    pub list: Vec<PullRequest>,
    /// Whether there are more than are listed.
    pub more: bool,
    /// In how many seconds to ask again, when some couldn't be read.
    pub retry_in: Option<u64>,
}

/// One project's open pull requests, as a forge gives them, with `project`
/// and `remote` still to be filled in.
pub struct PullPage {
    /// What the project is called now, which may not be what it was asked for as.
    pub path: String,
    /// The project it was forked from.
    pub parent: Option<String>,
    pub list: Vec<PullRequest>,
    pub more: bool,
}

/// What making a pull request takes to know about a project.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct About {
    pub id: String,
    pub path: String,
    /// The branch pull requests usually go into; None when it's empty.
    pub default_branch: Option<String>,
    pub parent: Option<Box<About>>,
}

/// What to start a pull request with.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullDraft {
    kind: Kind,
    /// The local branch it's from.
    branch: String,
    /// Where it can go, the usual first.
    targets: Vec<Target>,
    title: String,
    body: String,
    push: Option<Push>,
}

/// A project a pull request can go to.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    /// The host and the project's path there.
    project: String,
    /// Some of the branches it could go into, and the usual one.
    bases: Vec<String>,
    base: String,
    /// The branch it can't go into: the one it's from, in its own project.
    from: Option<String>,
    /// Whether it can only be made in the browser.
    browser_only: bool,
}

/// The push a branch needs before there can be a pull request from it.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Push {
    remote: String,
    /// How many commits the remote doesn't have.
    commits: u32,
    /// Whether the remote doesn't have the branch at all.
    is_new: bool,
}

/// A pull request to make.
#[derive(Debug, Deserialize)]
pub struct NewPull {
    /// The project of a [`Target`].
    pub target: String,
    pub title: String,
    pub body: String,
    pub base: String,
    pub draft: bool,
}

#[cfg(test)]
impl NewPull {
    pub fn for_test(title: &str, base: &str) -> Self {
        Self {
            target: "github.com/me/repo".to_owned(),
            title: title.to_owned(),
            body: "Why".to_owned(),
            base: base.to_owned(),
            draft: false,
        }
    }
}

/// A branch and where it's pushed to.
struct Source {
    project: Project,
    remote: String,
    /// Its name there.
    branch: String,
}

impl Forge {
    /// The open pull requests of the projects the repository at `dir` is on,
    /// and of those they were forked from.
    pub fn pull_requests(&self, dir: &Path) -> Result<PullRequests> {
        let (located, sign_in) = self.located(dir)?;
        let main = |l: &&Located| matches!(l.remote.as_str(), "origin" | "upstream");
        let mut asked: Vec<Project> = Vec::new();
        for Located { project, .. } in located.iter().filter(main) {
            if !asked.iter().any(|p| p.is(project)) {
                asked.push(project.clone());
            }
        }
        if asked.is_empty() {
            asked.extend(located.first().map(|l| l.project.clone()));
        }
        let mut answer = PullRequests::default();
        let own = asked.len();
        let mut at = 0;
        while let Some(project) = asked.get(at).cloned() {
            at += 1;
            let page = match project.kind {
                Kind::GitHub => self.ask(&project, github::PULLS, github::read_pulls),
                Kind::GitLab => self.ask(&project, gitlab::PULLS, gitlab::read_pulls),
            };
            let page = match page {
                Ok(page) => page,
                Err(Trouble::Wait(wait)) => {
                    answer.kind.get_or_insert(project.kind);
                    answer.retry_in = sooner(answer.retry_in, wait);
                    continue;
                }
                Err(_) => continue,
            };
            answer.kind.get_or_insert(project.kind);
            if let Some(path) = page.parent
                && at <= own
            {
                let parent = project.at(path);
                if !asked.iter().any(|p| p.is(&parent)) {
                    asked.push(parent);
                }
            }
            answer.more |= page.more;
            for mut pull in page.list {
                pull.project = project.to_string();
                pull.remote = pull.source.as_ref().and_then(|source| {
                    let same = source.eq_ignore_ascii_case(&page.path);
                    let source = if same {
                        project.clone()
                    } else {
                        project.at(source.clone())
                    };
                    remote_of(&located, &source)
                });
                answer.list.push(pull);
            }
        }
        answer.sign_in = sign_in.filter(|_| answer.kind.is_none());
        answer.list.sort_by(|a, b| b.updated.cmp(&a.updated));
        Ok(answer)
    }

    /// Checks out the branch of `pull`, fetched first.
    pub fn checkout_pull(&self, dir: &Path, pull: &PullRequest) -> Result<CheckedOut> {
        let (located, _) = self.located(dir)?;
        let place = if let Some(remote) = &pull.remote {
            Place::Remote(remote.clone())
        } else {
            let near = located
                .iter()
                .find(|l| l.project.to_string() == pull.project)
                .or_else(|| {
                    let host = pull.project.split('/').next();
                    located.iter().find(|l| Some(&*l.project.host) == host)
                })
                .with_context(|| format!("No remote is on {} any more", pull.project))?;
            match &pull.source {
                Some(path) => {
                    let (owner, name) = path.rsplit_once('/').unwrap_or((path, path));
                    Place::Fork {
                        owner: owner.replace('/', "-"),
                        name: name.to_owned(),
                        url: near.url_of(path)?,
                    }
                }
                None => {
                    let path = pull.project.split_once('/').map_or("", |(_, path)| path);
                    let kept = match pull.kind {
                        Kind::GitHub => "pull",
                        Kind::GitLab => "merge-requests",
                    };
                    Place::Ref {
                        from: near.url_of(path)?,
                        name: format!("refs/{kept}/{}/head", pull.number),
                    }
                }
            }
        };
        pull_request::checkout(dir, &place, &pull.branch, pull.number, pull.head.as_deref())
    }

    /// What to start a pull request from the local branch `branch` with.
    pub fn pull_draft(&self, dir: &Path, branch: &str) -> Result<PullDraft> {
        let (located, _) = self.located(dir)?;
        let source = self.source(dir, &located, branch)?;
        let kind = source.project.kind;
        let about = self.about(&source.project)?;
        let mut targets = Vec::new();
        let fork = about.parent.is_some();
        for (about, own) in about
            .parent
            .as_deref()
            .map(|parent| (parent, false))
            .into_iter()
            .chain([(&about, true)])
        {
            let Some(base) = about.default_branch.clone() else {
                continue;
            };
            let project = if own {
                source.project.clone()
            } else {
                source.project.at(about.path.clone())
            };
            let mut bases = match remote_of(&located, &project) {
                Some(remote) => fetched_branches(dir, &remote)?,
                None => Vec::new(),
            };
            let from = own.then(|| source.branch.clone());
            bases.retain(|name| *name != base && Some(name) != from.as_ref());
            bases.insert(0, base.clone());
            targets.push(Target {
                project: project.to_string(),
                bases,
                base,
                from,
                // GitLab's GraphQL only makes them within a project.
                browser_only: kind == Kind::GitLab && fork && !own,
            });
        }
        let Some(target) = targets.first() else {
            bail!("{} has no branches yet, so push one first", source.project);
        };
        let base = target.project.split_once('/').and_then(|(_, path)| {
            let remote = remote_of(&located, &source.project.at(path.to_owned()))?;
            remote::tracking_ref(dir, &remote, &target.base).ok()?
        });
        let commits = new_commits(dir, branch, base.as_deref(), &source)?;
        let (title, message) = match commits.as_slice() {
            [(subject, body)] => (subject.clone(), body.clone()),
            _ => (title_from(branch), String::new()),
        };
        Ok(PullDraft {
            kind,
            branch: branch.to_owned(),
            title,
            body: template(dir, kind)?.unwrap_or(message),
            push: needs_push(dir, branch, &source)?,
            targets,
        })
    }

    /// Pushes `branch` if it has to be, then makes a pull request from it.
    pub fn create_pull(&self, dir: &Path, branch: &str, new: &NewPull) -> Result<PullRequest> {
        let (located, _) = self.located(dir)?;
        let source = self.source(dir, &located, branch)?;
        let target = target(&source, &new.target)?;
        let pushed = needs_push(dir, branch, &source)?.is_some();
        if pushed {
            remote::push(dir, false, Some(branch))?;
        }
        let made = match source.project.kind {
            Kind::GitHub => self.create_on_github(&source, &target, new),
            Kind::GitLab => self.create_on_gitlab(&source, &target, new),
        };
        let mut made = made.map_err(|why| {
            let before = if pushed {
                "The branch was pushed. "
            } else {
                ""
            };
            anyhow::anyhow!("{before}{why:#}")
        })?;
        made.project = target.to_string();
        made.remote = Some(source.remote);
        log::info!("made a pull request in {target}");
        Ok(made)
    }

    /// The page to make a pull request from `branch` on, once it's pushed.
    pub fn pull_page(&self, dir: &Path, branch: &str, to: &str, base: &str) -> Result<String> {
        let (located, _) = self.located(dir)?;
        let source = self.source(dir, &located, branch)?;
        let target = target(&source, to)?;
        let id = match source.project.kind {
            Kind::GitLab => Some(self.about(&target)?.id),
            Kind::GitHub => None,
        };
        if needs_push(dir, branch, &source)?.is_some() {
            remote::push(dir, false, Some(branch))?;
        }
        Ok(match id {
            Some(id) => gitlab::new_pull_page(&source.project, &source.branch, &id, base),
            None => github::new_pull_page(&target, base, &source.project, &source.branch),
        })
    }

    fn create_on_github(
        &self,
        source: &Source,
        target: &Project,
        new: &NewPull,
    ) -> Result<PullRequest> {
        let base = self.about(target)?;
        let head = if source.project.is(target) {
            None
        } else {
            Some(self.about(&source.project)?)
        };
        let input = github::new_pull(&base, head.as_ref(), &source.branch, new);
        let made = self.change(target, github::CREATE_PULL, input, github::read_new_pull);
        made.map_err(|no| no.explain(target))
    }

    fn create_on_gitlab(
        &self,
        source: &Source,
        target: &Project,
        new: &NewPull,
    ) -> Result<PullRequest> {
        if !source.project.is(target) {
            bail!("GitLab only lets merge requests from a fork be made in the browser");
        }
        let input = gitlab::new_pull(&target.path, &source.branch, new);
        let made = self.change(target, gitlab::CREATE_PULL, input, gitlab::read_new_pull);
        made.map_err(|no| {
            let refused = match &no {
                No::Said(why) => gitlab::is_refusal(why),
                No::Trouble(trouble) => *trouble == Trouble::NoAccess,
                No::Unsure => false,
            };
            let given = self.tokens.list().iter().any(|h| h.is(&target.host));
            if !(refused && given) {
                return no.explain(target);
            }
            anyhow::anyhow!(
                "{} won't create a merge request with the token it's asked with. If that has the \
                 read_api scope, add one with the api scope in the settings, under Self-hosted \
                 GitLab.",
                target.host
            )
        })
    }

    /// Asks for a change, with `read` telling what was made or why not.
    fn change<T>(
        &self,
        project: &Project,
        query: &str,
        variables: Value,
        read: impl Fn(&Value) -> Result<Result<T, String>, Trouble>,
    ) -> Result<T, No> {
        if let Some(wait) = self.closed_for(project) {
            return Err(No::Trouble(Trouble::Wait(wait)));
        }
        match self.ask_with(project, query, variables, read) {
            Ok(Ok(made)) => Ok(made),
            Ok(Err(why)) => Err(No::Said(why)),
            // It may have arrived, with the answer lost on the way back.
            Err(Trouble::Wait(_)) => Err(No::Unsure),
            Err(trouble) => Err(No::Trouble(trouble)),
        }
    }

    /// Where the local branch `branch` is pushed to, if that's on a forge.
    fn source(&self, dir: &Path, located: &[Located], branch: &str) -> Result<Source> {
        let (remote, name) = remote::destination(dir, branch)?;
        // A URL that's neither's, as for a proxy, is taken to lead to the
        // project it fetches from.
        let project = remotes::pushed_to(dir, &remote, &self.accounts.hosts())?
            .filter(|project| self.usable(project))
            .or_else(|| {
                let found = located.iter().find(|l| l.remote == remote)?;
                Some(found.project.clone())
            });
        let Some(project) = project else {
            bail!(
                "'{branch}' is pushed to {remote}, which isn't on GitHub or GitLab, or has no \
                 account to use there"
            );
        };
        Ok(Source {
            project,
            remote,
            branch: name,
        })
    }

    fn about(&self, project: &Project) -> Result<About> {
        let about = match project.kind {
            Kind::GitHub => self.ask(project, github::ABOUT, github::read_about),
            Kind::GitLab => self.ask(project, gitlab::ABOUT, gitlab::read_about),
        };
        about.map_err(|trouble| explain(project, trouble))
    }

    /// The remotes on a forge some account can be used for, the likeliest
    /// first, and what it would take to use the others.
    fn located(&self, dir: &Path) -> Result<(Vec<Located>, Option<Offer>)> {
        let mut located = remotes::located(dir, &self.accounts.hosts())?;
        let offer = self.offer(&remotes::projects(&located));
        located.retain(|l| self.usable(&l.project));
        Ok((located, offer))
    }
}

/// Why something wasn't made.
enum No {
    /// What the forge says about it.
    Said(String),
    Trouble(Trouble),
    /// There was no answer, so it may have been.
    Unsure,
}

impl No {
    fn explain(self, project: &Project) -> anyhow::Error {
        let host = &project.host;
        match self {
            Self::Said(why) => anyhow::anyhow!("{host} says: {why}"),
            Self::Trouble(trouble) => explain(project, trouble),
            Self::Unsure => anyhow::anyhow!(
                "{host} didn't say how it went. Look there before trying again, as it may have gone \
                 through."
            ),
        }
    }
}

fn explain(project: &Project, trouble: Trouble) -> anyhow::Error {
    let host = &project.host;
    match trouble {
        Trouble::Refused => anyhow::anyhow!(
            "{host} no longer accepts the account it's asked with. Sign in again in the settings."
        ),
        Trouble::NoAccess => anyhow::anyhow!(
            "{project} isn't there, or the account {host} is asked with can't see it."
        ),
        Trouble::Wait(wait) => {
            let seconds = wait.as_secs().max(1);
            anyhow::anyhow!("{host} can't be asked right now. Try again in {seconds} s.")
        }
        Trouble::Unreachable(why) => anyhow::anyhow!("Couldn't ask {host}: {why}"),
    }
}

/// The remote that is `project`.
fn remote_of(located: &[Located], project: &Project) -> Option<String> {
    let found = located.iter().find(|l| l.project.is(project))?;
    Some(found.remote.clone())
}

/// The project called `name`, as a [`Target`] has it. It's always on the host
/// the branch is on, so no other is sent a token.
fn target(source: &Source, name: &str) -> Result<Project> {
    let host = &source.project.host;
    match name.strip_prefix(&**host).and_then(|n| n.strip_prefix('/')) {
        Some(path) => Ok(source.project.at(path.to_owned())),
        None => bail!("{name} isn't on {host}"),
    }
}

/// What has to be pushed before `branch` is on its remote as it is here.
/// Fails if it has commits there that it doesn't have here: they'd be in the
/// pull request, or stop the push.
fn needs_push(dir: &Path, branch: &str, source: &Source) -> Result<Option<Push>> {
    let Source {
        remote,
        branch: there,
        ..
    } = source;
    let full = format!("refs/heads/{branch}");
    let push = |commits, is_new| Push {
        remote: remote.clone(),
        commits,
        is_new,
    };
    if let Some(tracking) = remote::tracking_ref(dir, remote, there)?
        && !cli::read(dir, &["for-each-ref", "--count=1", &tracking])?.is_empty()
    {
        let (ahead, behind) = update::compare(dir, &full, &tracking)?;
        if behind > 0 {
            let (commits, them) = if behind == 1 {
                ("a commit", "it")
            } else {
                ("commits", "them")
            };
            bail!(
                "'{branch}' has {commits} on {remote} that it doesn't have here. Pull {them}, or \
                 force push to leave {them} out, then try again."
            );
        }
        return Ok((ahead > 0).then(|| push(ahead, false)));
    }
    let remotes = format!("--remotes={remote}");
    let out = cli::read(
        dir,
        &["rev-list", "--count", &full, "--not", &remotes, "--"],
    )?;
    let commits = String::from_utf8_lossy(&out).trim().parse().unwrap_or(0);
    Ok(Some(push(commits, true)))
}

/// The branches of `remote` there's a copy of here.
fn fetched_branches(dir: &Path, remote: &str) -> Result<Vec<String>> {
    let under = format!("refs/remotes/{remote}/");
    let out = cli::read(dir, &["for-each-ref", "--format=%(refname)", &under])?;
    Ok(String::from_utf8_lossy(&out)
        .lines()
        .filter_map(|name| name.strip_prefix(&under))
        .filter(|name| *name != "HEAD")
        .map(str::to_owned)
        .collect())
}

/// The subject and the rest of the message of the commits on `branch` that
/// `base` doesn't have, or else that no other branch of its remote does: two
/// at most, as more are all the same.
fn new_commits(
    dir: &Path,
    branch: &str,
    base: Option<&str>,
    source: &Source,
) -> Result<Vec<(String, String)>> {
    let full = format!("refs/heads/{branch}");
    let log = |not: &[&str]| {
        let args = ["log", "-z", "-2", "--no-merges", "--format=%s%x01%b", &full];
        cli::read(dir, &[&args[..], &["--not"], not, &["--"]].concat())
    };
    // The base may not have been fetched yet.
    let out = match base.map(|base| log(&[base])) {
        Some(Ok(out)) => out,
        _ => {
            let own = remote::tracking_ref(dir, &source.remote, &source.branch)?;
            let own = own.as_deref().and_then(|r| r.strip_prefix("refs/remotes/"));
            let own = format!("--exclude={}", own.unwrap_or_default());
            log(&[&own, &format!("--remotes={}", source.remote)])?
        }
    };
    Ok(String::from_utf8_lossy(&out)
        .split('\0')
        .filter_map(|commit| commit.split_once('\u{1}'))
        .map(|(subject, body)| (subject.trim().to_owned(), body.trim().to_owned()))
        .collect())
}

/// "Fix crash on open" for `fix-crash-on-open`, without the folders before it.
fn title_from(branch: &str) -> String {
    let name = branch.rsplit('/').next().unwrap_or(branch);
    let words = name.replace(['-', '_'], " ");
    let words = words.trim();
    let mut chars = words.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => branch.to_owned(),
    }
}

/// The description the repository wants pull requests to start from. It's
/// read from the commit checked out, not from the folder, where a link could
/// stand in for any file.
fn template(dir: &Path, kind: Kind) -> Result<Option<String>> {
    let wanted: &[&str] = match kind {
        Kind::GitHub => &[
            ".github/pull_request_template.md",
            "pull_request_template.md",
            "docs/pull_request_template.md",
            ".github/pull_request_template.txt",
            "pull_request_template.txt",
            "docs/pull_request_template.txt",
        ],
        Kind::GitLab => &[".gitlab/merge_request_templates/default.md"],
    };
    // A branch without a commit has none.
    let args = ["ls-tree", "-z", "-l", "--full-tree", "HEAD", "--"];
    let folders = [
        "./",
        ".github/",
        "docs/",
        ".gitlab/merge_request_templates/",
    ];
    let Ok(out) = cli::read(dir, &[&args[..], &folders[..]].concat()) else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&out);
    let files: Vec<(&str, &str)> = text
        .split('\0')
        .filter_map(|entry| {
            let (about, path) = entry.split_once('\t')?;
            let about: Vec<&str> = about.split_whitespace().collect();
            let [mode, "blob", id, size] = about[..] else {
                return None;
            };
            let fits = size.parse::<usize>().is_ok_and(|size| size <= MAX_TEMPLATE);
            (mode.starts_with("100") && fits).then_some((path, id))
        })
        .collect();
    let found = wanted.iter().find_map(|name| {
        let mut files = files.iter();
        files.find(|(path, _)| path.eq_ignore_ascii_case(name))
    });
    let Some((_, id)) = found else {
        return Ok(None);
    };
    let out = cli::read(dir, &["cat-file", "blob", id])?;
    let text = String::from_utf8_lossy(&out).replace("\r\n", "\n");
    Ok((!text.trim().is_empty()).then(|| text.trim_end().to_owned()))
}
