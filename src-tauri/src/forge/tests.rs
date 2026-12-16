//! The whole way from a repository to its commits' CI, with a made-up account
//! and a made-up server.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::json;

use super::accounts::{Host, Source, Token};
use super::http::Reply;
use super::own::tests::Drawer;
use super::*;
use crate::git::test_support::{bare_remote, clone_of, commit, git, temp_repo};

/// An account on every host in `.0`.
struct Someone(&'static [(Kind, &'static str)]);

impl Source for Someone {
    fn hosts(&self) -> Vec<Host> {
        let host = |&(kind, name): &(Kind, &str)| Host {
            kind,
            name: name.to_owned(),
            ssh_name: None,
        };
        self.0.iter().map(host).collect()
    }
    fn token(&self, _: Kind, host: &str) -> Option<Token> {
        Token::new(&format!("made-up-for-{host}"))
    }
}

type Answer = Box<dyn Fn(&str, &str, &Value) -> Result<(u16, Value), String> + Send + Sync>;

/// Answers with `answer`, given the URL, the query and its variables, and
/// keeps the questions.
struct Server {
    answer: Answer,
    asked: Arc<Mutex<Vec<String>>>,
}

impl Transport for Server {
    fn send(&self, url: &str, token: &Token, question: &Value) -> Result<Reply, String> {
        let query = question["query"].as_str().unwrap();
        // A token only ever goes to its own host.
        let host = token.reveal().strip_prefix("made-up-for-").unwrap();
        assert!(url.contains(host), "{url}");
        self.asked.lock().unwrap().push(format!("{url} {query}"));
        let (status, body) = (self.answer)(url, query, &question["variables"])?;
        Ok(Reply {
            status,
            limits: HashMap::new(),
            body,
        })
    }
    fn post(&self, url: &str, fields: &[(&str, &str)]) -> Result<Reply, String> {
        let form = format!("{url} {fields:?}");
        self.asked.lock().unwrap().push(form);
        let (status, body) = (self.answer)(url, "", &Value::Null)?;
        Ok(Reply {
            status,
            limits: HashMap::new(),
            body,
        })
    }
}

const GITHUB: &[(Kind, &str)] = &[(Kind::GitHub, "github.com")];

fn forge(
    hosts: &'static [(Kind, &'static str)],
    answer: impl Fn(&str, &str, &Value) -> Result<(u16, Value), String> + Send + Sync + 'static,
) -> (Forge, Arc<Mutex<Vec<String>>>) {
    let asked = Arc::default();
    let server = Server {
        answer: Box::new(answer),
        asked: Arc::clone(&asked),
    };
    let vault = |_| -> Box<dyn Vault> { Box::new(Drawer::default()) };
    let forge = Forge::new(vault, vec![Box::new(Someone(hosts))], Arc::new(server));
    (forge, asked)
}

/// A clone with a commit that's pushed and one that isn't, whose remote says
/// it's at `url`.
fn repo(name: &str, url: &str) -> (PathBuf, String, String) {
    let remote = bare_remote(&format!("{name}-remote"));
    let dir = clone_of(&remote, name);
    commit(&dir, "a.txt", "a", "pushed", 1);
    git(&dir, &["push", "-u", "origin", "HEAD"]);
    let pushed = git(&dir, &["rev-parse", "HEAD"]).trim().to_owned();
    commit(&dir, "a.txt", "b", "local", 2);
    let local = git(&dir, &["rev-parse", "HEAD"]).trim().to_owned();
    git(&dir, &["remote", "set-url", "origin", url]);
    (dir, pushed, local)
}

fn rollup(state: &str) -> Value {
    json!({ "data": { "repository": { "c0": { "statusCheckRollup": { "state": state } } } } })
}

