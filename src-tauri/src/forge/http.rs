//! Requests to a forge's GraphQL API, and knowing when to hold off.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use super::accounts::Token;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const TIMEOUT: Duration = Duration::from_secs(30);
/// How long to hold off when told to without being told for how long.
const DEFAULT_WAIT: Duration = Duration::from_secs(60);
/// The most to believe a server that says when to come back.
const MAX_WAIT: Duration = Duration::from_secs(3600);
/// The waits while a host can't be reached: the first, doubling up to the longest.
const FIRST_RETRY: Duration = Duration::from_secs(15);
const LAST_RETRY: Duration = Duration::from_secs(120);

/// A server's answer.
pub struct Reply {
    pub status: u16,
    /// Its headers that say how much more it will answer, named in lower case.
    pub limits: HashMap<String, String>,
    /// Null when it isn't JSON.
    pub body: Value,
}

/// Sends questions to a forge. Tests have one that answers from recordings.
pub trait Transport: Send + Sync {
    /// Sends a GraphQL query. Err says why there's no answer at all.
    fn send(&self, url: &str, token: &Token, query: &Value) -> Result<Reply, String>;
    /// Sends a form, as signing in does, with no account.
    fn post(&self, url: &str, fields: &[(&str, &str)]) -> Result<Reply, String>;
}

/// Why a question went unanswered.
#[derive(Debug, PartialEq, Eq)]
pub enum Trouble {
    /// The host refuses the token.
    Refused,
    /// The account can't see the project, or it isn't there.
    NoAccess,
    /// The host wants to be left alone for a while.
    Wait(Duration),
    /// The host can't be reached, or makes no sense.
    Unreachable(String),
}

#[derive(Default)]
pub struct Web {
    client: OnceLock<Result<reqwest::blocking::Client, String>>,
}

impl Web {
    fn client(&self) -> Result<&reqwest::blocking::Client, String> {
        let made = self.client.get_or_init(|| {
            // Fails if it's already set, by the updater for one.
            #[expect(
                deprecated,
                reason = "the updater uses ring too, and aws-lc needs a C toolchain to build"
            )]
            let _ = rustls::crypto::ring::default_provider().install_default();
            reqwest::blocking::Client::builder()
                .user_agent(concat!("NachoGit/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(CONNECT_TIMEOUT)
                .timeout(TIMEOUT)
                .https_only(true)
                // An API doesn't redirect, and a token is only for its own host.
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| describe(&e))
        });
        made.as_ref().map_err(Clone::clone)
    }
}

impl Transport for Web {
    fn send(&self, url: &str, token: &Token, query: &Value) -> Result<Reply, String> {
        let request = self.client()?.post(url);
        read(request.bearer_auth(token.reveal()).json(query))
    }

    fn post(&self, url: &str, fields: &[(&str, &str)]) -> Result<Reply, String> {
        let request = self.client()?.post(url);
        read(request.header("accept", "application/json").form(fields))
    }
}

fn read(request: reqwest::blocking::RequestBuilder) -> Result<Reply, String> {
    let reply = request.send().map_err(|e| describe(&e))?;
    let status = reply.status().as_u16();
    let limits = reply
        .headers()
        .iter()
        .filter(|(name, _)| name.as_str().contains("ratelimit") || *name == "retry-after")
        .filter_map(|(name, v)| Some((name.as_str().to_owned(), v.to_str().ok()?.to_owned())))
        .collect();
    let text = reply.text().map_err(|e| describe(&e))?;
    Ok(Reply {
        status,
        limits,
        body: serde_json::from_str(&text).unwrap_or_default(),
    })
}

/// An error with what caused it, which is where the useful part is.
fn describe(error: &dyn std::error::Error) -> String {
    let mut text = error.to_string();
    let mut cause = error.source();
    while let Some(e) = cause {
        text = format!("{text}: {e}");
        cause = e.source();
    }
    text
}

/// Asks `url` a GraphQL question and returns the whole answer, which may hold
/// errors about parts of it.
pub fn ask(
    transport: &dyn Transport,
    url: &str,
    token: &Token,
    query: &str,
    variables: Value,
) -> Result<Value, Trouble> {
    let question = json!({ "query": query, "variables": variables });
    let reply = transport
        .send(url, token, &question)
        .map_err(Trouble::Unreachable)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    check(reply, now)
}

/// Sends `body` to `url`, which isn't GraphQL, and returns the status it's
/// answered with, unless that says to come back later or that there's no access.
pub fn tell(
    transport: &dyn Transport,
    url: &str,
    token: &Token,
    body: &Value,
) -> Result<u16, Trouble> {
    let reply = transport
        .send(url, token, body)
        .map_err(Trouble::Unreachable)?;
    let status = reply.status;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    match status {
        403 | 429 => check(reply, now).map(|_| status),
        404 => Err(Trouble::NoAccess),
        // It may have done it all the same.
        500.. => Err(Trouble::Unreachable(format!(
            "the server answered with status {status}"
        ))),
        _ => Ok(status),
    }
}

fn check(reply: Reply, now: Duration) -> Result<Value, Trouble> {
    let Reply {
        status,
        limits,
        body,
    } = reply;
    let said = |text: &str| body.to_string().to_ascii_lowercase().contains(text);
    match status {
        // GitHub says it in the body, with a status of 200.
        200 if body["errors"][0]["type"] == "RATE_LIMITED" => Err(Trouble::Wait(
            wait_for(&limits, now).unwrap_or(DEFAULT_WAIT),
        )),
        200 if body.is_object() => Ok(body),
        401 => Err(Trouble::Refused),
        429 => Err(Trouble::Wait(
            wait_for(&limits, now).unwrap_or(DEFAULT_WAIT),
        )),
        403 => match wait_for(&limits, now) {
            Some(wait) => Err(Trouble::Wait(wait)),
            None if said("rate limit") => Err(Trouble::Wait(DEFAULT_WAIT)),
            None => Err(Trouble::NoAccess),
        },
        _ => Err(Trouble::Unreachable(format!(
            "the server answered with status {status}"
        ))),
    }
}

