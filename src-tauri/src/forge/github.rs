//! CI results and pull requests from GitHub. Its "status check rollup" already combines the
//! check runs that Actions and apps report with the older commit statuses.

use std::collections::HashMap;
use std::fmt::Write;

use serde_json::{Value, json};

use super::http::Trouble;
use super::issues::{Issue, IssuePage};
use super::pulls::{About, NewPull, PullPage, PullRequest};
use super::review::{Comment, Method, PullDetails, PullState, Readiness, Review, Verdict};
use super::{CiJob, CiState, JobPage, JobState, Kind, Project, text, web_link};

/// How many commits to ask about at once.
pub const BATCH: usize = 100;

pub fn api_url(host: &str) -> String {
    if host == "github.com" {
        "https://api.github.com/graphql".to_owned()
    } else if host.ends_with(".ghe.com") {
        format!("https://api.{host}/graphql")
    } else {
        format!("https://{host}/api/graphql")
    }
}

/// `owner/repo` as the variables both queries take.
pub fn variables(path: &str) -> Value {
    let (owner, name) = path.split_once('/').unwrap_or((path, ""));
    json!({ "owner": owner, "name": name })
}

/// Asks for the overall state of each commit in `ids`, which are full hex ids.
pub fn states_query(ids: &[&str]) -> String {
    let mut query =
        "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){".to_owned();
    for (i, id) in ids.iter().enumerate() {
        let _ = write!(
            query,
            "c{i}:object(oid:\"{id}\"){{...on Commit{{statusCheckRollup{{state}}}}}}"
        );
    }
    query.push_str("}}");
    query
}

/// The states asked for with [`states_query`]. A commit that GitHub doesn't
/// have is one without CI.
pub fn read_states(answer: &Value, ids: &[&str]) -> Result<HashMap<String, CiState>, Trouble> {
    let repository = repository(answer)?;
    let state = |i| rollup_state(&repository[format!("c{i}")]["statusCheckRollup"]);
    Ok(ids
        .iter()
        .enumerate()
        .map(|(i, id)| ((*id).to_owned(), state(i)))
        .collect())
}

/// Asks for what ran on the commit `id`, from `after` the last page on.
pub fn jobs_query(id: &str, after: Option<&str>) -> String {
    // Cursors are made of base64, which this doesn't change.
    let after = after.map_or(String::new(), |c| format!(",after:{}", json!(c)));
    format!(
        "query($owner:String!,$name:String!){{repository(owner:$owner,name:$name){{\
         commit:object(oid:\"{id}\"){{...on Commit{{statusCheckRollup{{state \
         contexts(first:100{after}){{pageInfo{{hasNextPage endCursor}} nodes{{\
         ...on CheckRun{{name status conclusion detailsUrl startedAt completedAt \
         checkSuite{{app{{name}} workflowRun{{event workflow{{name}}}}}}}} \
         ...on StatusContext{{context state targetUrl description createdAt}}\
         }}}}}}}}}}}}}}"
    )
}

pub fn read_jobs(answer: &Value) -> Result<JobPage, Trouble> {
    let rollup = &repository(answer)?["commit"]["statusCheckRollup"];
    let contexts = &rollup["contexts"];
    let nodes = contexts["nodes"].as_array().cloned().unwrap_or_default();
    Ok(JobPage {
        state: rollup_state(rollup),
        jobs: nodes.iter().filter_map(job).collect(),
        next: super::next_page(&contexts["pageInfo"]),
    })
}

/// Asks for the open pull requests, and for what the project was forked from.
pub const PULLS: &str = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){\
     nameWithOwner parent{nameWithOwner} \
     pullRequests(states:OPEN,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){\
     pageInfo{hasNextPage} nodes{number title url isDraft updatedAt headRefName headRefOid \
     baseRefName author{login} headRepository{nameWithOwner}}}}}";