#[test]
fn asks_only_about_commits_that_were_pushed() {
    let (dir, pushed, local) = repo("forge-pushed", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, _, variables| {
        assert_eq!(*variables, json!({ "owner": "me", "name": "repo" }));
        Ok((200, rollup("SUCCESS")))
    });
    let ids = [local.clone(), pushed.clone(), "\"){evil".to_owned()];
    let answer = forge.ci_states(&dir, &ids).unwrap();
    assert!(answer.available);
    assert_eq!(answer.retry_in, None);
    assert_eq!(
        answer.states,
        HashMap::from([
            (pushed.clone(), CiState::Passed),
            (local.clone(), CiState::Local)
        ])
    );
    let asked = asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    assert!(asked[0].contains(&pushed));
    assert!(!asked[0].contains(&local) && !asked[0].contains("evil"));
}

#[test]
fn stays_quiet_without_a_forge_or_an_account() {
    let never = |_: &str, _: &str, _: &Value| panic!("nobody to ask");
    let plain = temp_repo("forge-plain");
    commit(&plain, "a.txt", "a", "one", 1);
    let id = git(&plain, &["rev-parse", "HEAD"]).trim().to_owned();
    let (with_account, _) = forge(GITHUB, never);
    let ids = [id.clone()];
    assert!(!with_account.ci_states(&plain, &ids).unwrap().available);
    assert_eq!(with_account.ci_jobs(&plain, &id).unwrap(), None);

    let (dir, pushed, _) = repo("forge-signed-out", "https://github.com/me/repo");
    let (signed_out, _) = forge(&[], never);
    assert!(!signed_out.ci_states(&dir, &[pushed]).unwrap().available);
}

#[test]
fn doesnt_know_commits_of_a_repository_never_pushed() {
    let dir = temp_repo("forge-never-pushed");
    commit(&dir, "a.txt", "a", "one", 1);
    git(&dir, &["remote", "add", "origin", "git@github.com:a/b.git"]);
    let id = git(&dir, &["rev-parse", "HEAD"]).trim().to_owned();
    let (forge, asked) = forge(GITHUB, |_, _, _| panic!("nothing to ask"));
    let answer = forge.ci_states(&dir, std::slice::from_ref(&id)).unwrap();
    assert!(answer.available);
    assert_eq!(answer.states[&id], CiState::Local);
    assert!(asked.lock().unwrap().is_empty());
}

#[test]
fn takes_the_worst_of_a_fork_and_where_it_came_from() {
    let (dir, pushed, _) = repo("forge-fork", "git@github.com:me/repo.git");
    git(
        &dir,
        &["remote", "add", "upstream", "git@gitlab.com:team/repo.git"],
    );
    let hosts = &[(Kind::GitHub, "github.com"), (Kind::GitLab, "gitlab.com")];
    let (forge, _) = forge(hosts, |url, _, _| {
        let gitlab = json!({ "data": { "project": {
            "c0": { "nodes": [{ "status": "FAILED" }] }
        } } });
        let on_github = url.contains("github.com");
        Ok((200, if on_github { rollup("SUCCESS") } else { gitlab }))
    });
    let answer = forge
        .ci_states(&dir, std::slice::from_ref(&pushed))
        .unwrap();
    assert_eq!(answer.states[&pushed], CiState::Failed);
}

#[test]
fn leaves_a_host_alone_once_it_cant_be_reached() {
    let (dir, pushed, _) = repo("forge-offline", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, _, _| Err("no route to host".to_owned()));
    let ids = [pushed.clone()];
    for _ in 0..3 {
        let answer = forge.ci_states(&dir, &ids).unwrap();
        assert!(answer.available && answer.states.is_empty());
        assert!(answer.retry_in.is_some_and(|s| (1..=15).contains(&s)));
    }
    let jobs = forge.ci_jobs(&dir, &pushed).unwrap().unwrap();
    assert!(jobs.jobs.is_empty() && jobs.retry_in.is_some());
    assert_eq!(asked.lock().unwrap().len(), 1);
}

