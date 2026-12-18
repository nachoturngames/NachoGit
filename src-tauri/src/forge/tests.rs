//! The whole way from a repository to its commits' CI, with a made-up account
//! and a made-up server.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::json;

use super::accounts::{Host, Source, Token};
use super::http::Reply;
use super::own::tests::Drawer;
use super::review::{Method, Verdict};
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
        let query = question["query"].as_str().unwrap_or_default();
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
    assert_eq!(with_account.ci_jobs(&plain, &id, None).unwrap(), None);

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
    let jobs = forge.ci_jobs(&dir, &pushed, None).unwrap().unwrap();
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
    assert_eq!(forge.ci_jobs(&dir, &pushed, None).unwrap(), None);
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
    let found = forge.ci_jobs(&dir, &pushed, None).unwrap().unwrap();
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
    let found = forge.ci_jobs(&dir, &pushed, None).unwrap().unwrap();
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
    let found = forge.ci_jobs(&dir, &pushed, None).unwrap().unwrap();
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

/// GitHub's answer with the open pull requests of `path`, each a number, a
/// branch and the project that's in.
fn pulls(path: &str, parent: Option<&str>, list: &[(u64, &str, Option<&str>)]) -> Value {
    let named = |path: &str| json!({ "nameWithOwner": path });
    let nodes: Vec<Value> = list
        .iter()
        .map(|(number, branch, source)| {
            json!({
                "number": number, "title": "Fix it", "isDraft": false,
                "url": format!("https://github.com/{path}/pull/{number}"),
                "updatedAt": format!("2026-01-{number:02}T00:00:00Z"),
                "headRefName": branch, "headRefOid": null, "baseRefName": "main",
                "author": { "login": "octo" }, "headRepository": source.map(named)
            })
        })
        .collect();
    json!({ "data": { "repository": {
        "nameWithOwner": path, "parent": parent.map(named),
        "pullRequests": { "pageInfo": { "hasNextPage": false }, "nodes": nodes }
    } } })
}

#[test]
fn lists_the_pull_requests_of_a_fork_and_where_it_came_from() {
    let (dir, ..) = repo("forge-pulls", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, _, variables| {
        Ok((
            200,
            if variables["owner"] == "me" {
                pulls("me/repo", Some("team/repo"), &[(1, "own", Some("me/repo"))])
            } else {
                let list = [
                    (3, "fix", Some("Me/Repo")),
                    (2, "theirs", Some("grace/repo")),
                    (4, "gone", None),
                ];
                pulls("team/repo", Some("older/repo"), &list)
            },
        ))
    });
    let answer = forge.pull_requests(&dir).unwrap();
    assert_eq!(answer.kind, Some(Kind::GitHub));
    let listed: Vec<_> = answer
        .list
        .iter()
        .map(|p| (p.number, p.project.as_str(), p.fork, p.remote.as_deref()))
        .collect();
    let (mine, team) = ("github.com/me/repo", "github.com/team/repo");
    assert_eq!(
        listed,
        [
            (4, team, true, None),
            (3, team, true, Some("origin")),
            (2, team, true, None),
            (1, mine, false, Some("origin")),
        ]
    );
    // Not the project that the project it came from came from.
    assert_eq!(asked.lock().unwrap().len(), 2);
}

#[test]
fn offers_to_sign_in_to_see_pull_requests() {
    let (dir, ..) = repo("forge-pulls-signed-out", "https://github.com/me/repo");
    let (signed_out, _) = forge(&[], |_, _, _| panic!("nobody to ask"));
    let answer = signed_out.pull_requests(&dir).unwrap();
    assert_eq!((answer.kind, answer.sign_in), (None, Some(Offer::GitHub)));

    let (offline, _) = forge(GITHUB, |_, _, _| Err("no route to host".to_owned()));
    let answer = offline.pull_requests(&dir).unwrap();
    assert_eq!(answer.kind, Some(Kind::GitHub));
    assert!(answer.sign_in.is_none() && answer.retry_in.is_some());
}

