//! Looking at one pull request, saying what one thinks of it, and merging it.
//!
//! Approving and merging name the commit that was looked at. If someone has
//! pushed since, the forge refuses, so nobody merges what they haven't seen.

use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::http::{self, Trouble};
use super::pulls::{No, PullRequest};
use super::remotes::Located;
use super::{Forge, Kind, Project, github, gitlab, path_on};
use crate::git::cli::{self, Access};
use crate::git::recover;

/// One pull request, as it is now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullDetails {
    /// What the forge calls it in a change.
    #[serde(skip)]
    pub id: String,
    /// The branch it goes into, which can change without its commits changing.
    pub base: String,
    pub state: PullState,
    pub body: String,
    /// The newest commit in it.
    pub head: String,
    /// A commit of the branch it goes into, to compare with.
    pub base_id: String,
    /// What people last said about merging it.
    pub reviews: Vec<Review>,
    /// What was written under it, the oldest first.
    pub comments: Vec<Comment>,
    /// Whether there are older ones than these.
    pub more_comments: bool,
    /// Whether this account made it.
    pub mine: bool,
    pub can_approve: bool,
    /// Whether changes can be asked for, which holds it up until they're made.
    pub can_request_changes: bool,
    pub can_merge: bool,
    pub readiness: Readiness,
    /// The ways it may be merged, the usual first.
    pub methods: Vec<Method>,
    /// Whether to delete its branch after, to start with. None if that's not
    /// this account's to choose.
    pub delete_branch: Option<bool>,
    /// GitHub's id for the project its branch is in, and that branch, if it
    /// could be deleted.
    #[serde(skip)]
    pub branch: Option<(String, String)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PullState {
    Open,
    /// On its way: GitLab merges in the background.
    Merging,
    Merged,
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub author: Option<String>,
    pub approved: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub author: Option<String>,
    pub body: String,
    /// In ISO 8601.
    pub at: String,
}

/// Whether the forge would merge it now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Readiness {
    /// `but` is what to know first.
    Ready {
        but: Option<String>,
    },
    /// The forge is still working that out.
    Checking,
    Blocked {
        why: String,
    },
}

