//! GitHub and GitLab: which of their projects a repository belongs to, an
//! account to ask with, and what they say about its commits.
//!
//! Nothing here is an error to the user. Without a remote on either, or an
//! account there, there's simply nothing to show.

mod accounts;
mod browser;
mod device;
mod github;
mod gitlab;
mod http;
mod issues;
mod own;
mod pulls;
mod remotes;
mod review;
mod tokens;

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::git::cli;
use accounts::{Accounts, Gh, Glab};
use device::Answer;
pub use device::Prompt;
use http::{Gates, Transport, Trouble, Web};
pub use issues::Issues;
use own::{App, GITHUB, GITLAB, Keychain, Own, Vault};
pub use pulls::{NewPull, PullDraft, PullRequest, PullRequests};
pub use review::{MergePull, MergedPull, NewReview, PullDetails};
pub use tokens::GitLabHost;
use tokens::Tokens;

/// How many pages of a commit's jobs to read, at 100 to a page.
const MAX_JOB_PAGES: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    GitHub,
    GitLab,
}

/// A repository on a forge.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Project {
    kind: Kind,
    /// The host's name, as accounts know it. A GitLab that's under a path has
    /// that too, as in `example.com/gitlab`.
    host: String,
    /// `owner/repo`, or `group/subgroup/repo` on GitLab.
    path: String,
}

impl Project {
    /// Whether the two are one. Neither forge minds how a path's case is written.
    fn is(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.host == other.host
            && self.path.eq_ignore_ascii_case(&other.path)
    }

    /// The project at `path` on the same host.
    fn at(&self, path: String) -> Self {
        Self {
            path,
            ..self.clone()
        }
    }
}

/// The path of the project called `name`, as [`Project`] writes it, if it's on
/// `host`. A host can have a path of its own, so this can't be told from the
/// name alone.
fn path_on<'a>(host: &str, name: &'a str) -> Option<&'a str> {
    name.strip_prefix(host)?.strip_prefix('/')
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
    /// What would tell more about it, if an account is missing.
    sign_in: Option<Offer>,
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

/// Something the user could do to have a repository's forge answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Offer {
    /// Sign in to github.com or gitlab.com.
    GitHub,
    GitLab,
    /// Give a new token for a self-hosted GitLab, which refused the last.
    Token,
}

/// Whose account NachoGit asks GitHub or GitLab with.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Account {
    /// One signed in to from NachoGit.
    #[serde(rename_all = "camelCase")]
    Own {
        login: Option<String>,
        /// Where to take NachoGit's access back.
        manage_url: &'static str,
    },
    /// The one `gh` or `glab` is signed in to.
    Tool,
    None,
}

/// How signing in went.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum SignIn {
    /// `kept` is whether it will last after NachoGit closes.
    Done {
        kept: bool,
    },
    Denied,
    Expired,
    Cancelled,
}

/// The way to GitHub and GitLab, shared by every tab.
pub struct Forge {
    /// The accounts signed in to from NachoGit.
    github: Arc<Own>,
    gitlab: Arc<Own>,
    /// The tokens it was given.
    tokens: Arc<Tokens>,
    accounts: Accounts,
    transport: Arc<dyn Transport>,
    gates: Gates,
}

impl Forge {
    /// `service` is what to keep sign-ins under in the keychain.
    pub fn open(service: &str) -> Self {
        let vault = |name| -> Box<dyn Vault> {
            Box::new(Keychain {
                service: service.to_owned(),
                name,
            })
        };
        let others: Vec<Box<dyn accounts::Source>> = vec![Box::new(Gh), Box::new(Glab)];
        Self::new(vault, others, Arc::new(Web::default()))
    }