pub fn read_pulls(answer: &Value) -> Result<PullPage, Trouble> {
    let repository = repository(answer)?;
    let path = text(&repository["nameWithOwner"]).unwrap_or_default();
    let pulls = &repository["pullRequests"];
    let nodes = pulls["nodes"].as_array().into_iter().flatten();
    Ok(PullPage {
        parent: text(&repository["parent"]["nameWithOwner"]),
        list: nodes.filter_map(|node| pull(node, &path)).collect(),
        more: pulls["pageInfo"]["hasNextPage"] == true,
        path,
    })
}

/// A pull request into the project at `path`.
fn pull(node: &Value, path: &str) -> Option<PullRequest> {
    let source = text(&node["headRepository"]["nameWithOwner"]);
    Some(PullRequest {
        kind: Kind::GitHub,
        project: String::new(),
        number: node["number"].as_u64()?,
        title: text(&node["title"]).unwrap_or_default(),
        url: web_link(&node["url"])?,
        draft: node["isDraft"] == true,
        // Null for an account that's been deleted.
        author: text(&node["author"]["login"]),
        branch: text(&node["headRefName"])?,
        base: text(&node["baseRefName"])?,
        head: text(&node["headRefOid"]),
        fork: source.as_deref() != Some(path),
        source,
        remote: None,
        updated: text(&node["updatedAt"]).unwrap_or_default(),
    })
}

/// Asks for the open issues, and who's asking.
pub const ISSUES: &str = "query($owner:String!,$name:String!){viewer{login} \
     repository(owner:$owner,name:$name){parent{nameWithOwner} hasIssuesEnabled \
     issues(states:OPEN,first:50,orderBy:{field:UPDATED_AT,direction:DESC}){\
     pageInfo{hasNextPage} nodes{number title url updatedAt author{login} \
     assignees(first:20){nodes{login}} labels(first:5){nodes{name}}}}}}";

pub fn read_issues(answer: &Value) -> Result<IssuePage, Trouble> {
    let repository = repository(answer)?;
    let viewer = text(&answer["data"]["viewer"]["login"]);
    let issues = &repository["issues"];
    let nodes = issues["nodes"].as_array().into_iter().flatten();
    let names = |list: &Value, key: &str| -> Vec<String> {
        let nodes = list["nodes"].as_array().into_iter().flatten();
        nodes.filter_map(|n| text(&n[key])).collect()
    };
    Ok(IssuePage {
        parent: text(&repository["parent"]["nameWithOwner"]),
        enabled: repository["hasIssuesEnabled"] != false,
        list: nodes
            .filter_map(|node| {
                Some(Issue {
                    kind: Kind::GitHub,
                    project: String::new(),
                    number: node["number"].as_u64()?,
                    title: text(&node["title"]).unwrap_or_default(),
                    url: web_link(&node["url"])?,
                    author: text(&node["author"]["login"]),
                    mine: viewer.as_ref().is_some_and(|v| {
                        names(&node["assignees"], "login")
                            .iter()
                            .any(|a| a.eq_ignore_ascii_case(v))
                    }),
                    labels: names(&node["labels"], "name"),
                    updated: text(&node["updatedAt"]).unwrap_or_default(),
                })
            })
            .collect(),
        more: issues["pageInfo"]["hasNextPage"] == true,
    })
}

/// Asks for what making a pull request takes to know.
pub const ABOUT: &str = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){\
     id nameWithOwner defaultBranchRef{name} parent{id nameWithOwner defaultBranchRef{name}}}}";

pub fn read_about(answer: &Value) -> Result<About, Trouble> {
    let missing = || Trouble::Unreachable("GitHub left something out".to_owned());
    about(repository(answer)?).ok_or_else(missing)
}

fn about(repository: &Value) -> Option<About> {
    Some(About {
        id: text(&repository["id"])?,
        path: text(&repository["nameWithOwner"])?,
        default_branch: text(&repository["defaultBranchRef"]["name"]),
        parent: about(&repository["parent"]).map(Box::new),
    })
}