/// How long until the host will answer again, if its headers say it won't now.
fn wait_for(limits: &HashMap<String, String>, now: Duration) -> Option<Duration> {
    let number = |name: &str| limits.get(name)?.trim().parse::<u64>().ok();
    let wait = if let Some(seconds) = number("retry-after") {
        Duration::from_secs(seconds)
    } else {
        // GitHub's names, then GitLab's.
        ["x-ratelimit", "ratelimit"].iter().find_map(|prefix| {
            let reset = number(&format!("{prefix}-reset"))?;
            (number(&format!("{prefix}-remaining"))? == 0)
                .then(|| Duration::from_secs(reset).saturating_sub(now))
        })?
    };
    // A second to spare, as its clock and ours may differ.
    Some((wait + Duration::from_secs(1)).min(MAX_WAIT))
}

/// Which hosts and projects to leave alone, and until when.
#[derive(Default)]
pub struct Gates(Mutex<HashMap<String, Gate>>);

struct Gate {
    until: Instant,
    /// Tries in a row that got nowhere.
    failures: u32,
}

impl Gates {
    /// How long `who` should still be left alone.
    pub fn closed_for(&self, who: &str, now: Instant) -> Option<Duration> {
        let until = self.lock().get(who)?.until;
        let left = until.checked_duration_since(now)?;
        (!left.is_zero()).then_some(left)
    }

    /// Notes how asking `who` went, and returns how long to leave it alone.
    pub fn note(&self, who: &str, trouble: Option<&Trouble>, now: Instant) -> Option<Duration> {
        let mut gates = self.lock();
        let failures = gates.get(who).map_or(0, |gate| gate.failures);
        let (wait, failures) = match trouble {
            Some(Trouble::Wait(wait)) => (*wait, 0),
            Some(Trouble::Unreachable(_)) => {
                let wait = FIRST_RETRY * 2u32.saturating_pow(failures.min(8));
                (wait.min(LAST_RETRY), failures + 1)
            }
            // It did answer.
            _ => {
                gates.remove(who);
                return None;
            }
        };
        let until = now + wait;
        gates.insert(who.to_owned(), Gate { until, failures });
        Some(wait)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Gate>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: Duration = Duration::from_secs(1_000_000);

    fn trouble(status: u16, limits: &[(&str, &str)], body: Value) -> Trouble {
        let limits = limits
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        let reply = Reply {
            status,
            limits,
            body,
        };
        check(reply, NOW).expect_err("should be trouble")
    }

    fn wait(seconds: u64) -> Trouble {
        Trouble::Wait(Duration::from_secs(seconds))
    }

    #[test]
    fn holds_off_when_the_host_says_to() {
        let github = [
            ("x-ratelimit-remaining", "0"),
            ("x-ratelimit-reset", "1000100"),
        ];
        let gitlab = [("ratelimit-remaining", "0"), ("ratelimit-reset", "1000010")];
        let limited = json!({ "errors": [{ "type": "RATE_LIMITED", "message": "…" }] });
        assert_eq!(trouble(200, &github, limited.clone()), wait(101));
        assert_eq!(trouble(200, &[], limited), wait(60));
        assert_eq!(trouble(429, &gitlab, Value::Null), wait(11));
        assert_eq!(trouble(429, &[], Value::Null), wait(60));
        assert_eq!(
            trouble(403, &[("retry-after", "30")], Value::Null),
            wait(31)
        );
        let secondary = json!({ "message": "You have exceeded a secondary rate limit" });
        assert_eq!(trouble(403, &[], secondary), wait(60));
        // Not for days, whatever it says.
        assert_eq!(
            trouble(429, &[("retry-after", "9999999")], Value::Null),
            wait(3600)
        );
    }

    #[test]
    fn tells_other_trouble_apart() {
        let plenty = [("x-ratelimit-remaining", "4999")];
        assert_eq!(trouble(401, &plenty, Value::Null), Trouble::Refused);
        assert_eq!(trouble(403, &plenty, Value::Null), Trouble::NoAccess);
        assert!(matches!(
            trouble(502, &[], Value::Null),
            Trouble::Unreachable(_)
        ));
        // A sign-in page on a network that wants one, say.
        assert!(matches!(
            trouble(200, &[], Value::Null),
            Trouble::Unreachable(_)
        ));
    }

    #[test]
    fn waits_longer_each_time_a_host_cant_be_reached() {
        let gates = Gates::default();
        let start = Instant::now();
        let gone = Trouble::Unreachable("no route".to_owned());
        let waits: Vec<u64> = (0..5)
            .map(|_| gates.note("host", Some(&gone), start).unwrap().as_secs())
            .collect();
        assert_eq!(waits, [15, 30, 60, 120, 120]);
        let later = start + Duration::from_secs(119);
        assert_eq!(
            gates.closed_for("host", later),
            Some(Duration::from_secs(1))
        );
        assert_eq!(gates.closed_for("other", later), None);
        assert_eq!(
            gates.closed_for("host", later + Duration::from_secs(1)),
            None
        );

        assert_eq!(gates.note("host", None, start), None);
        assert_eq!(gates.closed_for("host", start), None);
        assert_eq!(
            gates.note("host", Some(&gone), start),
            Some(Duration::from_secs(15))
        );
    }
}
