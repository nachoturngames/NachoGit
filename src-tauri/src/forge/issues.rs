//! Open issues of the projects a repository is on, the ones assigned to the
//! account signed in first.

use std::path::Path;

use anyhow::Result;
use serde::Serialize;

use super::http::Trouble;
use super::remotes::Located;
use super::{Forge, Kind, Offer, Project, github, gitlab, sooner};

/// An open issue.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    pub kind: Kind,
    /// The project it's in: the host and the project's path there.
    pub project: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: Option<String>,
    /// Whether it's assigned to the account asking.
    pub mine: bool,
    pub labels: Vec<String>,
    /// In ISO 8601.
    pub updated: String,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issues {
    /// What the repository is on; None if there's no one to ask.
    pub kind: Option<Kind>,
    pub sign_in: Option<Offer>,
    /// The ones assigned to the account asking first, then the most recently updated.
    pub list: Vec<Issue>,
    /// Whether there are more than are listed.
    pub more: bool,
    /// In how many seconds to ask again, when some couldn't be read.
    pub retry_in: Option<u64>,
}

/// One project's open issues, as a forge gives them, with `project` still to
/// be filled in.
pub struct IssuePage {
    /// The project it was forked from.
    pub parent: Option<String>,
    /// Whether the project has issues at all: a fork often doesn't.
    pub enabled: bool,
    pub list: Vec<Issue>,
    pub more: bool,
}

impl Forge {
    /// The open issues of the project the repository at `dir` is on, or of
    /// the one it was forked from when it has none of its own.
    pub fn issues(&self, dir: &Path) -> Result<Issues> {
        let (located, sign_in) = self.located(dir)?;
        let main = |l: &&Located| matches!(l.remote.as_str(), "origin" | "upstream");
        let mut asked: Vec<Project> = Vec::new();
        // Upstream first: where a fork came from is where its issues usually are.
        let mut ordered: Vec<&Located> = located.iter().filter(main).collect();
        ordered.sort_by_key(|l| l.remote != "upstream");
        for Located { project, .. } in ordered {
            if !asked.iter().any(|p| p.is(project)) {
                asked.push(project.clone());
            }
        }
        if asked.is_empty() {
            asked.extend(located.first().map(|l| l.project.clone()));
        }
        let mut answer = Issues::default();
        let own = asked.len();
        let mut at = 0;
        while let Some(project) = asked.get(at).cloned() {
            at += 1;
            let page = match project.kind {
                Kind::GitHub => self.ask(&project, github::ISSUES, github::read_issues),
                Kind::GitLab => self.ask(&project, gitlab::ISSUES, gitlab::read_issues),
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
            // A fork without issues has them where it came from.
            if !page.enabled
                && at <= own
                && let Some(path) = page.parent
            {
                let parent = project.at(path);
                if !asked.iter().any(|p| p.is(&parent)) {
                    asked.push(parent);
                }
            }
            answer.more |= page.more;
            for mut issue in page.list {
                issue.project = project.to_string();
                answer.list.push(issue);
            }
        }
        answer.sign_in = sign_in.filter(|_| answer.kind.is_none());
        answer
            .list
            .sort_by(|a, b| b.mine.cmp(&a.mine).then_with(|| b.updated.cmp(&a.updated)));
        Ok(answer)
    }
}