pub const CREATE_PULL: &str = "mutation($input:CreatePullRequestInput!){\
     createPullRequest(input:$input){pullRequest{number title url isDraft updatedAt headRefName \
     headRefOid baseRefName author{login} headRepository{nameWithOwner} \
     baseRepository{nameWithOwner}}}}";

/// The variables of [`CREATE_PULL`], for a pull request from `branch` in
/// `head`, or in `base` itself.
pub fn new_pull(base: &About, head: Option<&About>, branch: &str, new: &NewPull) -> Value {
    let mut input = json!({
        "repositoryId": base.id,
        "baseRefName": new.base,
        "headRefName": branch,
        "title": new.title,
        "body": new.body,
        "draft": new.draft,
    });
    if let Some(head) = head {
        let owner = head.path.split('/').next().unwrap_or_default();
        input["headRefName"] = json!(format!("{owner}:{branch}"));
        // The owner alone won't do when both are the same owner's.
        input["headRepositoryId"] = json!(head.id);
    }
    json!({ "input": input })
}

/// The pull request that was made, or why there's none.
pub fn read_new_pull(answer: &Value) -> Result<Result<PullRequest, String>, Trouble> {
    let node = &answer["data"]["createPullRequest"]["pullRequest"];
    let path = text(&node["baseRepository"]["nameWithOwner"]).unwrap_or_default();
    if let Some(made) = pull(node, &path) {
        return Ok(Ok(made));
    }
    said(answer)
}

/// Asks for all there is to know about one pull request.
pub const PULL: &str = "query($owner:String!,$name:String!,$number:Int!){\
     repository(owner:$owner,name:$name){mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed \
     viewerDefaultMergeMethod deleteBranchOnMerge viewerPermission id defaultBranchRef{name} \
     pullRequest(number:$number){id state body isDraft headRefOid headRefName headRef{id} \
     isCrossRepository baseRefOid baseRefName baseRef{target{oid}} mergeable mergeStateStatus \
     reviewDecision isMergeQueueEnabled viewerDidAuthor \
     latestOpinionatedReviews(first:50){nodes{state author{login}}} \
     comments(last:50){pageInfo{hasPreviousPage} nodes{author{login} body createdAt isMinimized}} \
     reviews(last:50){pageInfo{hasPreviousPage} nodes{author{login} body submittedAt isMinimized}}\
     }}}";

pub fn pull_variables(path: &str, number: u64) -> Value {
    let mut variables = variables(path);
    variables["number"] = json!(number);
    variables
}