impl Readiness {
    pub fn blocked(why: &str) -> Self {
        Self::Blocked {
            why: why.to_owned(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Method {
    Merge,
    Squash,
    Rebase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Verdict {
    Approve,
    RequestChanges,
    Comment,
}

/// What to say about a pull request whose newest commit is `head`, and that
/// goes into the branch `base`.
#[derive(Debug, Deserialize)]
pub struct NewReview {
    pub head: String,
    pub base: String,
    pub verdict: Verdict,
    pub body: String,
}

/// How to merge a pull request whose newest commit is `head` into `base`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePull {
    pub head: String,
    pub base: String,
    pub method: Method,
    pub delete_branch: bool,
}

/// How merging went.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergedPull {
    /// False when it was only accepted, to be merged in a moment.
    pub done: bool,
    /// Why its branch is still there, if it was to be deleted.
    pub branch_kept: Option<String>,
}

impl Forge {
    /// What `pull` is like now.
    pub fn pull_details(&self, dir: &Path, pull: &PullRequest) -> Result<PullDetails> {
        let (_, project) = self.place_of(dir, pull)?;
        self.look_at(&project, pull.number)
    }

    fn look_at(&self, project: &Project, number: u64) -> Result<PullDetails> {
        let answer = match project.kind {
            Kind::GitHub => self.ask_with(
                project,
                github::PULL,
                github::pull_variables(&project.path, number),
                github::read_pull,
            ),
            Kind::GitLab => self.ask_with(
                project,
                gitlab::PULL,
                gitlab::pull_variables(&project.path, number),
                gitlab::read_pull,
            ),
        };
        answer.map_err(|trouble| No::Trouble(trouble).explain(project))
    }

    /// Gets the commits of `pull` as `details` has it, if they aren't here
    /// yet. No branch or other ref is made or moved for them.
    pub fn fetch_pull(&self, dir: &Path, pull: &PullRequest, base: &str, head: &str) -> Result<()> {
        // These end up as arguments.
        if !is_id(base) || !is_id(head) {
            bail!("That isn't a commit");
        }
        let here = || has_commit(dir, base) && has_commit(dir, head);
        if !here() {
            let (near, project) = self.place_of(dir, pull)?;
            let url = near.url_of(&project.path)?;
            let kept = match pull.kind {
                Kind::GitHub => format!("refs/pull/{}/head", pull.number),
                Kind::GitLab => format!("refs/merge-requests/{}/head", pull.number),
            };
            let target = format!("refs/heads/{}", pull.base);
            let fetch = [
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--no-recurse-submodules",
                "--",
            ];
            let fetch = |what: &[&str]| {
                let args = [&fetch[..], &[url.as_str()], what].concat();
                cli::network(dir, Access::Write, &args)
            };
            let first = fetch(&[&kept, &target]);
            if !here() {
                // Pushed over a moment ago, or the branch it goes into is gone,
                // and then git gets neither.
                let missing: Vec<&str> = [base, head]
                    .into_iter()
                    .filter(|id| !has_commit(dir, id))
                    .collect();
                if let Err(e) = fetch(&missing) {
                    first?;
                    return Err(e.context("Its commits have changed. Reload it, then try again"));
                }
            }
            // No ref has them, but that doesn't make them lost work.
            recover::not_lost(dir, head);
        }
        Ok(())
    }

    /// Approves `pull`, asks for changes, or comments on it.
    pub fn review_pull(&self, dir: &Path, pull: &PullRequest, new: &NewReview) -> Result<()> {
        let body = new.body.trim();
        if body.is_empty() && new.verdict != Verdict::Approve {
            bail!("Write something first");
        }
        let (_, project) = self.place_of(dir, pull)?;
        let now = self.look_at(&project, pull.number)?;
        // A comment isn't about a commit, so it can't be too late.
        if new.verdict != Verdict::Comment {
            unchanged(&now, &new.head, &new.base)?;
        }
        let said = match project.kind {
            Kind::GitHub => self.change(
                &project,
                github::REVIEW,
                github::review(&now.id, &new.head, new.verdict, body),
                |answer| github::read_done(answer, "addPullRequestReview"),
            ),
            Kind::GitLab => {
                if new.verdict == Verdict::RequestChanges {
                    bail!("Changes can only be requested on GitLab in the browser");
                }
                let approved = if new.verdict == Verdict::Approve {
                    self.approve_on_gitlab(&project, pull.number, &new.head)
                } else {
                    Ok(())
                };
                approved.and_then(|()| {
                    if body.is_empty() {
                        return Ok(());
                    }
                    let input = gitlab::note(&now.id, body);
                    let noted = self.change(&project, gitlab::NOTE, input, gitlab::read_note);
                    noted.map_err(|no| match (new.verdict, no) {
                        (Verdict::Approve, No::Said(why)) => No::Said(format!(
                            "it's approved, but the comment wasn't added: {why}"
                        )),
                        (_, no) => no,
                    })
                })
            }
        };
        said.map_err(|no| self.explain_change(no, &project))?;
        log::info!("reviewed a pull request in {project}");
        Ok(())
    }

    /// Merges `pull`.
    pub fn merge_pull(
        &self,
        dir: &Path,
        pull: &PullRequest,
        merge: &MergePull,
    ) -> Result<MergedPull> {
        let (_, project) = self.place_of(dir, pull)?;
        let now = self.look_at(&project, pull.number)?;
        unchanged(&now, &merge.head, &merge.base)?;
        match (now.state, &now.readiness) {
            (PullState::Open, Readiness::Blocked { why }) => bail!("{why}"),
            (PullState::Open, Readiness::Checking) => bail!(
                "{project} is still checking whether it can be merged. Try again in a moment."
            ),
            (PullState::Open, Readiness::Ready { .. }) => {}
            (PullState::Merging, _) => bail!("It's being merged already"),
            (PullState::Merged, _) => bail!("It has been merged already"),
            (PullState::Closed, _) => bail!("It has been closed"),
        }
        if !now.methods.contains(&merge.method) {
            bail!("{project} doesn't allow merging that way");
        }
        let delete = merge.delete_branch && now.delete_branch.is_some();
        let merged = match project.kind {
            Kind::GitHub => {
                let input = github::merge(&now.id, &merge.head, merge.method);
                let tip = self
                    .change(&project, github::MERGE, input, github::read_merged)
                    .map_err(|no| self.explain_change(no, &project))?;
                let branch_kept = match tip {
                    // Commits pushed to it since aren't merged.
                    Some(tip) if delete && tip != merge.head => {
                        Some("it has newer commits".to_owned())
                    }
                    Some(_) if delete => self.delete_on_github(&project, &now, &merge.head),
                    _ => None,
                };
                MergedPull {
                    done: true,
                    branch_kept,
                }
            }
            Kind::GitLab => {
                let input = gitlab::accept(
                    &project.path,
                    pull.number,
                    &merge.head,
                    merge.method == Method::Squash,
                    now.delete_branch.map(|_| delete),
                );
                let state = self
                    .change(&project, gitlab::ACCEPT, input, gitlab::read_accepted)
                    .map_err(|no| self.explain_change(no, &project))?;
                MergedPull {
                    done: state == PullState::Merged,
                    branch_kept: None,
                }
            }
        };
        log::info!("merged a pull request in {project}");
        Ok(merged)
    }

    /// Deletes the branch that `merged` came from, if it's still at `tip`.
    /// Returns why it's kept, if it is.
    fn delete_on_github(
        &self,
        project: &Project,
        merged: &PullDetails,
        tip: &str,
    ) -> Option<String> {
        let (repository, branch) = merged.branch.as_ref()?;
        // GitHub closes those when their branch goes.
        let uses = self.ask_with(
            project,
            github::BRANCH_USES,
            github::branch_variables(&project.path, branch),
            github::read_branch_uses,
        );
        match uses {
            Ok(false) => {}
            Ok(true) => return Some("another pull request needs it".to_owned()),
            Err(trouble) => return Some(No::Trouble(trouble).explain(project).to_string()),
        }
        let input = github::delete_branch(repository, branch, tip);
        let gone = self.change(project, github::UPDATE_REFS, input, |answer| {
            github::read_done(answer, "updateRefs")
        });
        gone.err().map(|no| no.explain(project).to_string())
    }

    /// GitLab has no GraphQL for this, only its older API.
    fn approve_on_gitlab(&self, project: &Project, number: u64, head: &str) -> Result<(), No> {
        let Project { kind, host, .. } = project;
        let token = self.accounts.token(*kind, host);
        let token = token.ok_or(No::Trouble(Trouble::Refused))?;
        let url = gitlab::approve_url(project, number);
        let body = serde_json::json!({ "sha": head });
        match http::tell(self.transport.as_ref(), &url, &token, &body) {
            Ok(200 | 201) => Ok(()),
            // The token was just used, so it's not that.
            Ok(401) => Err(No::Said(
                "this account can't approve it, or has already".to_owned(),
            )),
            Ok(409) => Err(No::Said(CHANGED.to_owned())),
            Ok(status) => Err(No::Said(format!("it answered with status {status}"))),
            Err(Trouble::Unreachable(_)) => Err(No::Unsure),
            Err(trouble) => Err(No::Trouble(trouble)),
        }
    }

    /// The project `pull` would be merged in, and a remote on the same host.
    /// Only such a host is ever asked, so no other is sent a token.
    pub(super) fn place_of(&self, dir: &Path, pull: &PullRequest) -> Result<(Located, Project)> {
        let (located, _) = self.located(dir)?;
        let (near, path) = located
            .iter()
            .filter(|l| l.project.kind == pull.kind)
            .filter_map(|l| Some((l, path_on(&l.project.host, &pull.project)?)))
            // The project itself, or else another on its host.
            .max_by_key(|(l, path)| (l.project.host.len(), l.project.path == *path))
            .with_context(|| format!("No remote is on {} any more", pull.project))?;
        Ok((near.clone(), near.project.at(path.to_owned())))
    }
}

const CHANGED: &str = "There are newer commits in it than the ones you looked at. Reload it, look \
                       at those, then try again.";

/// Whether `now` still has the commit, and the target, that were looked at.
fn unchanged(now: &PullDetails, head: &str, base: &str) -> Result<()> {
    if now.head != head {
        bail!(CHANGED);
    }
    if now.base != base {
        bail!(
            "It goes into {} now, not {base}. Reload it, look at its changes, then try again.",
            now.base
        );
    }
    Ok(())
}

/// Whether `id` is a full commit id.
fn is_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn has_commit(dir: &Path, id: &str) -> bool {
    let commit = format!("{id}^{{commit}}");
    cli::read(dir, &["cat-file", "-e", &commit]).is_ok()
}