/// GitHub's answer about `me/repo`, a fork of `team/repo`, or about that.
fn about(variables: &Value) -> Value {
    let team = json!({
        "id": "T", "nameWithOwner": "team/repo", "defaultBranchRef": { "name": "trunk" }
    });
    let mut mine = json!({
        "id": "M", "nameWithOwner": "me/repo", "defaultBranchRef": { "name": "main" }
    });
    mine["parent"] = team.clone();
    let repository = if variables["owner"] == "me" {
        mine
    } else {
        team
    };
    json!({ "data": { "repository": repository } })
}

/// [`repo`], with a branch `fix-the-crash` that isn't pushed yet, though it
/// can be.
fn with_branch(name: &str) -> PathBuf {
    let (dir, pushed, _) = repo(name, "git@github.com:me/repo.git");
    let server = dir.with_file_name(
        dir.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .replace(&format!("-{name}-"), &format!("-{name}-remote-")),
    );
    let server = server.to_str().unwrap();
    git(&dir, &["remote", "set-url", "--push", "origin", server]);
    git(&dir, &["switch", "-q", "-c", "fix-the-crash", &pushed]);
    commit(&dir, "b.txt", "b", "Fix the crash\n\nIt was the cat.", 3);
    dir
}

#[test]
fn drafts_a_pull_request_from_the_commits() {
    let dir = with_branch("forge-draft");
    let (forge, _) = forge(GITHUB, |_, _, variables| Ok((200, about(variables))));
    let draft = |dir: &Path| {
        let draft = forge.pull_draft(dir, "fix-the-crash").unwrap();
        serde_json::to_value(draft).unwrap()
    };
    let one = draft(&dir);
    assert_eq!(one["title"], "Fix the crash");
    assert_eq!(one["body"], "It was the cat.");
    assert_eq!(
        one["push"],
        json!({ "remote": "origin", "commits": 1, "isNew": true })
    );
    assert_eq!(
        one["targets"],
        json!([
            {
                "project": "github.com/team/repo", "bases": ["trunk"], "base": "trunk",
                "from": null, "browserOnly": false
            },
            {
                "project": "github.com/me/repo", "bases": ["main"], "base": "main",
                "from": "fix-the-crash", "browserOnly": false
            },
        ])
    );

    git(&dir, &["push", "-q", "-u", "origin", "fix-the-crash"]);
    assert_eq!(draft(&dir)["push"], Value::Null);
    std::fs::create_dir(dir.join(".github")).unwrap();
    commit(
        &dir,
        ".github/PULL_REQUEST_TEMPLATE.md",
        "## What\r\n",
        "Add it",
        4,
    );
    let two = draft(&dir);
    assert_eq!(two["title"], "Fix the crash");
    assert_eq!(two["body"], "## What");
    assert_eq!(
        two["push"],
        json!({ "remote": "origin", "commits": 1, "isNew": false })
    );
}

#[test]
fn pushes_a_branch_and_makes_a_pull_request() {
    let dir = with_branch("forge-create");
    let (forge, _) = forge(GITHUB, |_, query, variables| {
        if !query.starts_with("mutation") {
            return Ok((200, about(variables)));
        }
        let input = &variables["input"];
        assert_eq!(input["repositoryId"], "T");
        assert_eq!(input["headRepositoryId"], "M");
        assert_eq!(input["headRefName"], "me:fix-the-crash");
        assert_eq!(input["title"], "Fix it");
        let mut made = pulls("team/repo", None, &[(7, "fix-the-crash", Some("me/repo"))]);
        let mut made = made["data"]["repository"]["pullRequests"]["nodes"][0].take();
        made["baseRepository"] = json!({ "nameWithOwner": "team/repo" });
        Ok((
            200,
            json!({ "data": { "createPullRequest": { "pullRequest": made } } }),
        ))
    });
    let mut new = NewPull::for_test("Fix it", "trunk");
    new.target = "github.com/team/repo".to_owned();
    let made = forge.create_pull(&dir, "fix-the-crash", &new).unwrap();
    assert_eq!(
        (made.number, made.project.as_str()),
        (7, "github.com/team/repo")
    );
    assert_eq!(made.remote.as_deref(), Some("origin"));
    assert_eq!(
        git(&dir, &["rev-parse", "origin/fix-the-crash"]),
        git(&dir, &["rev-parse", "HEAD"])
    );
    let page = forge
        .pull_page(&dir, "fix-the-crash", "github.com/team/repo", "trunk")
        .unwrap();
    assert_eq!(
        page,
        "https://github.com/team/repo/compare/trunk...me:repo:fix-the-crash?expand=1"
    );

    new.target = "evil.example/team/repo".to_owned();
    assert!(forge.create_pull(&dir, "fix-the-crash", &new).is_err());
}