pub fn read_pull(answer: &Value) -> Result<PullDetails, Trouble> {
    let repository = repository(answer)?;
    let pull = &repository["pullRequest"];
    let missing = || Trouble::Unreachable("GitHub left something out".to_owned());
    let state = match pull["state"].as_str() {
        Some("OPEN") => PullState::Open,
        Some("MERGED") => PullState::Merged,
        Some("CLOSED") => PullState::Closed,
        _ => return Err(missing()),
    };
    // The branch's own tip, as `baseRefOid` can be from long ago. That's what
    // is wanted once it's merged, when the branch has it all.
    let tip = text(&pull["baseRef"]["target"]["oid"]).filter(|_| state == PullState::Open);
    let mine = pull["viewerDidAuthor"] == true;
    let usual = repository["viewerDefaultMergeMethod"].as_str();
    let mut methods: Vec<(Method, bool)> = [
        (Method::Merge, "MERGE", "mergeCommitAllowed"),
        (Method::Squash, "SQUASH", "squashMergeAllowed"),
        (Method::Rebase, "REBASE", "rebaseMergeAllowed"),
    ]
    .into_iter()
    .filter(|(.., allowed)| repository[allowed] == true)
    .map(|(method, name, _)| (method, usual == Some(name)))
    .collect();
    methods.sort_by_key(|(_, usual)| !usual);

    let can_merge = matches!(
        repository["viewerPermission"].as_str(),
        Some("WRITE" | "MAINTAIN" | "ADMIN")
    );
    // `viewerCanDeleteHeadRef` is of no use: it's false for as long as the
    // pull request is open. GitHub has the last word on a protected branch.
    let deletable = can_merge
        && pull["isCrossRepository"] == false
        && pull["headRef"].is_object()
        && repository["deleteBranchOnMerge"] != true
        && pull["headRefName"] != repository["defaultBranchRef"]["name"];
    let branch = text(&repository["id"])
        .zip(text(&pull["headRefName"]))
        .filter(|_| deletable);

    let nodes = |list: &Value| list["nodes"].as_array().cloned().unwrap_or_default();
    let more = |list: &Value| list["pageInfo"]["hasPreviousPage"] == true;
    let (comments, reviews) = (&pull["comments"], &pull["reviews"]);
    let mut said: Vec<Comment> = nodes(comments)
        .iter()
        .chain(&nodes(reviews))
        .filter(|node| node["isMinimized"] != true)
        .filter_map(|node| {
            Some(Comment {
                author: text(&node["author"]["login"]),
                body: text(&node["body"]).filter(|body| !body.trim().is_empty())?,
                // A review that's still being written hasn't a date.
                at: text(&node["createdAt"]).or_else(|| text(&node["submittedAt"]))?,
            })
        })
        .collect();
    said.sort_by(|a, b| a.at.cmp(&b.at));

    Ok(PullDetails {
        id: text(&pull["id"]).ok_or_else(missing)?,
        base: text(&pull["baseRefName"]).ok_or_else(missing)?,
        state,
        body: text(&pull["body"]).unwrap_or_default(),
        head: text(&pull["headRefOid"]).ok_or_else(missing)?,
        base_id: tip
            .or_else(|| text(&pull["baseRefOid"]))
            .ok_or_else(missing)?,
        reviews: nodes(&pull["latestOpinionatedReviews"])
            .iter()
            .filter_map(|node| {
                let approved = match node["state"].as_str()? {
                    "APPROVED" => true,
                    "CHANGES_REQUESTED" => false,
                    _ => return None,
                };
                let author = text(&node["author"]["login"]);
                Some(Review { author, approved })
            })
            .collect(),
        comments: said,
        more_comments: more(comments) || more(reviews),
        mine,
        can_approve: !mine,
        can_request_changes: !mine,
        can_merge,
        readiness: readiness(pull),
        methods: methods.into_iter().map(|(method, _)| method).collect(),
        delete_branch: branch.is_some().then_some(false),
        branch,
    })
}

fn readiness(pull: &Value) -> Readiness {
    let blocked = Readiness::blocked;
    if pull["isDraft"] == true {
        return blocked("It's a draft. Mark it as ready on GitHub first.");
    }
    if pull["mergeable"] == "CONFLICTING" {
        return blocked("It conflicts with the branch it goes into.");
    }
    if pull["isMergeQueueEnabled"] == true {
        return blocked("This branch is merged into through a queue. Add it to that on GitHub.");
    }
    match pull["mergeStateStatus"].as_str() {
        Some("CLEAN" | "HAS_HOOKS") => Readiness::Ready { but: None },
        Some("UNSTABLE") => Readiness::Ready {
            but: Some("Some of its checks haven't passed.".to_owned()),
        },
        Some("DIRTY") => blocked("It conflicts with the branch it goes into."),
        Some("BEHIND") => {
            blocked("It has to be brought up to date with the branch it goes into first.")
        }
        // An administrator could go ahead anyway, which is better done on
        // purpose, on GitHub.
        Some("BLOCKED") => blocked(match pull["reviewDecision"].as_str() {
            Some("REVIEW_REQUIRED") => "It needs someone's approval first.",
            Some("CHANGES_REQUESTED") => "Someone has asked for changes.",
            _ => "The project's rules don't allow it yet. A check may be missing.",
        }),
        _ => Readiness::Checking,
    }
}

