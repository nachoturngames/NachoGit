//! CI results and merge requests from GitLab, where a commit's state is that of the newest
//! pipeline that ran on it, as GitLab itself shows it.

use std::collections::HashMap;
use std::fmt::Write;

use serde_json::{Value, json};

use super::http::Trouble;
use super::issues::{Issue, IssuePage};
use super::pulls::{About, NewPull, PullPage, PullRequest};
use super::review::{Comment, Method, PullDetails, PullState, Readiness, Review};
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

/// Asks for the open issues, and who's asking.
pub const ISSUES: &str = "query($path:ID!){currentUser{username} project(fullPath:$path){\
     forkedFrom{fullPath} issuesEnabled issues(state:opened,sort:UPDATED_DESC,first:50){\
     pageInfo{hasNextPage} nodes{iid title webUrl updatedAt author{username} \
     assignees{nodes{username}} labels{nodes{title}}}}}}";

pub fn read_issues(answer: &Value) -> Result<IssuePage, Trouble> {
    let project = project(answer)?;
    let viewer = text(&answer["data"]["currentUser"]["username"]);
    let issues = &project["issues"];
    let nodes = issues["nodes"].as_array().into_iter().flatten();
    let names = |list: &Value, key: &str| -> Vec<String> {
        let nodes = list["nodes"].as_array().into_iter().flatten();
        nodes.filter_map(|n| text(&n[key])).collect()
    };
    Ok(IssuePage {
        parent: text(&project["forkedFrom"]["fullPath"]),
        enabled: project["issuesEnabled"] != false,
        list: nodes
            .filter_map(|node| {
                Some(Issue {
                    kind: Kind::GitLab,
                    project: String::new(),
                    // A number, but GitLab sends it as text.
                    number: node["iid"].as_str()?.parse().ok()?,
                    title: text(&node["title"]).unwrap_or_default(),
                    url: web_link(&node["webUrl"])?,
                    author: text(&node["author"]["username"]),
                    mine: viewer.as_ref().is_some_and(|v| {
                        names(&node["assignees"], "username").iter().any(|a| a == v)
                    }),
                    labels: names(&node["labels"], "title"),
                    updated: text(&node["updatedAt"]).unwrap_or_default(),
                })
            })
            .collect(),
        more: issues["pageInfo"]["hasNextPage"] == true,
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
    Ok(Err(said(answer, done)?))
}

/// Asks for all there is to know about one merge request. It scores 50 for
/// complexity.
pub const PULL: &str = "query($path:ID!,$iid:String!){currentUser{username} \
     project(fullPath:$path){mergeRequest(iid:$iid){id state description targetBranch diffHeadSha \
     diffRefs{baseSha} detailedMergeStatus mergeOngoing autoMergeEnabled squashOnMerge \
     squashReadOnly forceRemoveSourceBranch author{username} \
     userPermissions{canMerge canApprove removeSourceBranch} approvedBy{nodes{username}} \
     notes(filter:ONLY_COMMENTS,last:50){pageInfo{hasPreviousPage} \
     nodes{body createdAt author{username}}}}}}";

pub fn pull_variables(path: &str, number: u64) -> Value {
    json!({ "path": path, "iid": number.to_string() })
}

pub fn read_pull(answer: &Value) -> Result<PullDetails, Trouble> {
    let request = &project(answer)?["mergeRequest"];
    let missing = || Trouble::Unreachable("GitLab left something out".to_owned());
    let me = text(&answer["data"]["currentUser"]["username"]);
    let author = text(&request["author"]["username"]);
    let allowed = &request["userPermissions"];
    let squash = request["squashOnMerge"] == true;
    let (usual, other) = if squash {
        (Method::Squash, Method::Merge)
    } else {
        (Method::Merge, Method::Squash)
    };
    let mut methods = vec![usual];
    if request["squashReadOnly"] != true {
        methods.push(other);
    }
    let nodes = |list: &Value| list["nodes"].as_array().cloned().unwrap_or_default();
    let notes = &request["notes"];
    let mut comments: Vec<Comment> = nodes(notes)
        .iter()
        .filter_map(|node| {
            Some(Comment {
                author: text(&node["author"]["username"]),
                body: text(&node["body"])?,
                at: text(&node["createdAt"])?,
            })
        })
        .collect();
    comments.sort_by(|a, b| a.at.cmp(&b.at));
    Ok(PullDetails {
        id: text(&request["id"]).ok_or_else(missing)?,
        base: text(&request["targetBranch"]).ok_or_else(missing)?,
        state: request_state(request).ok_or_else(missing)?,
        body: text(&request["description"]).unwrap_or_default(),
        head: text(&request["diffHeadSha"]).ok_or_else(missing)?,
        base_id: text(&request["diffRefs"]["baseSha"]).ok_or_else(missing)?,
        reviews: nodes(&request["approvedBy"])
            .iter()
            .map(|user| Review {
                author: text(&user["username"]),
                approved: true,
            })
            .collect(),
        comments,
        more_comments: notes["pageInfo"]["hasPreviousPage"] == true,
        mine: me.is_some() && me == author,
        can_approve: allowed["canApprove"] == true,
        // Only some plans have it, and it can't be told which.
        can_request_changes: false,
        can_merge: allowed["canMerge"] == true,
        readiness: readiness(request),
        methods,
        delete_branch: (allowed["removeSourceBranch"] == true)
            .then(|| request["forceRemoveSourceBranch"] == true),
        branch: None,
    })
}

fn request_state(request: &Value) -> Option<PullState> {
    Some(match request["state"].as_str()? {
        // Locked is what it is for the moment that merging takes.
        "locked" => PullState::Merging,
        "opened" if request["mergeOngoing"] == true => PullState::Merging,
        "opened" => PullState::Open,
        "merged" => PullState::Merged,
        "closed" => PullState::Closed,
        _ => return None,
    })
}

fn readiness(request: &Value) -> Readiness {
    if request["autoMergeEnabled"] == true {
        return Readiness::blocked("It's set to be merged by itself once its checks pass.");
    }
    let why = match request["detailedMergeStatus"].as_str() {
        Some("MERGEABLE") => return Readiness::Ready { but: None },
        // It can stay like this for good, as GitLab checks when it has to, and
        // it does before it merges.
        Some("UNCHECKED") => {
            return Readiness::Ready {
                but: Some("GitLab checks it for conflicts once you merge it.".to_owned()),
            };
        }
        None | Some("CHECKING" | "PREPARING" | "APPROVALS_SYNCING") => {
            return Readiness::Checking;
        }
        Some("DRAFT_STATUS") => "It's a draft. Mark it as ready on GitLab first.",
        Some("CONFLICT") => "It conflicts with the branch it goes into.",
        Some("NEED_REBASE") => "It has to be rebased onto the branch it goes into first.",
        Some("CI_MUST_PASS") => "Its pipeline has to pass first.",
        Some("CI_STILL_RUNNING") => "Its pipeline is still running.",
        Some("NOT_APPROVED") => "It needs more approvals first.",
        Some("REQUESTED_CHANGES") => "Someone has asked for changes.",
        Some("DISCUSSIONS_NOT_RESOLVED") => "It has discussions that aren't resolved.",
        Some("BLOCKED_STATUS") => "Another merge request has to be merged first.",
        Some("LOCKED_PATHS" | "LOCKED_LFS_FILES") => "It changes files that someone has locked.",
        _ => "The project's rules don't allow it yet. GitLab says more.",
    };
    Readiness::blocked(why)
}

/// Where to approve a merge request.
pub fn approve_url(project: &Project, number: u64) -> String {
    let path = project.path.replace('/', "%2F");
    format!(
        "https://{}/api/v4/projects/{path}/merge_requests/{number}/approve",
        project.host
    )
}

pub const NOTE: &str = "mutation($input:CreateNoteInput!){createNote(input:$input){errors}}";

pub fn note(id: &str, body: &str) -> Value {
    json!({ "input": { "noteableId": id, "body": body } })
}

pub fn read_note(answer: &Value) -> Result<Result<(), String>, Trouble> {
    let done = &answer["data"]["createNote"];
    if done.is_object() && done["errors"].as_array().is_none_or(Vec::is_empty) {
        return Ok(Ok(()));
    }
    Ok(Err(said(answer, done)?))
}

pub const ACCEPT: &str = "mutation($input:MergeRequestAcceptInput!){\
     mergeRequestAccept(input:$input){errors mergeRequest{state}}}";

/// The variables of [`ACCEPT`]. `delete` is left for GitLab to decide on if
/// it's None.
pub fn accept(path: &str, number: u64, head: &str, squash: bool, delete: Option<bool>) -> Value {
    let mut input = json!({
        "projectPath": path, "iid": number.to_string(), "sha": head, "squash": squash,
    });
    if let Some(delete) = delete {
        input["shouldRemoveSourceBranch"] = json!(delete);
    }
    json!({ "input": input })
}

/// What it is now. GitLab merges after it has answered, so that's most often
/// still open.
pub fn read_accepted(answer: &Value) -> Result<Result<PullState, String>, Trouble> {
    let done = &answer["data"]["mergeRequestAccept"];
    if done.is_object() && done["errors"].as_array().is_none_or(Vec::is_empty) {
        let state = request_state(&done["mergeRequest"]);
        return Ok(Ok(state.unwrap_or(PullState::Merging)));
    }
    Ok(Err(said(answer, done)?))
}

/// Why GitLab didn't make the change that `done` is the answer about.
fn said(answer: &Value, done: &Value) -> Result<String, Trouble> {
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
        let why = "GitLab didn't say how it went";
        return Err(Trouble::Unreachable(why.to_owned()));
    }
    Ok(said.join("\n"))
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
    fn reads_open_issues_and_whose_they_are() {
        let answer = json!({ "data": { "currentUser": { "username": "me" }, "project": {
            "forkedFrom": null, "issuesEnabled": true,
            "issues": { "pageInfo": { "hasNextPage": true }, "nodes": [
                { "iid": "7", "title": "Crash on load", "webUrl": "https://gitlab.com/g/p/-/issues/7",
                  "updatedAt": "2026-12-01T00:00:00Z", "author": { "username": "bo" },
                  "assignees": { "nodes": [{ "username": "me" }] },
                  "labels": { "nodes": [{ "title": "bug" }, { "title": "P1" }] } },
                { "iid": "8", "title": "Docs", "webUrl": "javascript:alert(1)",
                  "assignees": { "nodes": [] }, "labels": { "nodes": [] } }
            ] }
        } } });
        let page = read_issues(&answer).unwrap();
        assert!(page.enabled && page.more);
        assert_eq!(
            page.list.len(),
            1,
            "a link that isn't to a web page is left out"
        );
        let issue = &page.list[0];
        assert_eq!(
            (issue.number, issue.mine, issue.title.as_str()),
            (7, true, "Crash on load")
        );
        assert_eq!(issue.labels, ["bug", "P1"]);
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