    fn new(
        vault: impl Fn(&'static str) -> Box<dyn Vault>,
        others: Vec<Box<dyn accounts::Source>>,
        transport: Arc<dyn Transport>,
    ) -> Self {
        let own = |app: &'static App| {
            let web = Arc::clone(&transport);
            Arc::new(Own::new(app, vault(app.host), web))
        };
        let (github, gitlab) = (own(&GITHUB), own(&GITLAB));
        let tokens = Tokens::new(vault("self-hosted GitLab"), Arc::clone(&transport));
        let tokens = Arc::new(tokens);
        // The first with a token for a host is used, so these go in order.
        let mut sources: Vec<Box<dyn accounts::Source>> = vec![
            Box::new(Arc::clone(&github)),
            Box::new(Arc::clone(&gitlab)),
            Box::new(Arc::clone(&tokens)),
        ];
        sources.extend(others);
        Self {
            github,
            gitlab,
            tokens,
            accounts: Accounts::new(sources),
            transport,
            gates: Gates::default(),
        }
    }

    fn own(&self, kind: Kind) -> &Own {
        match kind {
            Kind::GitHub => &self.github,
            Kind::GitLab => &self.gitlab,
        }
    }

    /// Whose account github.com or gitlab.com is asked with.
    pub fn account(&self, kind: Kind) -> Account {
        let own = self.own(kind);
        if own.signed_in() {
            return Account::Own {
                login: own.login(),
                manage_url: own.app.manage_url,
            };
        }
        match self.accounts.token(kind, own.app.host) {
            Some(_) => Account::Tool,
            None => Account::None,
        }
    }

    /// Signs in to github.com or gitlab.com. `show` gets what the user needs
    /// to approve it, and `pause` waits, returning false to call it off.
    pub fn sign_in(
        &self,
        kind: Kind,
        show: impl FnOnce(Prompt),
        pause: impl Fn(Duration) -> bool,
    ) -> Result<SignIn> {
        self.sign_in_on(browser::PORT, kind, show, pause)
    }

    /// [`Self::sign_in`], with the browser coming back to `port`.
    fn sign_in_on(
        &self,
        port: u16,
        kind: Kind,
        show: impl FnOnce(Prompt),
        pause: impl Fn(Duration) -> bool,
    ) -> Result<SignIn> {
        let web = self.transport.as_ref();
        let own = self.own(kind);
        let app = own.app;
        let failed = |why| {
            let name = match kind {
                Kind::GitHub => "GitHub",
                Kind::GitLab => "GitLab",
            };
            anyhow::anyhow!("Couldn't sign in to {name}: {why}")
        };
        let answer = match kind {
            Kind::GitHub => {
                let request = device::start(web, app).map_err(failed)?;
                show(request.prompt.clone());
                device::wait(web, app, &request, &pause)
            }
            Kind::GitLab => {
                let request = browser::start(app, port).map_err(failed)?;
                show(request.prompt.clone());
                browser::wait(web, app, request, &pause)
            }
        };
        let grant = match answer.map_err(failed)? {
            Answer::Granted(grant) => grant,
            Answer::Denied => return Ok(SignIn::Denied),
            Answer::Expired => return Ok(SignIn::Expired),
            Answer::Cancelled => return Ok(SignIn::Cancelled),
        };
        // Only for show, so it's no matter if this doesn't work.
        let (url, query, name) = match kind {
            Kind::GitHub => (
                github::api_url(app.host),
                "{ viewer { login } }",
                "/data/viewer/login",
            ),
            Kind::GitLab => (
                gitlab::api_url(app.host),
                "{ currentUser { username } }",
                "/data/currentUser/username",
            ),
        };
        let who = http::ask(web, &url, grant.access(), query, Value::Null);
        let login = who.ok().and_then(|answer| text(answer.pointer(name)?));
        if !pause(Duration::ZERO) {
            return Ok(SignIn::Cancelled);
        }
        let kept = own.sign_in(login, grant);
        self.accounts.forget();
        log::info!("signed in to {}", app.host);
        Ok(SignIn::Done { kept })
    }

    /// Signs out of the account signed in to from NachoGit. GitHub isn't
    /// told, as that takes a client secret.
    pub fn sign_out(&self, kind: Kind) -> Result<()> {
        let done = self.own(kind).sign_out(|| self.accounts.forget());
        done.map_err(|why| anyhow::anyhow!("Couldn't remove the sign-in from the keychain: {why}"))
    }

    /// The self-hosted GitLabs the user has given a token for.
    pub fn gitlab_hosts(&self) -> Vec<GitLabHost> {
        self.tokens.list()
    }

