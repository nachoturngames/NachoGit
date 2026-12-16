//! CI results and merge requests from GitLab, where a commit's state is that of the newest
//! pipeline that ran on it, as GitLab itself shows it.

use std::collections::HashMap;
use std::fmt::Write;

use serde_json::{Value, json};

use super::http::Trouble;
use super::pulls::{About, NewPull, PullPage, PullRequest};
use super::{CiJob, CiState, JobPage, JobState, Kind, Project, text, web_link};

/// How many commits to ask about at once. GitLab turns away queries that
/// score over 200 for complexity, or 250 when signed in; each commit scores
/// 7, plus 4 for the rest.
pub const BATCH: usize = 25;

pub fn api_url(host: &str) -> String {
    format!("https://{host}/api/graphql")
}

/// `group/repo` as the variable both queries take.
pub fn variables(path: &str) -> Value {
    json!({ "path": path })
}

/// Asks for the newest pipeline of each commit in `ids`, which are full hex ids.
pub fn states_query(ids: &[&str]) -> String {
    let mut query = "query($path:ID!){project(fullPath:$path){".to_owned();
    for (i, id) in ids.iter().enumerate() {
        let _ = write!(
            query,
            "c{i}:pipelines(sha:\"{id}\",first:1){{nodes{{status}}}}"
        );
    }
    query.push_str("}}");
    query
}

pub fn read_states(answer: &Value, ids: &[&str]) -> Result<HashMap<String, CiState>, Trouble> {
    let project = project(answer)?;
    let state = |i| pipeline_state(&project[format!("c{i}")]["nodes"][0]);
    Ok(ids
        .iter()
        .enumerate()
        .map(|(i, id)| ((*id).to_owned(), state(i)))
        .collect())
}

/// Asks for the jobs of the commit `id`'s newest pipeline, from `after` the
/// last page on.
pub fn jobs_query(id: &str, after: Option<&str>) -> String {
    let after = after.map_or(String::new(), |c| format!(",after:{}", json!(c)));
    format!(
        "query($path:ID!){{project(fullPath:$path){{pipelines(sha:\"{id}\",first:1){{nodes{{\
         status jobs(first:100,retried:false{after}){{pageInfo{{hasNextPage endCursor}} nodes{{\
         name status webPath allowFailure startedAt finishedAt stage{{name}}\
         }}}}}}}}}}}}"
    )
}

pub fn read_jobs(answer: &Value, host: &str) -> Result<JobPage, Trouble> {
    let pipeline = &project(answer)?["pipelines"]["nodes"][0];
    let jobs = &pipeline["jobs"];
    let nodes = jobs["nodes"].as_array().cloned().unwrap_or_default();
    Ok(JobPage {
        state: pipeline_state(pipeline),
        jobs: nodes.iter().filter_map(|node| job(node, host)).collect(),
        next: super::next_page(&jobs["pageInfo"]),
    })
}

/// Asks for the open merge requests, and for what the project was forked
/// from. It scores 45 for complexity.
pub const PULLS: &str = "query($path:ID!){project(fullPath:$path){fullPath \
     forkedFrom{fullPath} mergeRequests(state:opened,sort:UPDATED_DESC,first:100){\
     pageInfo{hasNextPage} nodes{iid title webUrl draft updatedAt sourceBranch targetBranch \
     diffHeadSha author{username} sourceProject{fullPath}}}}}";

pub fn read_pulls(answer: &Value) -> Result<PullPage, Trouble> {
    let project = project(answer)?;
    let path = text(&project["fullPath"]).unwrap_or_default();
    let requests = &project["mergeRequests"];
    let nodes = requests["nodes"].as_array().into_iter().flatten();
    Ok(PullPage {
        parent: text(&project["forkedFrom"]["fullPath"]),
        list: nodes.filter_map(|node| pull(node, &path)).collect(),
        more: requests["pageInfo"]["hasNextPage"] == true,
        path,
    })
}

/// A merge request into the project at `path`.
fn pull(node: &Value, path: &str) -> Option<PullRequest> {
    let source = text(&node["sourceProject"]["fullPath"]);
    Some(PullRequest {
        kind: Kind::GitLab,
        project: String::new(),
        // A number, but GitLab sends it as text.
        number: node["iid"].as_str()?.parse().ok()?,
        title: text(&node["title"]).unwrap_or_default(),
        url: web_link(&node["webUrl"])?,
        draft: node["draft"] == true,
        author: text(&node["author"]["username"]),
        branch: text(&node["sourceBranch"])?,
        base: text(&node["targetBranch"])?,
        head: text(&node["diffHeadSha"]),
        fork: source.as_deref() != Some(path),
        source,
        remote: None,
        updated: text(&node["updatedAt"]).unwrap_or_default(),
    })
}