#[test]
fn gives_up_quietly_on_a_project_it_cant_see() {
    let (dir, pushed, _) = repo("forge-hidden", "git@github.com:me/repo.git");
    let (forge, _) = forge(GITHUB, |_, _, _| {
        let errors = json!([{ "type": "NOT_FOUND", "message": "…" }]);
        Ok((
            200,
            json!({ "data": { "repository": null }, "errors": errors }),
        ))
    });
    let ids = [pushed.clone()];
    assert_eq!(forge.ci_states(&dir, &ids).unwrap(), CiStates::default());
    assert_eq!(forge.ci_jobs(&dir, &pushed).unwrap(), None);
}

#[test]
fn stops_using_a_token_the_host_refuses() {
    let (dir, pushed, _) = repo("forge-refused", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, _, _| Ok((401, Value::Null)));
    let ids = [pushed];
    for _ in 0..3 {
        assert!(!forge.ci_states(&dir, &ids).unwrap().available);
    }
    assert_eq!(asked.lock().unwrap().len(), 1);
}

#[test]
fn lists_every_page_of_jobs_with_failures_first() {
    let (dir, pushed, _) = repo("forge-jobs", "git@github.com:me/repo.git");
    let (forge, _) = forge(GITHUB, |_, query, _| {
        let second = query.contains("after:\"Mg\"");
        let run = |name: &str, conclusion: &str, started: &str| {
            json!({
                "name": name, "status": "COMPLETED", "conclusion": conclusion,
                "startedAt": started, "checkSuite": { "app": { "name": "App" } }
            })
        };
        let nodes = if second {
            vec![
                run("test", "FAILURE", "2026-01-01T02:00:00Z"),
                run("flaky", "SUCCESS", "2026-01-01T02:00:00Z"),
            ]
        } else {
            vec![
                run("build", "SUCCESS", "2026-01-01T01:00:00Z"),
                run("flaky", "FAILURE", "2026-01-01T01:00:00Z"),
            ]
        };
        Ok((
            200,
            json!({ "data": { "repository": { "commit": { "statusCheckRollup": {
                "state": "FAILURE",
                "contexts": {
                    "pageInfo": { "hasNextPage": !second, "endCursor": "Mg" },
                    "nodes": nodes
                }
            } } } } }),
        ))
    });
    let found = forge.ci_jobs(&dir, &pushed).unwrap().unwrap();
    assert_eq!(found.state, CiState::Failed);
    assert!(!found.more);
    let listed: Vec<_> = found
        .jobs
        .iter()
        .map(|job| (job.name.as_str(), job.state))
        .collect();
    assert_eq!(
        listed,
        [
            ("test", JobState::Failed),
            ("build", JobState::Passed),
            ("flaky", JobState::Passed),
        ]
    );
}

/// What GitHub answers about the commits in `query`: `state` for each.
fn each(query: &str, state: &str) -> Value {
    let count = query.matches(":object(").count();
    let commits = (0..count).map(|i| {
        let rollup = json!({ "statusCheckRollup": { "state": state } });
        (format!("c{i}"), rollup)
    });
    let commits: serde_json::Map<String, Value> = commits.collect();
    json!({ "data": { "repository": commits } })
}

#[test]
fn says_which_commits_a_silent_remote_may_know_more_about() {
    let (dir, pushed, _) = repo("forge-partial", "git@github.com:me/repo.git");
    let upstream = "git@gitlab.com:team/repo.git";
    git(&dir, &["remote", "add", "upstream", upstream]);
    let hosts = &[(Kind::GitHub, "github.com"), (Kind::GitLab, "gitlab.com")];
    let ids = [pushed.clone()];
    for (said, expected) in [("SUCCESS", Some(CiState::Passed)), ("", None)] {
        let (forge, _) = forge(hosts, move |url, query, _| {
            if url.contains("gitlab.com") {
                return Err("no route to host".to_owned());
            }
            Ok((200, each(query, said)))
        });
        let answer = forge.ci_states(&dir, &ids).unwrap();
        assert_eq!(answer.states.get(&pushed).copied(), expected);
        assert!(answer.incomplete.contains(&pushed));
        assert!(answer.retry_in.is_some());
    }
}

