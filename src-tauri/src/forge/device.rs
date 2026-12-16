//! Signing in with a code: NachoGit shows a short one, and the user types it
//! in on the forge's own page. This is OAuth's device flow, which needs no
//! client secret and no server of NachoGit's.

use std::time::{Duration, Instant};

use serde::Serialize;

use super::accounts::Token;
use super::http::Transport;
use super::own::{App, Grant};

/// Where GitHub gives out codes, and the page to type them in on.
const CODE_URL: &str = "https://github.com/login/device/code";
const PAGE: &str = "https://github.com/login/device";
/// Reading a private repository's CI takes this. GitHub has nothing
/// narrower for an OAuth app.
const SCOPE: &str = "repo";
/// How much longer to wait between questions when told to slow down.
const SLOWER: Duration = Duration::from_secs(5);

/// A sign-in waiting for the user.
pub struct Request {
    /// What to ask for the token with. As good as the token once the user
    /// has approved, so it stays on this side.
    device_code: Token,
    interval: Duration,
    expires: Duration,
    pub prompt: Prompt,
}

/// What the user needs to approve a sign-in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    /// The code to type in, if it takes one.
    pub code: Option<String>,
    /// The page to do it on.
    pub url: String,
}

/// How waiting for the user ended. [`super::browser`] has the same ends.
pub enum Answer {
    Granted(Grant),
    Denied,
    /// It took too long.
    Expired,
    /// It was called off here.
    Cancelled,
}

/// Asks for a code to show. Err says why there's none.
pub fn start(web: &dyn Transport, app: &App) -> Result<Request, String> {
    let fields = [("client_id", app.client_id), ("scope", SCOPE)];
    let reply = web.post(CODE_URL, &fields)?;
    let body = &reply.body;
    let read = || {
        let seconds = |key: &str| body[key].as_u64().map(Duration::from_secs);
        Some(Request {
            device_code: Token::new(body["device_code"].as_str()?)?,
            interval: seconds("interval").unwrap_or(SLOWER),
            expires: seconds("expires_in")?,
            prompt: Prompt {
                code: Some(super::text(&body["user_code"])?),
                url: PAGE.to_owned(),
            },
        })
    };
    read().ok_or_else(|| match body["error"].as_str() {
        Some(code) => format!("{} said {code}", app.host),
        None => format!("{} answered with status {}", app.host, reply.status),
    })
}

/// Waits for the user to approve `request`. `pause` waits for as long as it's
/// told, and returns false if the sign-in is called off meanwhile.
pub fn wait(
    web: &dyn Transport,
    app: &App,
    request: &Request,
    pause: impl Fn(Duration) -> bool,
) -> Result<Answer, String> {
    let fields = [
        ("client_id", app.client_id),
        ("device_code", request.device_code.reveal()),
        ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
    ];
    let deadline = Instant::now() + request.expires;
    let mut interval = request.interval;
    while Instant::now() < deadline {
        if !pause(interval) {
            return Ok(Answer::Cancelled);
        }
        // Without a connection for a moment, the code is still good.
        let Ok(reply) = web.post(app.token_url, &fields) else {
            continue;
        };
        if let Some(grant) = Grant::read(&reply.body) {
            return Ok(Answer::Granted(grant));
        }
        match reply.body["error"].as_str() {
            Some("authorization_pending") | None => {}
            Some("slow_down") => {
                let told = reply.body["interval"].as_u64().map(Duration::from_secs);
                interval = told.unwrap_or_default().max(interval + SLOWER);
            }
            Some("access_denied") => return Ok(Answer::Denied),
            Some("expired_token") => return Ok(Answer::Expired),
            Some(code) => return Err(format!("{} said {code}", app.host)),
        }
    }
    Ok(Answer::Expired)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::forge::own::GITHUB;
    use crate::forge::own::tests::Script;
    use serde_json::{Value, json};
    use std::cell::RefCell;

    fn codes() -> Result<Value, String> {
        Ok(json!({
            "device_code": "made-up-device-code", "user_code": "WDJB-MJHT",
            "verification_uri": "https://elsewhere.example/", "expires_in": 900, "interval": 5,
        }))
    }

    fn error(code: &str) -> Result<Value, String> {
        Ok(json!({ "error": code }))
    }

    /// Signs in with a server that gives `answers` once it has given a code.
    /// Returns how that went and the waits in between, in seconds.
    fn sign_in(
        answers: impl IntoIterator<Item = Result<Value, String>>,
    ) -> (Result<Answer, String>, Vec<u64>) {
        let web = Script::new([codes()].into_iter().chain(answers));
        let request = start(&*web, &GITHUB).unwrap();
        let waits = RefCell::default();
        let answer = wait(&*web, &GITHUB, &request, |time| {
            let mut waits: std::cell::RefMut<'_, Vec<u64>> = waits.borrow_mut();
            waits.push(time.as_secs());
            true
        });
        (answer, waits.into_inner())
    }

    #[test]
    fn shows_the_code_and_not_what_to_ask_with() {
        let web = Script::new([codes()]);
        let request = start(&*web, &GITHUB).unwrap();
        // The page is always GitHub's own, whatever the answer says.
        assert_eq!(
            serde_json::to_value(&request.prompt).unwrap(),
            json!({ "code": "WDJB-MJHT", "url": "https://github.com/login/device" })
        );
        assert_eq!(
            *web.sent.lock().unwrap(),
            [format!(
                "{CODE_URL} client_id={}&scope=repo",
                GITHUB.client_id
            )]
        );
    }

    #[test]
    fn says_why_there_is_no_code() {
        let why = |answer| start(&*Script::new([answer]), &GITHUB).err().unwrap();
        let disabled = why(error("device_flow_disabled"));
        assert_eq!(disabled, "github.com said device_flow_disabled");
        assert_eq!(why(Err("no route".to_owned())), "no route");
        assert_eq!(why(Ok(Value::Null)), "github.com answered with status 200");
    }

    #[test]
    fn waits_for_approval_as_slowly_as_its_told() {
        let (answer, waits) = sign_in([
            error("authorization_pending"),
            error("slow_down"),
            Ok(json!({ "error": "slow_down", "interval": 20 })),
            Err("no route".to_owned()),
            Ok(json!({ "access_token": "made-up", "token_type": "bearer", "scope": "repo" })),
        ]);
        assert!(matches!(answer, Ok(Answer::Granted(g)) if g.access().reveal() == "made-up"));
        assert_eq!(waits, [5, 5, 10, 20, 20]);
    }

    #[test]
    fn knows_when_to_stop_waiting() {
        assert!(matches!(
            sign_in([error("access_denied")]).0,
            Ok(Answer::Denied)
        ));
        assert!(matches!(
            sign_in([error("expired_token")]).0,
            Ok(Answer::Expired)
        ));
        let (answer, _) = sign_in([error("incorrect_device_code")]);
        assert_eq!(
            answer.err().unwrap(),
            "github.com said incorrect_device_code"
        );

        let web = Script::new([codes()]);
        let request = start(&*web, &GITHUB).unwrap();
        let answer = wait(&*web, &GITHUB, &request, |_| false);
        assert!(matches!(answer, Ok(Answer::Cancelled)));
        assert_eq!(web.sent.lock().unwrap().len(), 1);
    }
}