#[test]
fn wont_make_one_with_commits_that_arent_here() {
    let dir = with_branch("forge-behind");
    git(&dir, &["push", "-q", "-u", "origin", "fix-the-crash"]);
    git(&dir, &["reset", "-q", "--hard", "HEAD~"]);
    let (forge, _) = forge(GITHUB, |_, query, variables| {
        assert!(!query.starts_with("mutation"));
        Ok((200, about(variables)))
    });
    let err = forge.pull_draft(&dir, "fix-the-crash").unwrap_err();
    assert!(err.to_string().contains("has a commit on origin"), "{err}");
    let new = NewPull::for_test("Fix it", "main");
    assert!(forge.create_pull(&dir, "fix-the-crash", &new).is_err());
}

#[test]
fn goes_by_where_a_remote_pushes_to() {
    let dir = with_branch("forge-push-url");
    git(
        &dir,
        &[
            "remote",
            "set-url",
            "origin",
            "git@github.com:team/repo.git",
        ],
    );
    let mine = "git@github.com:me/repo.git";
    git(&dir, &["remote", "set-url", "--push", "origin", mine]);
    let (forge, _) = forge(GITHUB, |_, _, variables| Ok((200, about(variables))));
    let draft = forge.pull_draft(&dir, "fix-the-crash").unwrap();
    let draft = serde_json::to_value(draft).unwrap();
    assert_eq!(draft["targets"][0]["project"], "github.com/team/repo");
    assert_eq!(draft["targets"][1]["project"], "github.com/me/repo");
    assert_eq!(draft["targets"][1]["from"], "fix-the-crash");
}

#[test]
fn says_why_there_is_no_pull_request() {
    let dir = with_branch("forge-create-fails");
    let new = NewPull::for_test("Fix it", "main");
    let (refusing, _) = forge(GITHUB, |_, query, variables| {
        let no = json!({
            "data": { "createPullRequest": { "pullRequest": null } },
            "errors": [{ "type": "UNPROCESSABLE", "message": "A pull request already exists" }]
        });
        let asks = query.starts_with("mutation");
        Ok((200, if asks { no } else { about(variables) }))
    });
    let why = |forge: &Forge| {
        let err = forge.create_pull(&dir, "fix-the-crash", &new);
        format!("{:#}", err.unwrap_err())
    };
    assert_eq!(
        why(&refusing),
        "The branch was pushed. github.com says: A pull request already exists"
    );
    // It isn't asked twice, as the first may have been enough.
    let (silent, asked) = forge(GITHUB, |_, query, variables| {
        if query.starts_with("mutation") {
            return Err("timed out".to_owned());
        }
        Ok((200, about(variables)))
    });
    assert!(why(&silent).contains("may have gone through"));
    let asked = asked.lock().unwrap();
    let changes = asked.iter().filter(|q| q.contains("mutation"));
    assert_eq!(changes.count(), 1);
}