#[test]
fn keeps_the_batches_that_were_answered() {
    let (dir, pushed, _) = repo("forge-batches", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, query, _| {
        if query.contains(&"f".repeat(40)) {
            return Ok((429, Value::Null));
        }
        Ok((200, each(query, "SUCCESS")))
    });
    // One more than a batch. Any id will do, as only known local ones are left out.
    let mut ids: Vec<String> = (1..github::BATCH).map(|i| format!("{i:040x}")).collect();
    ids.push(pushed.clone());
    ids.push("f".repeat(40));
    let answer = forge.ci_states(&dir, &ids).unwrap();
    assert_eq!(asked.lock().unwrap().len(), 2);
    assert_eq!(answer.states.len(), github::BATCH);
    assert_eq!(answer.states[&pushed], CiState::Passed);
    assert_eq!(answer.incomplete, HashSet::from(["f".repeat(40)]));
    assert_eq!(answer.retry_in, Some(60));
}

/// GitHub's answer with one page of jobs, all from one app.
fn page(state: &str, jobs: &[(&str, &str, &str)], next: Option<&str>) -> Value {
    let nodes: Vec<Value> = jobs
        .iter()
        .map(|(name, conclusion, started)| {
            json!({
                "name": name, "status": "COMPLETED", "conclusion": conclusion,
                "startedAt": started, "checkSuite": { "app": { "name": "App" } }
            })
        })
        .collect();
    let info = json!({ "hasNextPage": next.is_some(), "endCursor": next });
    json!({ "data": { "repository": { "commit": { "statusCheckRollup": {
        "state": state, "contexts": { "pageInfo": info, "nodes": nodes }
    } } } } })
}

#[test]
fn keeps_the_pages_of_jobs_that_were_read() {
    let (dir, pushed, _) = repo("forge-pages", "git@github.com:me/repo.git");
    let (forge, _) = forge(GITHUB, |_, query, _| {
        if query.contains("after:") {
            return Ok((429, Value::Null));
        }
        let jobs = [("test", "FAILURE", "2026-01-01T01:00:00Z")];
        Ok((200, page("FAILURE", &jobs, Some("Mg"))))
    });
    let found = forge.ci_jobs(&dir, &pushed).unwrap().unwrap();
    assert_eq!(found.state, CiState::Failed);
    assert_eq!(found.jobs.len(), 1);
    assert!(found.more);
    assert_eq!(found.retry_in, Some(60));
}

#[test]
fn doesnt_take_a_forks_job_for_a_rerun_of_the_originals() {
    let (dir, pushed, _) = repo("forge-same-jobs", "git@github.com:me/repo.git");
    let upstream = "git@github.com:team/repo.git";
    git(&dir, &["remote", "add", "upstream", upstream]);
    let (forge, _) = forge(GITHUB, |_, _, variables| {
        let (state, conclusion, started) = if variables["owner"] == "me" {
            ("SUCCESS", "SUCCESS", "2026-01-01T02:00:00Z")
        } else {
            ("FAILURE", "FAILURE", "2026-01-01T01:00:00Z")
        };
        Ok((200, page(state, &[("test", conclusion, started)], None)))
    });
    let found = forge.ci_jobs(&dir, &pushed).unwrap().unwrap();
    let listed: Vec<_> = found
        .jobs
        .iter()
        .map(|job| (job.project.as_str(), job.state))
        .collect();
    assert_eq!(
        listed,
        [
            ("github.com/team/repo", JobState::Failed),
            ("github.com/me/repo", JobState::Passed),
        ]
    );
}

#[test]
fn doesnt_leave_a_whole_host_alone_over_one_project() {
    let (dir, pushed, _) = repo("forge-one-project", "git@github.com:me/repo.git");
    let upstream = "git@github.com:team/repo.git";
    git(&dir, &["remote", "add", "upstream", upstream]);
    let (forge, asked) = forge(GITHUB, |_, query, variables| {
        if variables["owner"] == "me" {
            let errors = json!([{ "message": "Something went wrong" }]);
            return Ok((200, json!({ "errors": errors })));
        }
        Ok((200, each(query, "FAILURE")))
    });
    let ids = [pushed.clone()];
    for asks in [2, 3] {
        let answer = forge.ci_states(&dir, &ids).unwrap();
        assert_eq!(answer.states[&pushed], CiState::Failed);
        assert!(answer.incomplete.contains(&pushed));
        assert!(answer.retry_in.is_some());
        // The one that had trouble isn't asked again yet; the other is.
        assert_eq!(asked.lock().unwrap().len(), asks);
    }
}