/// Asks for what making a merge request takes to know.
pub const ABOUT: &str = "query($path:ID!){project(fullPath:$path){id fullPath \
     repository{rootRef} forkedFrom{id fullPath repository{rootRef}}}}";

pub fn read_about(answer: &Value) -> Result<About, Trouble> {
    let missing = || Trouble::Unreachable("GitLab left something out".to_owned());
    about(project(answer)?).ok_or_else(missing)
}

fn about(project: &Value) -> Option<About> {
    Some(About {
        id: text(&project["id"])?,
        path: text(&project["fullPath"])?,
        default_branch: text(&project["repository"]["rootRef"]),
        parent: about(&project["forkedFrom"]).map(Box::new),
    })
}

pub const CREATE_PULL: &str = "mutation($input:MergeRequestCreateInput!){\
     mergeRequestCreate(input:$input){errors mergeRequest{iid title webUrl draft updatedAt \
     sourceBranch targetBranch diffHeadSha author{username} sourceProject{fullPath} \
     targetProject{fullPath}}}}";

/// The variables of [`CREATE_PULL`], for one from `branch` of the project at
/// `path` into another of its branches.
pub fn new_pull(path: &str, branch: &str, new: &NewPull) -> Value {
    // That's all a draft is to GitLab.
    let title = if new.draft && !new.title.to_lowercase().starts_with("draft:") {
        format!("Draft: {}", new.title)
    } else {
        new.title.clone()
    };
    json!({ "input": {
        "projectPath": path,
        "sourceBranch": branch,
        "targetBranch": new.base,
        "title": title,
        "description": new.body,
    } })
}

/// The merge request that was made, or why there's none.
pub fn read_new_pull(answer: &Value) -> Result<Result<PullRequest, String>, Trouble> {
    let done = &answer["data"]["mergeRequestCreate"];
    let node = &done["mergeRequest"];
    let path = text(&node["targetProject"]["fullPath"]).unwrap_or_default();
    if let Some(made) = pull(node, &path) {
        return Ok(Ok(made));
    }
    let list = |errors: &Value| errors.as_array().cloned().unwrap_or_default();
    let said: Vec<String> = list(&done["errors"])
        .iter()
        .filter_map(text)
        .chain(
            list(&answer["errors"])
                .iter()
                .filter_map(|error| text(&error["message"])),
        )
        .collect();
    if said.is_empty() {
        let why = "GitLab didn't say whether it was made";
        return Err(Trouble::Unreachable(why.to_owned()));
    }
    Ok(Err(said.join("\n")))
}

/// Whether GitLab says that the account, or its token, isn't allowed to.
pub fn is_refusal(why: &str) -> bool {
    why.contains("you don't have permission")
}

/// The page with GitLab's own form for a merge request into `base` of the
/// project with the id `target`.
pub fn new_pull_page(source: &Project, branch: &str, target: &str, base: &str) -> String {
    let id = target.rsplit('/').next().unwrap_or_default();
    let mut query = tauri::Url::parse("https://localhost").expect("a URL");
    query
        .query_pairs_mut()
        .append_pair("merge_request[source_branch]", branch)
        .append_pair("merge_request[target_project_id]", id)
        .append_pair("merge_request[target_branch]", base);
    let query = query.query().unwrap_or_default();
    format!("https://{source}/-/merge_requests/new?{query}")
}

fn project(answer: &Value) -> Result<&Value, Trouble> {
    let project = &answer["data"]["project"];
    if project.is_object() {
        return Ok(project);
    }
    // GitLab has nothing to say about a project this account can't see.
    if answer["errors"].is_null() && answer["data"].is_object() {
        return Err(Trouble::NoAccess);
    }
    Err(Trouble::Unreachable(format!(
        "GitLab couldn't answer: {}",
        answer["errors"][0]["message"].as_str().unwrap_or("no data")
    )))
}