#[test]
fn checks_out_a_merge_request_of_a_gitlab_under_a_path() {
    // Only the fork is a remote, not the project the request is in.
    let root = "https://example.com/gitlab";
    let (dir, ..) = repo("forge-under", &format!("{root}/me/repo.git"));
    let server = bare_remote("forge-under-team");
    let grace = clone_of(&server, "forge-under-grace");
    commit(&grace, "c.txt", "c", "theirs", 5);
    let push = ["push", "-q", "origin", "HEAD:fix"];
    git(&grace, &push);
    git(
        &grace,
        &["push", "-q", "origin", "HEAD:refs/merge-requests/2/head"],
    );
    let key = format!("url.{}.insteadOf", server.to_str().unwrap());
    for owner in ["team", "grace"] {
        let url = format!("{root}/{owner}/repo.git");
        git(&dir, &["config", "--add", &key, &url]);
    }
    let hosts = &[(Kind::GitLab, "example.com/gitlab")];
    let (forge, _) = forge(hosts, |_, _, _| unreachable!("there's nothing to ask"));
    let pull = |source: Option<&str>| {
        serde_json::from_value(json!({
            "kind": "gitlab", "project": "example.com/gitlab/team/repo", "number": 2,
            "title": "Fix it", "url": "", "draft": false, "author": "grace",
            "branch": "fix", "base": "main", "head": null, "source": source,
            "fork": true, "remote": null, "updated": ""
        }))
        .unwrap()
    };
    // Its fork is gone.
    let done = forge.checkout_pull(&dir, &pull(None)).unwrap();
    assert_eq!(done.updated.branch, "fix");
    assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "theirs");
    git(&dir, &["switch", "-q", "-"]);
    let done = forge
        .checkout_pull(&dir, &pull(Some("grace/repo")))
        .unwrap();
    assert_eq!(done.added.as_deref(), Some("grace"));
    assert_eq!(
        git(&dir, &["config", "remote.grace.url"]),
        format!("{root}/grace/repo.git")
    );
}

#[test]
fn checks_out_a_pull_request_from_a_fork() {
    let (dir, ..) = repo("forge-checkout", "git@github.com:team/repo.git");
    let fork = bare_remote("forge-checkout-fork");
    let grace = clone_of(&fork, "forge-checkout-grace");
    commit(&grace, "c.txt", "c", "theirs", 5);
    git(&grace, &["push", "-q", "origin", "HEAD:fix"]);
    // Stands in for GitHub.
    let key = format!("url.{}.insteadOf", fork.to_str().unwrap());
    git(&dir, &["config", &key, "git@github.com:grace/repo.git"]);
    let (forge, _) = forge(GITHUB, |_, _, _| {
        Ok((
            200,
            pulls("team/repo", None, &[(2, "fix", Some("grace/repo"))]),
        ))
    });
    let pull = forge.pull_requests(&dir).unwrap().list.remove(0);
    let done = forge.checkout_pull(&dir, &pull).unwrap();
    assert_eq!(done.added.as_deref(), Some("grace"));
    assert_eq!(git(&dir, &["log", "-1", "--format=%s"]), "theirs");
    assert_eq!(
        git(&dir, &["config", "remote.grace.url"]),
        "git@github.com:grace/repo.git"
    );
}

/// The pull request `number` of `project`, as listed.
fn listed(kind: Kind, project: &str, number: u64) -> PullRequest {
    PullRequest {
        kind,
        project: project.to_owned(),
        number,
        title: "Fix it".to_owned(),
        url: format!("https://{project}/{number}"),
        draft: false,
        author: Some("octo".to_owned()),
        branch: "fix".to_owned(),
        base: "main".to_owned(),
        head: None,
        source: None,
        fork: true,
        remote: None,
        updated: String::new(),
    }
}

const HEAD: &str = "e144352d8d602f07c87478e4f38763bbafe12760";
const BASE: &str = "0000000000000000000000000000000000000001";

/// GitHub's answer about one open pull request.
fn one_pull(merge_state: &str) -> Value {
    json!({ "data": { "repository": {
        "mergeCommitAllowed": true, "squashMergeAllowed": true, "rebaseMergeAllowed": false,
        "viewerDefaultMergeMethod": "SQUASH", "deleteBranchOnMerge": false,
        "viewerPermission": "WRITE", "id": "REPO", "defaultBranchRef": { "name": "main" },
        "pullRequest": {
            "id": "PR", "state": "OPEN", "body": "Why", "isDraft": false,
            "headRefOid": HEAD, "baseRefOid": "old", "baseRef": { "target": { "oid": BASE } },
            "mergeable": "MERGEABLE", "mergeStateStatus": merge_state,
            "reviewDecision": "REVIEW_REQUIRED", "isMergeQueueEnabled": false,
            "viewerDidAuthor": false, "viewerCanDeleteHeadRef": false,
            "headRefName": "fix", "headRef": { "id": "REF" }, "isCrossRepository": false,
            "baseRefName": "main",
            "latestOpinionatedReviews": { "nodes": [
                { "state": "APPROVED", "author": { "login": "ana" } },
                { "state": "DISMISSED", "author": { "login": "bo" } }
            ] },
            "comments": { "pageInfo": { "hasPreviousPage": false }, "nodes": [
                { "author": null, "body": "Second", "createdAt": "2026-01-02T00:00:00Z" },
                { "author": null, "body": "Spam", "createdAt": "2026-01-02T00:00:00Z",
                  "isMinimized": true }
            ] },
            "reviews": { "pageInfo": { "hasPreviousPage": true }, "nodes": [
                { "author": { "login": "ana" }, "body": "First",
                  "submittedAt": "2026-01-01T00:00:00Z" },
                { "author": { "login": "ana" }, "body": "",
                  "submittedAt": "2026-01-03T00:00:00Z" }
            ] }
        }
    } } })
}

