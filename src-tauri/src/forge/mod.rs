//! GitHub and GitLab: which of their projects a repository belongs to, an
//! account to ask with, and what they say about its commits.
//!
//! Nothing here is an error to the user. Without a remote on either, or an
//! account there, there's simply nothing to show.

mod accounts;
mod github;
mod gitlab;
mod http;
mod remotes;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde::Serialize;
use serde_json::Value;

use crate::git::cli;
use accounts::{Accounts, Gh, Glab};
use http::{Gates, Transport, Trouble, Web};

/// How many pages of a commit's jobs to read, at 100 to a page.
const MAX_JOB_PAGES: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    GitHub,
    GitLab,
}

/// A repository on a forge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Project {
    kind: Kind,
    /// The host's name, as accounts know it.
    host: String,
    /// `owner/repo`, or `group/subgroup/repo` on GitLab.
    path: String,
}

/// How a commit's CI went, taken together. In order of what matters most
/// when a commit has results in several places.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CiState {
    /// Nothing ran on it.
    None,
    Passed,
    Pending,
    Failed,
    /// No remote has the commit, so no one was asked.
    Local,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiStates {
    /// Whether the repository is on a forge some account can ask.
    available: bool,
    /// By commit id. Commits that couldn't be asked about aren't in it.
    states: HashMap<String, CiState>,
    /// In how many seconds to ask again, when not everything was answered.
    retry_in: Option<u64>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiJobs {
    state: CiState,
    /// The ones that need a look first.
    jobs: Vec<CiJob>,
    /// Whether there are more than are listed.
    more: bool,
    /// As in [`CiStates`].
    retry_in: Option<u64>,
}

/// One thing that ran on a commit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiJob {
    name: String,
    /// The workflow, stage or app it's part of.
    group: Option<String>,
    state: JobState,
    /// What it says about itself.
    note: Option<String>,
    /// Its log, always a web address.
    url: Option<String>,
    /// When it started and finished, in ISO 8601.
    started: Option<String>,
    finished: Option<String>,
}

/// In the order to list them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Failed,
    /// Failed, but allowed to.
    Warned,
    Running,
    Waiting,
    Cancelled,
    Passed,
    Skipped,
}

/// Some of a commit's jobs, as a forge gives them.
struct JobPage {
    state: CiState,
    jobs: Vec<CiJob>,
    /// Where the next page starts, if there is one.
    next: Option<String>,
}

/// The way to GitHub and GitLab, shared by every tab.
pub struct Forge {
    accounts: Accounts,
    transport: Box<dyn Transport>,
    gates: Gates,
}

impl Default for Forge {
    fn default() -> Self {
        // An account signed in to from NachoGit itself will go first here.
        Self::new(vec![Box::new(Gh), Box::new(Glab)], Box::<Web>::default())
    }
}

impl Forge {
    fn new(sources: Vec<Box<dyn accounts::Source>>, transport: Box<dyn Transport>) -> Self {
        Self {
            accounts: Accounts::new(sources),
            transport,
            gates: Gates::default(),
        }
    }

    /// How CI went for the commits `ids` of the repository at `dir`.
    pub fn ci_states(&self, dir: &Path, ids: &[String]) -> Result<CiStates> {
        let projects = self.projects(dir)?;
        if projects.is_empty() {
            return Ok(CiStates::default());
        }
        let unpushed = Unpushed::read(dir)?;
        let (local, pushed): (Vec<&str>, Vec<&str>) = ids
            .iter()
            .map(String::as_str)
            .filter(|id| is_full_id(id))
            .partition(|id| unpushed.has(id));
        let mut answer = CiStates {
            available: pushed.is_empty(),
            ..CiStates::default()
        };
        for project in &projects {
            match self.project_states(project, &pushed) {
                Ok(states) => {
                    answer.available = true;
                    for (id, state) in states {
                        let known = answer.states.entry(id).or_insert(state);
                        *known = state.max(*known);
                    }
                }
                Err(Trouble::Wait(wait)) => {
                    answer.available = true;
                    answer.retry_in = sooner(answer.retry_in, wait);
                }
                Err(_) => {}
            }
        }
        if answer.retry_in.is_some() {
            // Whoever didn't answer may know more.
            answer.states.retain(|_, state| *state != CiState::None);
        }
        answer
            .states
            .extend(local.into_iter().map(|id| (id.to_owned(), CiState::Local)));
        Ok(answer)
    }