#[test]
fn signs_in_to_github_and_out_again() {
    let (dir, pushed, _) = repo("forge-sign-in", "git@github.com:me/repo.git");
    let ids = [pushed.clone()];
    let (forge, asked) = forge(&[], |url, query, _| {
        Ok((
            200,
            match url {
                "https://github.com/login/device/code" => json!({
                    "device_code": "made-up-code", "user_code": "WDJB-MJHT",
                    "expires_in": 900, "interval": 0,
                }),
                "https://github.com/login/oauth/access_token" => json!({
                    "access_token": "made-up-for-github.com", "expires_in": 28800,
                    "refresh_token": "made-up-too",
                }),
                _ if query.contains("viewer") => {
                    json!({ "data": { "viewer": { "login": "octo" } } })
                }
                _ => rollup("SUCCESS"),
            },
        ))
    });
    let before = forge.ci_states(&dir, &ids).unwrap();
    assert_eq!(before.sign_in, Some(Offer::GitHub));
    assert!(!before.available);
    assert!(asked.lock().unwrap().is_empty());
    assert_eq!(forge.account(Kind::GitHub), Account::None);

    // Called off while it was being approved.
    let calls = std::cell::Cell::new(0);
    let late = |_| calls.replace(calls.get() + 1) == 0;
    assert_eq!(
        forge.sign_in(Kind::GitHub, |_| {}, late).unwrap(),
        SignIn::Cancelled
    );
    assert_eq!(forge.account(Kind::GitHub), Account::None);

    let shown = std::cell::RefCell::new(None);
    let show = |prompt| *shown.borrow_mut() = Some(prompt);
    let done = forge.sign_in(Kind::GitHub, show, |_| true).unwrap();
    assert_eq!(done, SignIn::Done { kept: true });
    assert!(shown.borrow().is_some());
    // As the frontend gets it.
    assert_eq!(
        serde_json::to_value(forge.account(Kind::GitHub)).unwrap(),
        json!({
            "kind": "own", "login": "octo",
            "manageUrl": "https://github.com/settings/connections/applications/Ov23liAareqnPNbj8UKn",
        })
    );
    // At once, though there was no account a moment ago.
    let after = forge.ci_states(&dir, &ids).unwrap();
    assert!(after.sign_in.is_none() && after.available);
    assert_eq!(after.states[&pushed], CiState::Passed);

    forge.sign_out(Kind::GitHub).unwrap();
    assert_eq!(forge.account(Kind::GitHub), Account::None);
    let offer = forge.ci_states(&dir, &ids).unwrap().sign_in;
    assert_eq!(offer, Some(Offer::GitHub));
}