#[test]
fn reads_all_about_a_pull_request() {
    let (dir, ..) = repo("forge-details", "git@github.com:me/repo.git");
    let pull = listed(Kind::GitHub, "github.com/team/repo", 7);
    let details = |merge_state: &'static str| {
        let (forge, _) = forge(GITHUB, move |_, _, variables| {
            assert_eq!(variables["owner"], "team");
            assert_eq!(variables["number"], 7);
            Ok((200, one_pull(merge_state)))
        });
        serde_json::to_value(forge.pull_details(&dir, &pull).unwrap()).unwrap()
    };
    let ready = details("CLEAN");
    assert_eq!(ready["baseId"], BASE);
    assert_eq!(ready["methods"], json!(["squash", "merge"]));
    assert_eq!(ready["deleteBranch"], false);
    assert_eq!(
        ready["reviews"],
        json!([{ "author": "ana", "approved": true }])
    );
    let said: Vec<&Value> = ready["comments"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| &c["body"])
        .collect();
    assert_eq!(said, ["First", "Second"]);
    assert_eq!(ready["moreComments"], true);
    assert_eq!(ready["readiness"], json!({ "kind": "ready", "but": null }));
    assert_eq!(details("UNKNOWN")["readiness"]["kind"], "checking");
    let why = &details("BLOCKED")["readiness"]["why"];
    assert_eq!(why, "It needs someone's approval first.");
    assert!(details("UNSTABLE")["readiness"]["but"].is_string());
}