fn pipeline_state(pipeline: &Value) -> CiState {
    match pipeline["status"].as_str() {
        Some("SUCCESS") => CiState::Passed,
        Some("FAILED" | "CANCELED") => CiState::Failed,
        None | Some("SKIPPED") => CiState::None,
        // Running, or waiting for something: a runner, a time, or someone.
        Some(_) => CiState::Pending,
    }
}

/// The address of the page at `path` on `host`. GitLab's paths start with the
/// one that it's under itself, if it is.
fn page(host: &str, path: &str) -> String {
    let (name, root) = host.split_once('/').unwrap_or((host, ""));
    let rest = path[1..].strip_prefix(root);
    if !root.is_empty() && rest.is_some_and(|rest| rest.starts_with('/')) {
        format!("https://{name}{path}")
    } else {
        format!("https://{host}{path}")
    }
}

fn job(node: &Value, host: &str) -> Option<CiJob> {
    let state = match node["status"].as_str() {
        Some("SUCCESS") => JobState::Passed,
        Some("FAILED") if node["allowFailure"] == true => JobState::Warned,
        Some("FAILED") => JobState::Failed,
        Some("CANCELED" | "CANCELING") => JobState::Cancelled,
        Some("SKIPPED" | "MANUAL") => JobState::Skipped,
        Some("RUNNING") => JobState::Running,
        _ => JobState::Waiting,
    };
    let url = match node["webPath"].as_str() {
        Some(path) if path.starts_with('/') => Some(page(host, path)),
        _ => web_link(&node["webPath"]),
    };
    Some(CiJob {
        name: node["name"].as_str()?.to_owned(),
        project: String::new(),
        group: text(&node["stage"]["name"]),
        state,
        note: (node["status"] == "MANUAL").then(|| "Waits to be started by hand".to_owned()),
        url,
        started: text(&node["startedAt"]),
        finished: text(&node["finishedAt"]),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "770a65a60b1900e4d1352270b04168f3cb98816f";
    const B: &str = "0000000000000000000000000000000000000001";

    #[test]
    fn links_to_pages_of_a_gitlab_under_a_path() {
        let job = "/team/repo/-/jobs/1";
        assert_eq!(
            page("code.example", job),
            "https://code.example/team/repo/-/jobs/1"
        );
        let there = "https://example.com/gitlab/team/repo/-/jobs/1";
        let full = format!("/gitlab{job}");
        assert_eq!(page("example.com/gitlab", &full), there);
        assert_eq!(page("example.com/gitlab", job), there);
        // A group whose name only starts like it.
        assert_eq!(
            page("example.com/git", "/gitlab/repo"),
            "https://example.com/git/gitlab/repo"
        );
    }

    #[test]
    fn reads_the_state_of_each_commit() {
        assert!(states_query(&[A, B]).contains(&format!("c1:pipelines(sha:\"{B}\",first:1)")));
        let answer = json!({ "data": { "project": {
            "c0": { "nodes": [{ "status": "SUCCESS" }] },
            "c1": { "nodes": [] },
        } } });
        let states = read_states(&answer, &[A, B]).unwrap();
        assert_eq!(states[A], CiState::Passed);
        assert_eq!(states[B], CiState::None);

        for (said, expected) in [
            ("FAILED", CiState::Failed),
            ("CANCELED", CiState::Failed),
            ("SKIPPED", CiState::None),
            ("RUNNING", CiState::Pending),
            ("WAITING_FOR_RESOURCE", CiState::Pending),
            ("MANUAL", CiState::Pending),
        ] {
            assert_eq!(pipeline_state(&json!({ "status": said })), expected);
        }
    }

    #[test]
    fn tells_a_hidden_project_from_a_failure() {
        // As gitlab.com answers for a project that isn't there.
        let hidden = json!({ "data": { "project": null } });
        assert_eq!(read_states(&hidden, &[A]), Err(Trouble::NoAccess));
        // As it answers when asked for too much at once.
        let refused = json!({ "errors": [{
            "message": "Query has complexity of 214, which exceeds max complexity of 200"
        }] });
        assert!(matches!(
            read_states(&refused, &[A]),
            Err(Trouble::Unreachable(_))
        ));
    }

    #[test]
    fn reads_open_merge_requests() {
        // As gitlab.com gave it.
        let answer = json!({ "data": { "project": {
            "fullPath": "gitlab-org/cli",
            "forkedFrom": null,
            "mergeRequests": { "pageInfo": { "hasNextPage": false }, "nodes": [{
                "iid": "4461",
                "title": "test: clean up read-only Go module cache directories",
                "webUrl": "https://gitlab.com/gitlab-org/cli/-/merge_requests/4461",
                "draft": false,
                "sourceBranch": "cleanup-tmp",
                "targetBranch": "main",
                "diffHeadSha": "c806fc46c900bf1ac5e0c32df09c7356e97ffd4c",
                "updatedAt": "2026-12-16T20:35:22Z",
                "author": { "username": "octo" },
                "sourceProject": { "fullPath": "octo/glab-cli" }
            }] }
        } } });
        let page = read_pulls(&answer).unwrap();
        let [one] = &page.list[..] else {
            panic!("{:?}", page.list);
        };
        assert_eq!((one.number, one.fork, page.more), (4461, true, false));
        assert_eq!(one.source.as_deref(), Some("octo/glab-cli"));
    }

    #[test]
    fn makes_a_draft_by_its_title() {
        let mut new = NewPull::for_test("Fix it", "main");
        let title = |new: &NewPull| new_pull("a/b", "fix", new)["input"]["title"].clone();
        assert_eq!(title(&new), "Fix it");
        new.draft = true;
        assert_eq!(title(&new), "Draft: Fix it");
        new.title = "Draft: Fix it".to_owned();
        assert_eq!(title(&new), "Draft: Fix it");
    }

    #[test]
    fn says_why_a_merge_request_wasnt_made() {
        let taken = "Another open merge request already exists for this source branch: !5";
        let answer = json!({ "data": { "mergeRequestCreate": {
            "errors": [taken], "mergeRequest": null
        } } });
        assert_eq!(read_new_pull(&answer).unwrap().unwrap_err(), taken);
        let refused = "The resource that you are attempting to access does not exist or you \
                       don't have permission to perform this action";
        let answer = json!({
            "data": { "mergeRequestCreate": null },
            "errors": [{ "message": refused }]
        });
        assert!(is_refusal(&read_new_pull(&answer).unwrap().unwrap_err()));
    }

    #[test]
    fn links_to_the_form_for_a_merge_request() {
        let source = Project {
            kind: Kind::GitLab,
            host: "gitlab.com".to_owned(),
            path: "me/b".to_owned(),
        };
        assert_eq!(
            new_pull_page(&source, "fix/a&b", "gid://gitlab/Project/12", "main"),
            "https://gitlab.com/me/b/-/merge_requests/new?merge_request%5Bsource_branch%5D=fix%2Fa%26b\
             &merge_request%5Btarget_project_id%5D=12&merge_request%5Btarget_branch%5D=main"
        );
    }

    #[test]
    fn reads_the_jobs_of_a_pipeline() {
        // The first as gitlab.com gave it, the rest made up after its documentation.
        let answer = json!({ "data": { "project": { "pipelines": { "nodes": [{
            "status": "FAILED",
            "jobs": {
                "pageInfo": { "hasNextPage": false, "endCursor": "eyJpZCI6IjEifQ" },
                "nodes": [
                    {
                        "name": "workload",
                        "status": "SUCCESS",
                        "webPath": "/gitlab-org/cli/-/jobs/19031346793",
                        "allowFailure": false,
                        "startedAt": "2026-12-16T10:24:57Z",
                        "finishedAt": "2026-12-16T10:26:13Z",
                        "stage": { "name": "build" }
                    },
                    { "name": "lint", "status": "FAILED", "allowFailure": true },
                    { "name": "test", "status": "FAILED", "allowFailure": false },
                    { "name": "deploy", "status": "MANUAL", "allowFailure": false }
                ]
            }
        }] } } } });
        let page = read_jobs(&answer, "gitlab.com").unwrap();
        assert_eq!(page.state, CiState::Failed);
        assert_eq!(page.next, None);
        let states: Vec<JobState> = page.jobs.iter().map(|j| j.state).collect();
        assert_eq!(
            states,
            [
                JobState::Passed,
                JobState::Warned,
                JobState::Failed,
                JobState::Skipped
            ]
        );
        assert_eq!(page.jobs[0].group.as_deref(), Some("build"));
        assert_eq!(
            page.jobs[0].url.as_deref(),
            Some("https://gitlab.com/gitlab-org/cli/-/jobs/19031346793")
        );
    }
}