    /// What ran on the commit `id`; None if there's no one to ask.
    pub fn ci_jobs(&self, dir: &Path, id: &str) -> Result<Option<CiJobs>> {
        let mut answer = None;
        if !is_full_id(id) {
            return Ok(answer);
        }
        for project in self.projects(dir)? {
            let found = self.project_jobs(&project, id);
            if matches!(found, Err(Trouble::Refused | Trouble::NoAccess)) {
                continue;
            }
            let all = answer.get_or_insert(CiJobs {
                state: CiState::None,
                jobs: Vec::new(),
                more: false,
                retry_in: None,
            });
            match found {
                Ok(page) => {
                    all.state = all.state.max(page.state);
                    all.jobs.extend(page.jobs);
                    all.more |= page.next.is_some();
                }
                Err(Trouble::Wait(wait)) => all.retry_in = sooner(all.retry_in, wait),
                Err(_) => {}
            }
        }
        if let Some(all) = &mut answer {
            all.jobs = newest_runs(std::mem::take(&mut all.jobs));
            all.jobs.sort_by_key(|job| job.state);
        }
        Ok(answer)
    }

    /// The repository's projects that some account can be used for.
    fn projects(&self, dir: &Path) -> Result<Vec<Project>> {
        let mut projects = remotes::projects(dir, &self.accounts.hosts())?;
        projects.retain(|p| self.accounts.token(p.kind, &p.host).is_some());
        Ok(projects)
    }

    fn project_states(
        &self,
        project: &Project,
        ids: &[&str],
    ) -> Result<HashMap<String, CiState>, Trouble> {
        let mut states = HashMap::new();
        let batch = match project.kind {
            Kind::GitHub => github::BATCH,
            Kind::GitLab => gitlab::BATCH,
        };
        for ids in ids.chunks(batch) {
            states.extend(match project.kind {
                Kind::GitHub => self.ask(project, &github::states_query(ids), |answer| {
                    github::read_states(answer, ids)
                }),
                Kind::GitLab => self.ask(project, &gitlab::states_query(ids), |answer| {
                    gitlab::read_states(answer, ids)
                }),
            }?);
        }
        Ok(states)
    }

    fn project_jobs(&self, project: &Project, id: &str) -> Result<JobPage, Trouble> {
        let page = |after: Option<&str>| match project.kind {
            Kind::GitHub => self.ask(project, &github::jobs_query(id, after), github::read_jobs),
            Kind::GitLab => self.ask(project, &gitlab::jobs_query(id, after), |answer| {
                gitlab::read_jobs(answer, &project.host)
            }),
        };
        let mut all = page(None)?;
        for _ in 1..MAX_JOB_PAGES {
            let Some(after) = all.next.take() else {
                break;
            };
            let next = page(Some(&after))?;
            all.jobs.extend(next.jobs);
            all.next = next.next;
        }
        Ok(all)
    }