    /// Takes a token for the GitLab at `address`, if it works.
    pub fn add_gitlab_host(&self, address: &str, token: &str) -> Result<()> {
        let done = self.tokens.add(address, token);
        self.accounts.forget();
        done.map_err(anyhow::Error::msg)
    }

    pub fn remove_gitlab_host(&self, host: &str) -> Result<()> {
        let done = self.tokens.remove(host);
        self.accounts.forget();
        done.map_err(anyhow::Error::msg)
    }

    /// How CI went for the commits `ids` of the repository at `dir`.
    pub fn ci_states(&self, dir: &Path, ids: &[String]) -> Result<CiStates> {
        let (projects, sign_in) = self.projects(dir)?;
        if projects.is_empty() {
            return Ok(CiStates {
                sign_in,
                ..CiStates::default()
            });
        }
        let unpushed = Unpushed::read(dir)?;
        let (local, pushed): (Vec<&str>, Vec<&str>) = ids
            .iter()
            .map(String::as_str)
            .filter(|id| is_full_id(id))
            .partition(|id| unpushed.has(id));
        let mut answer = CiStates {
            available: pushed.is_empty(),
            sign_in,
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

    /// What ran on the commit `id`; None if there's no one to ask. For the
    /// newest commit of `pull`, the project that goes into knows too.
    pub fn ci_jobs(
        &self,
        dir: &Path,
        id: &str,
        pull: Option<&PullRequest>,
    ) -> Result<Option<CiJobs>> {
        let mut answer = None;
        if !is_full_id(id) {
            return Ok(answer);
        }
        let mut projects = self.projects(dir)?.0;
        if let Some(pull) = pull {
            let (_, target) = self.place_of(dir, pull)?;
            if self.usable(&target) && !projects.contains(&target) {
                projects.push(target);
            }
        }
        for project in projects {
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

    /// The repository's projects that some account can be used for, and what
    /// it would take to ask the others.
    fn projects(&self, dir: &Path) -> Result<(Vec<Project>, Option<Offer>)> {
        let located = remotes::located(dir, &self.accounts.hosts())?;
        let projects = remotes::projects(&located);
        let offer = self.offer(&projects);
        let usable = projects.into_iter().filter(|p| self.usable(p));
        Ok((usable.collect(), offer))
    }

    /// Whether there's an account to ask about `project` with.
    fn usable(&self, project: &Project) -> bool {
        let token = self.accounts.token(project.kind, &project.host);
        token.is_some()
    }

    /// What it would take to ask about those of `projects` that can't be.
    fn offer(&self, projects: &[Project]) -> Option<Offer> {
        let others = projects.iter().filter(|p| !self.usable(p));
        others.into_iter().find_map(|p| match p.host.as_str() {
            host if host == GITHUB.host => Some(Offer::GitHub),
            host if host == GITLAB.host => Some(Offer::GitLab),
            host => {
                let given = self.tokens.list().iter().any(|h| h.is(host));
                given.then_some(Offer::Token)
            }
        })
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
        let variables = match project.kind {
            Kind::GitHub => github::variables(&project.path),
            Kind::GitLab => gitlab::variables(&project.path),
        };
        self.ask_with(project, query, variables, read)
    }

    /// How much longer to leave a project or its host alone.
    fn closed_for(&self, project: &Project) -> Option<Duration> {
        let now = Instant::now();
        let name = project.to_string();
        let left = [&project.host, &name].map(|who| self.gates.closed_for(who, now));
        left.into_iter().flatten().max()
    }

    /// [`Self::ask`], with other variables than the project's path.
    fn ask_with<T>(
        &self,
        project: &Project,
        query: &str,
        variables: Value,
        read: impl Fn(&Value) -> Result<T, Trouble>,
    ) -> Result<T, Trouble> {
        let Project { kind, host, .. } = project;
        if let Some(left) = self.closed_for(project) {
            return Err(Trouble::Wait(left));
        }
        let url = match kind {
            Kind::GitHub => github::api_url(host),
            Kind::GitLab => gitlab::api_url(host),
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
        self.settle(&project.to_string(), read(&answer))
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