pub const REVIEW: &str = "mutation($input:AddPullRequestReviewInput!){\
     addPullRequestReview(input:$input){clientMutationId pullRequestReview{id}}}";

pub fn review(id: &str, head: &str, verdict: Verdict, body: &str) -> Value {
    let event = match verdict {
        Verdict::Approve => "APPROVE",
        Verdict::RequestChanges => "REQUEST_CHANGES",
        Verdict::Comment => "COMMENT",
    };
    let mut input = json!({ "pullRequestId": id, "commitOID": head, "event": event });
    if !body.is_empty() {
        input["body"] = json!(body);
    }
    json!({ "input": input })
}

pub const MERGE: &str = "mutation($input:MergePullRequestInput!){\
     mergePullRequest(input:$input){pullRequest{state headRef{target{oid}}}}}";

pub fn merge(id: &str, head: &str, method: Method) -> Value {
    let method = match method {
        Method::Merge => "MERGE",
        Method::Squash => "SQUASH",
        Method::Rebase => "REBASE",
    };
    json!({ "input": { "pullRequestId": id, "expectedHeadOid": head, "mergeMethod": method } })
}

/// The tip of the branch that was merged, if it's still there.
pub fn read_merged(answer: &Value) -> Result<Result<Option<String>, String>, Trouble> {
    let done = read_done(answer, "mergePullRequest")?;
    let branch = &answer["data"]["mergePullRequest"]["pullRequest"]["headRef"];
    Ok(done.map(|()| text(&branch["target"]["oid"])))
}

/// Asks for open pull requests that go into a branch, or come from it.
pub const BRANCH_USES: &str = "query($owner:String!,$name:String!,$branch:String!){\
     repository(owner:$owner,name:$name){\
     into:pullRequests(states:OPEN,baseRefName:$branch,first:1){totalCount} \
     from:pullRequests(states:OPEN,headRefName:$branch,first:50){nodes{isCrossRepository}}}}";

pub fn branch_variables(path: &str, branch: &str) -> Value {
    let mut variables = variables(path);
    variables["branch"] = json!(branch);
    variables
}

pub fn read_branch_uses(answer: &Value) -> Result<bool, Trouble> {
    let repository = repository(answer)?;
    let from = repository["from"]["nodes"].as_array();
    // A fork's branch can have the same name.
    let from = from.is_none_or(|nodes| nodes.iter().any(|n| n["isCrossRepository"] != true));
    Ok(from || repository["into"]["totalCount"] != 0)
}

pub const UPDATE_REFS: &str =
    "mutation($input:UpdateRefsInput!){updateRefs(input:$input){clientMutationId}}";

/// The variables of [`UPDATE_REFS`] to delete `branch`, unless it has moved
/// off `tip`.
pub fn delete_branch(repository: &str, branch: &str, tip: &str) -> Value {
    let update = json!({
        "name": format!("refs/heads/{branch}"), "beforeOid": tip, "afterOid": "0".repeat(tip.len()),
    });
    json!({ "input": { "repositoryId": repository, "refUpdates": [update] } })
}

/// Whether the change called `name` was made, or why not.
pub fn read_done(answer: &Value, name: &str) -> Result<Result<(), String>, Trouble> {
    if answer["data"][name].is_object() {
        return Ok(Ok(()));
    }
    said(answer)
}