#[test]
fn merges_only_what_was_looked_at() {
    let (dir, ..) = repo("forge-merge", "git@github.com:team/repo.git");
    let pull = listed(Kind::GitHub, "github.com/team/repo", 7);
    let merge = |head: &str, delete_branch| MergePull {
        head: head.to_owned(),
        base: "main".to_owned(),
        method: Method::Squash,
        delete_branch,
    };
    // `tip` is where its branch is once it's merged.
    let server = |state: &'static str, tip: &'static str, others: u64| {
        forge(GITHUB, move |_, query, variables| {
            let input = &variables["input"];
            Ok((
                200,
                if query.contains("mergePullRequest") {
                    assert_eq!(input["expectedHeadOid"], HEAD);
                    assert_eq!(input["mergeMethod"], "SQUASH");
                    let branch = json!({ "id": "REF", "target": { "oid": tip } });
                    json!({ "data": { "mergePullRequest": {
                        "pullRequest": { "state": "MERGED", "headRef": branch }
                    } } })
                } else if query.contains("updateRefs") {
                    assert_eq!(input["repositoryId"], "REPO");
                    let update = &input["refUpdates"][0];
                    assert_eq!(update["name"], "refs/heads/fix");
                    assert_eq!(update["beforeOid"], HEAD);
                    assert_eq!(update["afterOid"], "0".repeat(40));
                    json!({ "data": { "updateRefs": { "clientMutationId": null } } })
                } else if query.contains("into:") {
                    assert_eq!(variables["branch"], "fix");
                    json!({ "data": { "repository": {
                        "into": { "totalCount": others },
                        "from": { "nodes": [{ "isCrossRepository": true }] }
                    } } })
                } else {
                    one_pull(state)
                },
            ))
        })
    };
    let count = |asked: &Mutex<Vec<String>>, what: &str| {
        let asked = asked.lock().unwrap();
        asked.iter().filter(|q| q.contains(what)).count()
    };

    let (forge, asked) = server("CLEAN", HEAD, 0);
    let err = forge.merge_pull(&dir, &pull, &merge(BASE, true));
    assert!(err.unwrap_err().to_string().contains("newer commits"));
    assert_eq!(count(&asked, "mutation"), 0);
    let done = forge.merge_pull(&dir, &pull, &merge(HEAD, false)).unwrap();
    assert!(done.done && done.branch_kept.is_none());
    assert_eq!(count(&asked, "updateRefs"), 0);
    let done = forge.merge_pull(&dir, &pull, &merge(HEAD, true)).unwrap();
    assert!(done.branch_kept.is_none());
    assert_eq!(count(&asked, "updateRefs"), 1);

    // Someone pushed to the branch meanwhile, so it isn't deleted.
    let (forge, asked) = server("CLEAN", BASE, 0);
    let done = forge.merge_pull(&dir, &pull, &merge(HEAD, true)).unwrap();
    assert!(done.branch_kept.is_some());
    assert_eq!(count(&asked, "updateRefs"), 0);

    // Deleting it would close one that goes into it.
    let (forge, asked) = server("CLEAN", HEAD, 1);
    let done = forge.merge_pull(&dir, &pull, &merge(HEAD, true)).unwrap();
    assert!(done.branch_kept.unwrap().contains("another pull request"));
    assert_eq!(count(&asked, "updateRefs"), 0);

    // It was pointed at another branch since, or isn't known to be mergeable.
    let mut elsewhere = merge(HEAD, true);
    elsewhere.base = "release".to_owned();
    let err = forge.merge_pull(&dir, &pull, &elsewhere).unwrap_err();
    assert!(err.to_string().contains("goes into main now"), "{err}");
    let (forge, unsure) = server("UNKNOWN", HEAD, 0);
    let err = forge.merge_pull(&dir, &pull, &merge(HEAD, true));
    assert!(err.unwrap_err().to_string().contains("still checking"));
    assert_eq!(count(&asked, "mutation"), 1);
    assert_eq!(count(&unsure, "mutation"), 0);

    // Not around the project's rules, even for an account that could.
    let (forge, asked) = server("BLOCKED", HEAD, 0);
    assert!(forge.merge_pull(&dir, &pull, &merge(HEAD, true)).is_err());
    assert_eq!(count(&asked, "mutation"), 0);
}

#[test]
fn reviews_on_github() {
    let (dir, ..) = repo("forge-review", "git@github.com:team/repo.git");
    let pull = listed(Kind::GitHub, "github.com/team/repo", 7);
    let (forge, _) = forge(GITHUB, |_, query, variables| {
        if !query.starts_with("mutation") {
            return Ok((200, one_pull("CLEAN")));
        }
        let input = &variables["input"];
        assert_eq!(input["pullRequestId"], "PR");
        assert_eq!(input["commitOID"], HEAD);
        let ok = json!({ "data": { "addPullRequestReview": { "clientMutationId": null } } });
        let no = json!({ "data": { "addPullRequestReview": null },
            "errors": [{ "message": "Not you" }] });
        Ok((200, if input["event"] == "APPROVE" { ok } else { no }))
    });
    let review = |verdict, head: &str, body: &str| {
        let (head, body) = (head.to_owned(), body.to_owned());
        let new = NewReview {
            head,
            base: "main".to_owned(),
            verdict,
            body,
        };
        forge
            .review_pull(&dir, &pull, &new)
            .map_err(|e| e.to_string())
    };
    assert_eq!(review(Verdict::Approve, HEAD, ""), Ok(()));
    assert!(review(Verdict::Approve, BASE, "").is_err());
    assert!(review(Verdict::Comment, HEAD, " ").is_err());
    let no = review(Verdict::RequestChanges, HEAD, "No").unwrap_err();
    assert_eq!(no, "github.com says: Not you");
}