    /// Asks a project's host a question, unless it's to be left alone for
    /// now. The trouble is never [`Trouble::Unreachable`]: that's logged
    /// here, and comes back as a wait.
    fn ask<T>(
        &self,
        project: &Project,
        query: &str,
        read: impl Fn(&Value) -> Result<T, Trouble>,
    ) -> Result<T, Trouble> {
        let Project { kind, host, path } = project;
        if let Some(left) = self.gates.closed_for(host, Instant::now()) {
            return Err(Trouble::Wait(left));
        }
        let (url, variables) = match kind {
            Kind::GitHub => (github::api_url(host), github::variables(path)),
            Kind::GitLab => (gitlab::api_url(host), gitlab::variables(path)),
        };
        let ask = |token: &accounts::Token| {
            let transport = self.transport.as_ref();
            http::ask(transport, &url, token, query, variables.clone())
                .and_then(|answer| read(&answer))
        };
        let token = self.accounts.token(*kind, host).ok_or(Trouble::Refused)?;
        let mut result = ask(&token);
        if matches!(result, Err(Trouble::Refused)) {
            match self.accounts.replace(*kind, host, &token) {
                Some(token) => result = ask(&token),
                None => log::info!("{host} no longer accepts the account signed in to it"),
            }
        }
        let wait = self.gates.note(host, result.as_ref().err(), Instant::now());
        match (result, wait) {
            (Err(trouble), Some(wait)) => {
                let seconds = wait.as_secs();
                match trouble {
                    Trouble::Unreachable(why) => {
                        log::info!("couldn't ask {host}, trying again in {seconds} s: {why}");
                    }
                    _ => log::info!("{host} wants no more questions for {seconds} s"),
                }
                Err(Trouble::Wait(wait))
            }
            (result, _) => result,
        }
    }
}

/// Commits that only exist here.
enum Unpushed {
    /// Nothing is known to be on a remote.
    All,
    Some(HashSet<String>),
}

impl Unpushed {
    fn read(dir: &Path) -> Result<Self> {
        let any = ["for-each-ref", "--count=1", "refs/remotes"];
        if cli::read(dir, &any)?.is_empty() {
            return Ok(Self::All);
        }
        // Commits only on a tag aren't listed, as a release's branch may be
        // gone from the remote. The remote says if it doesn't have one.
        let list = |tips: &[&str]| {
            let args = [&["rev-list"], tips, &["--not", "--remotes"]].concat();
            cli::read(dir, &args)
        };
        // There's no HEAD to list before a new branch's first commit.
        let out = list(&["--branches", "HEAD"]).or_else(|_| list(&["--branches"]))?;
        let ids = String::from_utf8_lossy(&out)
            .lines()
            .map(str::to_owned)
            .collect();
        Ok(Self::Some(ids))
    }

    fn has(&self, id: &str) -> bool {
        match self {
            Self::All => true,
            Self::Some(ids) => ids.contains(id),
        }
    }
}

/// Whether `id` is a whole commit id, safe to put in a query.
fn is_full_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sooner(retry_in: Option<u64>, wait: Duration) -> Option<u64> {
    let seconds = wait.as_secs().max(1);
    Some(retry_in.map_or(seconds, |other| other.min(seconds)))
}

/// Leaves out jobs that have run again since. One that hasn't started yet is
/// the newest there is.
fn newest_runs(jobs: Vec<CiJob>) -> Vec<CiJob> {
    let mut kept: Vec<CiJob> = Vec::with_capacity(jobs.len());
    let mut places: HashMap<(String, Option<String>), usize> = HashMap::new();
    for job in jobs {
        let key = (job.name.clone(), job.group.clone());
        match places.get(&key) {
            Some(&i) => {
                let older = kept[i].started.is_some()
                    && (job.started.is_none() || job.started > kept[i].started);
                if older {
                    kept[i] = job;
                }
            }
            None => {
                places.insert(key, kept.len());
                kept.push(job);
            }
        }
    }
    kept
}

/// A string that isn't empty.
fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
}

/// A link, if it's to a web page. Whoever reports a status picks its link.
fn web_link(value: &Value) -> Option<String> {
    text(value).filter(|url| url.starts_with("https://") || url.starts_with("http://"))
}

/// Where the next page of a GraphQL list starts, if there is one.
fn next_page(info: &Value) -> Option<String> {
    (info["hasNextPage"] == true)
        .then(|| text(&info["endCursor"]))
        .flatten()
}

#[cfg(test)]
mod tests;
