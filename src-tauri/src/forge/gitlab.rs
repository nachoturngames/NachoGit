//! CI results from GitLab, where a commit's state is that of the newest
//! pipeline that ran on it, as GitLab itself shows it.

use std::collections::HashMap;
use std::fmt::Write;

use serde_json::{Value, json};

use super::http::Trouble;
use super::{CiJob, CiState, JobPage, JobState, text, web_link};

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
        Some(path) if path.starts_with('/') => Some(format!("https://{host}{path}")),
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