#[test]
fn approves_and_merges_on_a_gitlab_under_a_path() {
    let (dir, ..) = repo("forge-gl-review", "https://example.com/gitlab/me/repo.git");
    let pull = listed(Kind::GitLab, "example.com/gitlab/team/sub/repo", 9);
    let hosts: &[(Kind, &str)] = &[(Kind::GitLab, "example.com/gitlab")];
    let request = json!({ "data": {
        "currentUser": { "username": "me" },
        "project": { "mergeRequest": {
            "id": "gid://gitlab/MergeRequest/1", "state": "opened", "description": null,
            "targetBranch": "main",
            "diffHeadSha": HEAD, "diffRefs": { "baseSha": BASE },
            "detailedMergeStatus": "MERGEABLE", "squashOnMerge": false, "squashReadOnly": true,
            "forceRemoveSourceBranch": true, "author": { "username": "ana" },
            "userPermissions":
                { "canMerge": true, "canApprove": true, "removeSourceBranch": true },
            "approvedBy": { "nodes": [] }, "notes": { "nodes": [] }
        } }
    } });
    let refuses = Arc::new(Mutex::new(false));
    let refusing = Arc::clone(&refuses);
    let (forge, asked) = forge(hosts, move |url, query, variables| {
        if url.ends_with("/approve") {
            let status = if *refusing.lock().unwrap() { 401 } else { 201 };
            return Ok((status, json!({})));
        }
        Ok((
            200,
            if query.contains("createNote") {
                assert_eq!(variables["input"]["body"], "Nice");
                json!({ "data": { "createNote": { "errors": [] } } })
            } else if query.contains("mergeRequestAccept") {
                let input = &variables["input"];
                assert_eq!((&input["sha"], &input["iid"]), (&json!(HEAD), &json!("9")));
                assert_eq!(input["squash"], false);
                assert_eq!(input["shouldRemoveSourceBranch"], false);
                json!({ "data": { "mergeRequestAccept": {
                    "errors": [], "mergeRequest": { "state": "opened" }
                } } })
            } else {
                request.clone()
            },
        ))
    });
    let details = forge.pull_details(&dir, &pull).unwrap();
    assert_eq!(details.methods, [Method::Merge]);
    assert_eq!(details.delete_branch, Some(true));
    assert!(!details.mine && details.can_approve);

    let approve = NewReview {
        head: HEAD.to_owned(),
        base: "main".to_owned(),
        verdict: Verdict::Approve,
        body: "Nice".to_owned(),
    };
    forge.review_pull(&dir, &pull, &approve).unwrap();
    let to =
        "https://example.com/gitlab/api/v4/projects/team%2Fsub%2Frepo/merge_requests/9/approve";
    assert!(asked.lock().unwrap().iter().any(|q| q.starts_with(to)));
    *refuses.lock().unwrap() = true;
    let no = forge.review_pull(&dir, &pull, &approve).unwrap_err();
    assert!(no.to_string().contains("can't approve it"), "{no}");

    let merge = MergePull {
        head: HEAD.to_owned(),
        base: "main".to_owned(),
        method: Method::Merge,
        delete_branch: false,
    };
    // Accepted, and merged a moment later.
    assert!(!forge.merge_pull(&dir, &pull, &merge).unwrap().done);
}

#[test]
fn asks_only_the_hosts_its_remotes_are_on() {
    let (dir, ..) = repo("forge-elsewhere", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, _, _| panic!("asked"));
    let pull = listed(Kind::GitHub, "evil.example/me/repo", 1);
    assert!(forge.pull_details(&dir, &pull).is_err());
    assert!(asked.lock().unwrap().is_empty());
}

