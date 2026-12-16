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

impl std::fmt::Display for Project {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.host, self.path)
    }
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
    /// By commit id.
    states: HashMap<String, CiState>,
    /// The commits some project hasn't answered for yet. What `states` says
    /// about one, if anything, may be missing something.
    incomplete: HashSet<String>,
    /// In how many seconds to ask about those again.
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
    /// In how many seconds to ask again, when some couldn't be read.
    retry_in: Option<u64>,
}

/// One thing that ran on a commit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CiJob {
    name: String,
    /// Where it ran: the host and the project's path there.
    project: String,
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

/// Some of a commit's jobs, as a forge gives them, with `project` still to
/// be filled in.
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
            let Ok((states, wait)) = self.project_states(project, &pushed) else {
                continue;
            };
            answer.available = true;
            if let Some(wait) = wait {
                answer.retry_in = sooner(answer.retry_in, wait);
                let unanswered = pushed.iter().filter(|id| !states.contains_key(**id));
                answer
                    .incomplete
                    .extend(unanswered.map(|id| (*id).to_owned()));
            }
            for (id, state) in states {
                let known = answer.states.entry(id).or_insert(state);
                *known = state.max(*known);
            }
        }
        // "Nothing ran" is only true once everyone has said so.
        let incomplete = &answer.incomplete;
        answer
            .states
            .retain(|id, state| *state != CiState::None || !incomplete.contains(id));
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
            let Ok((page, wait)) = self.project_jobs(&project, id) else {
                continue;
            };
            let all = answer.get_or_insert(CiJobs {
                state: CiState::None,
                jobs: Vec::new(),
                more: false,
                retry_in: None,
            });
            all.state = all.state.max(page.state);
            // A fork and where it came from often have jobs of the same name.
            // Those aren't runs of one job.
            all.jobs.extend(newest_runs(page.jobs));
            all.more |= page.next.is_some();
            if let Some(wait) = wait {
                all.retry_in = sooner(all.retry_in, wait);
            }
        }
        if let Some(all) = &mut answer {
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

    /// What `project` says about the commits `ids`. If it stops answering
    /// along the way, that's what it said until then, and how long to wait
    /// before asking for the rest.
    fn project_states(
        &self,
        project: &Project,
        ids: &[&str],
    ) -> Result<(HashMap<String, CiState>, Option<Duration>), Trouble> {
        let mut states = HashMap::new();
        let batch = match project.kind {
            Kind::GitHub => github::BATCH,
            Kind::GitLab => gitlab::BATCH,
        };
        for ids in ids.chunks(batch) {
            let batch = match project.kind {
                Kind::GitHub => self.ask(project, &github::states_query(ids), |answer| {
                    github::read_states(answer, ids)
                }),
                Kind::GitLab => self.ask(project, &gitlab::states_query(ids), |answer| {
                    gitlab::read_states(answer, ids)
                }),
            };
            match batch {
                Ok(batch) => states.extend(batch),
                Err(Trouble::Wait(wait)) => return Ok((states, Some(wait))),
                Err(trouble) => return Err(trouble),
            }
        }
        Ok((states, None))
    }

    /// What ran on the commit `id` in `project`, with a wait as in
    /// [`Self::project_states`].
    fn project_jobs(
        &self,
        project: &Project,
        id: &str,
    ) -> Result<(JobPage, Option<Duration>), Trouble> {
        let page = |after: Option<&str>| match project.kind {
            Kind::GitHub => self.ask(project, &github::jobs_query(id, after), github::read_jobs),
            Kind::GitLab => self.ask(project, &gitlab::jobs_query(id, after), |answer| {
                gitlab::read_jobs(answer, &project.host)
            }),
        };
        let mut all = JobPage {
            state: CiState::None,
            jobs: Vec::new(),
            next: None,
        };
        let mut wait = None;
        for _ in 0..MAX_JOB_PAGES {
            match page(all.next.as_deref()) {
                Ok(next) => {
                    all.state = next.state;
                    all.jobs.extend(next.jobs);
                    all.next = next.next;
                }
                Err(Trouble::Wait(left)) => {
                    wait = Some(left);
                    break;
                }
                Err(trouble) => return Err(trouble),
            }
            if all.next.is_none() {
                break;
            }
        }
        for job in &mut all.jobs {
            job.project = project.to_string();
        }
        Ok((all, wait))
    }

    /// Asks a project's host a question, unless the host or the project is
    /// to be left alone for now. The trouble is never
    /// [`Trouble::Unreachable`]: that's logged here, and comes back as a wait.
    fn ask<T>(
        &self,
        project: &Project,
        query: &str,
        read: impl Fn(&Value) -> Result<T, Trouble>,
    ) -> Result<T, Trouble> {
        let Project { kind, host, path } = project;
        let name = project.to_string();
        let now = Instant::now();
        let left = [host, &name].map(|who| self.gates.closed_for(who, now));
        if let Some(left) = left.into_iter().flatten().max() {
            return Err(Trouble::Wait(left));
        }
        let (url, variables) = match kind {
            Kind::GitHub => (github::api_url(host), github::variables(path)),
            Kind::GitLab => (gitlab::api_url(host), gitlab::variables(path)),
        };
        let ask = |token: &accounts::Token| {
            let transport = self.transport.as_ref();
            http::ask(transport, &url, token, query, variables.clone())
        };
        let token = self.accounts.token(*kind, host).ok_or(Trouble::Refused)?;
        let mut result = ask(&token);
        if matches!(result, Err(Trouble::Refused)) {
            match self.accounts.replace(*kind, host, &token) {
                Some(token) => result = ask(&token),
                None => log::info!("{host} no longer accepts the account signed in to it"),
            }
        }
        let answer = self.settle(host, result)?;
        // The host answered, so an answer that's no use is down to this
        // project. Others on the same host needn't wait for it.
        self.settle(&name, read(&answer))
    }

    /// Notes how asking `who`, a host or a project, went. Trouble that a wait
    /// may get past becomes one.
    fn settle<T>(&self, who: &str, result: Result<T, Trouble>) -> Result<T, Trouble> {
        let wait = self.gates.note(who, result.as_ref().err(), Instant::now());
        match (result, wait) {
            (Err(trouble), Some(wait)) => {
                let seconds = wait.as_secs();
                match trouble {
                    Trouble::Unreachable(why) => {
                        log::info!("couldn't ask {who}, trying again in {seconds} s: {why}");
                    }
                    _ => log::info!("{who} wants no more questions for {seconds} s"),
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