#[test]
fn signs_in_to_gitlab_through_the_browser() {
    let (dir, pushed, _) = repo("forge-sign-in-gitlab", "git@gitlab.com:me/repo.git");
    let ids = [pushed.clone()];
    let (forge, asked) = forge(&[], |url, query, _| {
        Ok((
            200,
            match url {
                "https://gitlab.com/oauth/token" => json!({
                    "access_token": "made-up-for-gitlab.com", "expires_in": 7200,
                    "refresh_token": "made-up-too",
                }),
                "https://gitlab.com/oauth/revoke" => json!({}),
                _ if query.contains("currentUser") => {
                    json!({ "data": { "currentUser": { "username": "octo" } } })
                }
                _ => {
                    json!({ "data": { "project": { "c0": { "nodes": [{ "status": "SUCCESS" }] } } } })
                }
            },
        ))
    });
    let offer = |forge: &Forge| forge.ci_states(&dir, &ids).unwrap().sign_in;
    assert_eq!(offer(&forge), Some(Offer::GitLab));

    // A port that's free now, as the real one may not be.
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = free.local_addr().unwrap().port();
    drop(free);
    let show = |prompt: Prompt| {
        assert_eq!(prompt.code, None);
        let state = &browser::tests::link(&prompt)["state"];
        let target = format!("/callback?code=made-up-code&state={state}");
        std::thread::spawn(move || browser::tests::visit(port, &target));
    };
    let pause = |time| {
        std::thread::sleep(time);
        true
    };
    let done = forge.sign_in_on(port, Kind::GitLab, show, pause).unwrap();
    assert_eq!(done, SignIn::Done { kept: true });
    assert_eq!(
        serde_json::to_value(forge.account(Kind::GitLab)).unwrap(),
        json!({
            "kind": "own", "login": "octo",
            "manageUrl": "https://gitlab.com/-/user_settings/applications",
        })
    );
    // One has nothing to do with the other.
    assert_eq!(forge.account(Kind::GitHub), Account::None);
    let after = forge.ci_states(&dir, &ids).unwrap();
    assert_eq!(after.states[&pushed], CiState::Passed);
    assert_eq!(after.sign_in, None);

    forge.sign_out(Kind::GitLab).unwrap();
    assert!(asked.lock().unwrap().last().unwrap().contains("revoke"));
    assert_eq!(offer(&forge), Some(Offer::GitLab));
}

#[test]
fn asks_a_gitlab_of_ones_own_with_the_token_for_it() {
    let (dir, pushed, _) = repo("forge-own-gitlab", "git@ssh.code.example:team/repo.git");
    let ids = [pushed.clone()];
    let works = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let still = Arc::clone(&works);
    let (forge, _) = forge(&[], move |url, query, _| {
        assert_eq!(url, "https://code.example/api/graphql");
        if !still.load(std::sync::atomic::Ordering::Relaxed) {
            return Ok((401, Value::Null));
        }
        Ok((
            200,
            json!({ "data": if query.contains("currentUser") {
            json!({
                "currentUser": { "username": "octo" },
                "projects": { "nodes": [{ "sshUrlToRepo": "git@ssh.code.example:a/b.git" }] },
            })
        } else {
            json!({ "project": { "c0": { "nodes": [{ "status": "FAILED" }] } } })
        } }),
        ))
    });
    // There's no telling that this is a GitLab.
    assert_eq!(forge.ci_states(&dir, &ids).unwrap(), CiStates::default());
    forge
        .add_gitlab_host("code.example", "made-up-for-code.example")
        .unwrap();
    let answer = forge.ci_states(&dir, &ids).unwrap();
    assert_eq!(answer.states[&pushed], CiState::Failed);

    works.store(false, std::sync::atomic::Ordering::Relaxed);
    let _ = forge.ci_states(&dir, &ids).unwrap();
    let answer = forge.ci_states(&dir, &ids).unwrap();
    assert_eq!(answer.sign_in, Some(Offer::Token));
    forge.remove_gitlab_host("code.example").unwrap();
    assert!(forge.gitlab_hosts().is_empty());
}

#[test]
fn offers_to_sign_in_only_where_it_would_help() {
    let (dir, pushed, _) = repo("forge-no-offer", "https://elsewhere.example/me/repo.git");
    let (nobody, _) = forge(&[], |_, _, _| unreachable!());
    let ids = [pushed];
    assert_eq!(nobody.ci_states(&dir, &ids).unwrap(), CiStates::default());
    git(
        &dir,
        &["remote", "set-url", "origin", "https://github.com/me/repo"],
    );
    let offer = nobody.ci_states(&dir, &ids).unwrap().sign_in;
    assert_eq!(offer, Some(Offer::GitHub));
    let (gh, _) = forge(GITHUB, |_, _, _| Ok((200, rollup("SUCCESS"))));
    assert_eq!(gh.ci_states(&dir, &ids).unwrap().sign_in, None);
    assert_eq!(gh.account(Kind::GitHub), Account::Tool);
}