#[test]
fn gets_a_pull_requests_commits_without_a_branch() {
    let url = "https://github.com/team/repo.git";
    let (dir, ..) = repo("forge-fetch-pull", "https://github.com/me/repo.git");
    let server = bare_remote("forge-fetch-pull-server");
    let grace = clone_of(&server, "forge-fetch-pull-grace");
    commit(&grace, "a.txt", "a", "base", 5);
    git(&grace, &["push", "-q", "origin", "HEAD:refs/heads/main"]);
    let base = git(&grace, &["rev-parse", "HEAD"]).trim().to_owned();
    commit(&grace, "b.txt", "b", "theirs", 6);
    git(&grace, &["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
    let head = git(&grace, &["rev-parse", "HEAD"]).trim().to_owned();
    // Stands in for github.com.
    let instead = format!("url.{}.insteadOf", server.display());
    git(&dir, &["config", &instead, url]);

    let (forge, _) = forge(GITHUB, |_, _, _| panic!("only git is asked"));
    let pull = listed(Kind::GitHub, "github.com/team/repo", 7);
    let refs = git(&dir, &["for-each-ref"]);
    forge.fetch_pull(&dir, &pull, &base, &head).unwrap();
    assert_eq!(git(&dir, &["for-each-ref"]), refs);
    let changed = git(&dir, &["diff", "--name-only", &base, &head]);
    assert_eq!(changed.trim(), "b.txt");
    assert!(!dir.join(".git/FETCH_HEAD").exists());
    // It isn't work that was lost here.
    let lost = crate::git::recover::lost(&dir, true, &mut || true).unwrap();
    assert!(lost.commits.iter().all(|c| c.id != head), "{lost:?}");

    // The branch it goes into is gone, as for one merged a while ago.
    commit(&grace, "c.txt", "c", "more", 7);
    git(&grace, &["push", "-q", "origin", "HEAD:refs/pull/8/head"]);
    git(
        &server,
        &["config", "uploadpack.allowAnySHA1InWant", "true"],
    );
    git(&server, &["update-ref", "-d", "refs/heads/main"]);
    let newer = git(&grace, &["rev-parse", "HEAD"]).trim().to_owned();
    let other = listed(Kind::GitHub, "github.com/team/repo", 8);
    forge.fetch_pull(&dir, &other, &base, &newer).unwrap();
    assert!(
        forge
            .fetch_pull(&dir, &pull, "--upload-pack=x", &head)
            .is_err()
    );
}

fn issues(parent: Option<&str>, enabled: bool, list: &[(u64, &[&str])]) -> Value {
    let nodes: Vec<Value> = list
        .iter()
        .map(|(number, assignees)| {
            let assignees: Vec<Value> = assignees.iter().map(|a| json!({ "login": a })).collect();
            json!({
                "number": number, "title": format!("Issue {number}"),
                "url": format!("https://github.com/team/repo/issues/{number}"),
                "updatedAt": format!("2026-01-{number:02}T00:00:00Z"),
                "author": { "login": "octo" },
                "assignees": { "nodes": assignees },
                "labels": { "nodes": [{ "name": "bug" }] }
            })
        })
        .collect();
    json!({ "data": { "viewer": { "login": "Me" }, "repository": {
        "parent": parent.map(|p| json!({ "nameWithOwner": p })),
        "hasIssuesEnabled": enabled,
        "issues": { "pageInfo": { "hasNextPage": false }, "nodes": nodes }
    } } })
}

#[test]
fn lists_issues_from_where_a_fork_without_them_came_from_mine_first() {
    let (dir, ..) = repo("forge-issues", "git@github.com:me/repo.git");
    let (forge, asked) = forge(GITHUB, |_, _, variables| {
        Ok((
            200,
            if variables["owner"] == "me" {
                issues(Some("team/repo"), false, &[])
            } else {
                issues(None, true, &[(1, &["me"]), (5, &[]), (3, &["grace"])])
            },
        ))
    });
    let answer = forge.issues(&dir).unwrap();
    assert_eq!(answer.kind, Some(Kind::GitHub));
    let listed: Vec<_> = answer
        .list
        .iter()
        .map(|i| (i.number, i.mine, i.project.as_str()))
        .collect();
    let team = "github.com/team/repo";
    assert_eq!(
        listed,
        [(1, true, team), (5, false, team), (3, false, team)]
    );
    assert_eq!(answer.list[0].labels, ["bug"]);
    assert_eq!(asked.lock().unwrap().len(), 2);
}

#[test]
fn offers_to_sign_in_to_see_issues() {
    let (dir, ..) = repo("forge-issues-signed-out", "https://github.com/me/repo");
    let (signed_out, _) = forge(&[], |_, _, _| panic!("nobody to ask"));
    let answer = signed_out.issues(&dir).unwrap();
    assert_eq!((answer.kind, answer.sign_in), (None, Some(Offer::GitHub)));
}
