//! CI results from GitHub. Its "status check rollup" already combines the
//! check runs that Actions and apps report with the older commit statuses.

use std::collections::HashMap;
use std::fmt::Write;

use serde_json::{Value, json};

use super::http::Trouble;
use super::{CiJob, CiState, JobPage, JobState, text, web_link};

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