/// Why GitHub didn't make a change.
fn said<T>(answer: &Value) -> Result<Result<T, String>, Trouble> {
    let said: Vec<String> = answer["errors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|error| text(&error["message"]))
        .collect();
    if said.is_empty() {
        let why = "GitHub didn't say how it went";
        return Err(Trouble::Unreachable(why.to_owned()));
    }
    Ok(Err(said.join("\n")))
}

/// The page with GitHub's own form for a pull request.
pub fn new_pull_page(target: &Project, base: &str, source: &Project, branch: &str) -> String {
    let from = if source.is(target) {
        escaped(branch)
    } else {
        format!("{}:{}", source.path.replace('/', ":"), escaped(branch))
    };
    let base = escaped(base);
    format!("https://{target}/compare/{base}...{from}?expand=1")
}

/// A branch's name as part of a URL's path, where its slashes can stay.
fn escaped(branch: &str) -> String {
    let mut out = String::with_capacity(branch.len());
    for byte in branch.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~/".contains(&byte) {
            out.push(char::from(byte));
        } else {
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

fn repository(answer: &Value) -> Result<&Value, Trouble> {
    let repository = &answer["data"]["repository"];
    if repository.is_object() {
        return Ok(repository);
    }
    // Not there, not this account's to see, or behind single sign-on.
    if matches!(
        answer["errors"][0]["type"].as_str(),
        Some("NOT_FOUND" | "FORBIDDEN" | "INSUFFICIENT_SCOPES")
    ) {
        return Err(Trouble::NoAccess);
    }
    Err(Trouble::Unreachable(format!(
        "GitHub couldn't answer: {}",
        answer["errors"][0]["message"].as_str().unwrap_or("no data")
    )))
}

fn rollup_state(rollup: &Value) -> CiState {
    match rollup["state"].as_str() {
        Some("SUCCESS") => CiState::Passed,
        Some("FAILURE" | "ERROR") => CiState::Failed,
        Some("PENDING" | "EXPECTED") => CiState::Pending,
        _ => CiState::None,
    }
}

fn job(node: &Value) -> Option<CiJob> {
    if let Some(name) = node["name"].as_str() {
        let suite = &node["checkSuite"];
        let run = &suite["workflowRun"];
        let workflow = text(&run["workflow"]["name"]);
        let group = match (workflow, text(&run["event"])) {
            // The same jobs often run for both a push and its pull request.
            (Some(workflow), Some(event)) => Some(format!("{workflow} · {event}")),
            (workflow, _) => workflow.or_else(|| text(&suite["app"]["name"])),
        };
        return Some(CiJob {
            name: name.to_owned(),
            project: String::new(),
            group,
            state: check_run_state(node),
            note: None,
            url: web_link(&node["detailsUrl"]),
            started: text(&node["startedAt"]),
            finished: text(&node["completedAt"]),
        });
    }
    Some(CiJob {
        name: node["context"].as_str()?.to_owned(),
        project: String::new(),
        group: None,
        state: match node["state"].as_str() {
            Some("SUCCESS") => JobState::Passed,
            Some("FAILURE" | "ERROR") => JobState::Failed,
            _ => JobState::Running,
        },
        note: text(&node["description"]),
        url: web_link(&node["targetUrl"]),
        // A status says when it was set, which is neither of these.
        started: None,
        finished: None,
    })
}

fn check_run_state(node: &Value) -> JobState {
    match (node["status"].as_str(), node["conclusion"].as_str()) {
        (Some("COMPLETED"), conclusion) => match conclusion {
            Some("SUCCESS") => JobState::Passed,
            Some("SKIPPED" | "NEUTRAL" | "STALE") => JobState::Skipped,
            Some("CANCELLED") => JobState::Cancelled,
            // Timed out, couldn't start, or needs something done.
            _ => JobState::Failed,
        },
        (Some("IN_PROGRESS"), _) => JobState::Running,
        _ => JobState::Waiting,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "e144352d8d602f07c87478e4f38763bbafe12760";
    const B: &str = "0000000000000000000000000000000000000001";

    #[test]
    fn finds_each_hosts_api() {
        assert_eq!(api_url("github.com"), "https://api.github.com/graphql");
        assert_eq!(api_url("acme.ghe.com"), "https://api.acme.ghe.com/graphql");
        assert_eq!(
            api_url("github.corp.example"),
            "https://github.corp.example/api/graphql"
        );
    }

    #[test]
    fn reads_the_state_of_each_commit() {
        let ids = [A, B, A, A, A];
        let query = states_query(&ids);
        assert!(query.contains(&format!("c1:object(oid:\"{B}\")")));

        let answer = json!({ "data": { "repository": {
            "c0": { "statusCheckRollup": { "state": "SUCCESS" } },
            "c1": null,
        } } });
        let states = read_states(&answer, &ids[..2]).unwrap();
        assert_eq!(states[A], CiState::Passed);
        assert_eq!(states[B], CiState::None);

        for (said, expected) in [
            ("FAILURE", CiState::Failed),
            ("ERROR", CiState::Failed),
            ("PENDING", CiState::Pending),
            ("EXPECTED", CiState::Pending),
            ("SOMETHING_NEW", CiState::None),
        ] {
            assert_eq!(rollup_state(&json!({ "state": said })), expected);
        }
        assert_eq!(rollup_state(&Value::Null), CiState::None);
    }

    #[test]
    fn tells_a_hidden_repository_from_a_failure() {
        // As GitHub answers for a repository that isn't there.
        let hidden = json!({
            "data": { "repository": null },
            "errors": [{
                "type": "NOT_FOUND",
                "path": ["repository"],
                "message": "Could not resolve to a Repository with the name 'a/b'."
            }]
        });
        assert_eq!(read_states(&hidden, &[A]), Err(Trouble::NoAccess));
        let broken = json!({ "errors": [{ "message": "Something went wrong" }] });
        assert!(matches!(
            read_states(&broken, &[A]),
            Err(Trouble::Unreachable(_))
        ));
    }

    #[test]
    fn combines_check_runs_and_statuses() {
        // The shape is GitHub's answer for a commit of NachoGit's, with the
        // last two made up after its documentation.
        let answer = json!({ "data": { "repository": { "commit": { "statusCheckRollup": {
            "state": "FAILURE",
            "contexts": {
                "pageInfo": { "hasNextPage": true, "endCursor": "Mg" },
                "nodes": [
                    {
                        "name": "frontend",
                        "status": "COMPLETED",
                        "conclusion": "SUCCESS",
                        "detailsUrl": "https://github.com/nachoturngames/NachoGit/actions/runs/49714963500/job/153144338162",
                        "startedAt": "2026-12-16T04:02:43Z",
                        "completedAt": "2026-12-16T04:03:36Z",
                        "checkSuite": {
                            "app": { "name": "GitHub Actions" },
                            "workflowRun": { "event": "push", "workflow": { "name": "CI" } }
                        }
                    },
                    {
                        "name": "review",
                        "status": "IN_PROGRESS",
                        "conclusion": null,
                        "detailsUrl": "javascript:alert(1)",
                        "startedAt": "2026-12-16T04:02:43Z",
                        "completedAt": null,
                        "checkSuite": { "app": { "name": "A Reviewer" }, "workflowRun": null }
                    },
                    {
                        "context": "deploy/preview",
                        "state": "ERROR",
                        "targetUrl": "https://deploy.example/1",
                        "description": "It didn't build",
                        "createdAt": "2026-12-16T04:02:43Z"
                    }
                ]
            }
        } } } } });
        let page = read_jobs(&answer).unwrap();
        assert_eq!(page.state, CiState::Failed);
        assert_eq!(page.next.as_deref(), Some("Mg"));
        let [frontend, review, deploy] = &page.jobs[..] else {
            panic!("{:?}", page.jobs);
        };
        assert_eq!(frontend.group.as_deref(), Some("CI · push"));
        assert_eq!(frontend.state, JobState::Passed);
        assert!(
            frontend
                .url
                .as_ref()
                .unwrap()
                .ends_with("/job/153144338162")
        );
        assert_eq!(review.group.as_deref(), Some("A Reviewer"));
        assert_eq!(review.state, JobState::Running);
        assert_eq!(review.url, None);
        assert_eq!(deploy.state, JobState::Failed);
        assert_eq!(deploy.note.as_deref(), Some("It didn't build"));
    }

    #[test]
    fn reads_open_pull_requests() {
        // The first as GitHub gave it for cli/cli, the rest after its documentation.
        let node = |number: u64, source: Value| {
            json!({
                "number": number,
                "title": "Record automated bug-fix terminal outcomes",
                "url": format!("https://github.com/cli/cli/pull/{number}"),
                "isDraft": number == 2,
                "updatedAt": "2026-12-16T19:19:57Z",
                "headRefName": "outcomes",
                "headRefOid": A,
                "baseRefName": "trunk",
                "author": if number == 2 { Value::Null } else { json!({ "login": "octo" }) },
                "headRepository": source
            })
        };
        let named = |name: &str| json!({ "nameWithOwner": name });
        let answer = json!({ "data": { "repository": {
            "nameWithOwner": "cli/cli",
            "parent": null,
            "pullRequests": {
                "pageInfo": { "hasNextPage": true },
                "nodes": [node(1, named("cli/cli")), node(2, named("octo/cli")), node(3, Value::Null)]
            }
        } } });
        let page = read_pulls(&answer).unwrap();
        assert!(page.more && page.parent.is_none());
        let [own, fork, gone] = &page.list[..] else {
            panic!("{:?}", page.list);
        };
        assert_eq!((own.number, own.fork, own.draft), (1, false, false));
        assert_eq!(own.author.as_deref(), Some("octo"));
        assert_eq!(own.head.as_deref(), Some(A));
        assert_eq!((fork.fork, fork.draft), (true, true));
        assert_eq!(fork.source.as_deref(), Some("octo/cli"));
        assert_eq!((gone.fork, &gone.source), (true, &None));
    }

    #[test]
    fn says_why_a_pull_request_wasnt_made() {
        // As GitHub answered for a branch that isn't there.
        let answer = json!({
            "data": { "createPullRequest": { "pullRequest": null } },
            "errors": [{
                "type": "UNPROCESSABLE",
                "path": ["createPullRequest"],
                "message": "No commits between main and no-such-branch, Head ref must be a branch"
            }]
        });
        let why = read_new_pull(&answer).unwrap().unwrap_err();
        assert!(why.ends_with("Head ref must be a branch"), "{why}");
        assert!(matches!(
            read_new_pull(&json!({ "data": null })),
            Err(Trouble::Unreachable(_))
        ));
    }

    #[test]
    fn links_to_the_form_for_a_pull_request() {
        let at = |path: &str| Project {
            kind: Kind::GitHub,
            host: "github.com".to_owned(),
            path: path.to_owned(),
        };
        let page = |source: &str, branch| new_pull_page(&at("a/b"), "main", &at(source), branch);
        assert_eq!(
            page("A/b", "fix/#1"),
            "https://github.com/a/b/compare/main...fix/%231?expand=1"
        );
        assert_eq!(
            page("me/b", "fix"),
            "https://github.com/a/b/compare/main...me:b:fix?expand=1"
        );
    }

    #[test]
    fn reads_how_a_check_run_ended() {
        let ended =
            |how: &str| check_run_state(&json!({ "status": "COMPLETED", "conclusion": how }));
        assert_eq!(ended("TIMED_OUT"), JobState::Failed);
        assert_eq!(ended("ACTION_REQUIRED"), JobState::Failed);
        assert_eq!(ended("NEUTRAL"), JobState::Skipped);
        assert_eq!(ended("CANCELLED"), JobState::Cancelled);
        assert_eq!(
            check_run_state(&json!({ "status": "QUEUED" })),
            JobState::Waiting
        );
    }
}
