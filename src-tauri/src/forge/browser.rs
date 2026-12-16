//! Signing in through the browser: the user approves NachoGit on the forge's
//! own page, which then sends the browser back to a port NachoGit listens on
//! with a code to get the tokens with. This is OAuth's authorization code
//! flow with PKCE, where a secret made up for each sign-in stands in for a
//! client secret, so the code is of no use to anyone else.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::prelude::BASE64_URL_SAFE_NO_PAD;
use ring::digest::{SHA256, digest};
use ring::rand::{SecureRandom, SystemRandom};
use tauri::Url;

use super::accounts::Token;
use super::device::{Answer, Prompt};
use super::http::Transport;
use super::own::{App, Grant};

/// Where GitLab asks the user to approve NachoGit.
const AUTHORIZE_URL: &str = "https://gitlab.com/oauth/authorize";
/// What NachoGit may do once approved: the one thing it's registered for.
const SCOPE: &str = "api";
/// The port in the redirect of [`super::own::GITLAB`], which is registered
/// with GitLab and so can't be another.
pub const PORT: u16 = 47823;
/// How long to wait for the user to approve.
const PATIENCE: Duration = Duration::from_secs(600);
/// How long to wait for the port, which a sign-in called off just now may
/// still have.
const PORT_WAIT: Duration = Duration::from_secs(1);
/// How often to look whether the browser is here.
const LOOK: Duration = Duration::from_millis(50);
/// How long a browser gets to say what it wants, and how much it may say.
const REQUEST_TIME: Duration = Duration::from_secs(2);
const REQUEST_SIZE: usize = 16 * 1024;

/// A sign-in waiting for the user. The port is open for as long as it lives.
pub struct Request {
    listener: TcpListener,
    /// Comes back with the code, which shows that it's for this sign-in.
    state: String,
    /// Proves that whoever has the code also asked for it.
    verifier: Token,
    pub prompt: Prompt,
}

/// Starts listening on `port`, on this computer only. Err says why it can't.
pub fn start(app: &App, port: u16) -> Result<Request, String> {
    let listener = listen(port)?;
    let state = random()?;
    let verifier = random()?;
    let challenge = BASE64_URL_SAFE_NO_PAD.encode(digest(&SHA256, verifier.as_bytes()));
    let url = Url::parse_with_params(
        AUTHORIZE_URL,
        [
            ("client_id", app.client_id),
            ("redirect_uri", app.redirect.unwrap_or_default()),
            ("response_type", "code"),
            ("scope", SCOPE),
            ("state", &state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ],
    );
    Ok(Request {
        listener,
        state,
        verifier: Token::new(&verifier).ok_or("no random numbers")?,
        prompt: Prompt {
            code: None,
            url: url.map_err(|e| e.to_string())?.into(),
        },
    })
}

fn listen(port: u16) -> Result<TcpListener, String> {
    let deadline = Instant::now() + PORT_WAIT;
    loop {
        let opened = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).and_then(|listener| {
            listener.set_nonblocking(true)?;
            Ok(listener)
        });
        match opened {
            Ok(listener) => return Ok(listener),
            Err(e) if e.kind() == ErrorKind::AddrInUse && Instant::now() < deadline => {
                std::thread::sleep(LOOK);
            }
            Err(e) if e.kind() == ErrorKind::AddrInUse => {
                return Err(format!(
                    "another program is using port {port}, where GitLab sends the answer. \
                     Quit that program, or finish the sign-in in the other NachoGit, and try again."
                ));
            }
            Err(e) => {
                return Err(format!(
                    "port {port}, where GitLab sends the answer, can't be used: {e}"
                ));
            }
        }
    }
}

/// 256 random bits, as text that can go in a URL.
fn random() -> Result<String, String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "no random numbers")?;
    Ok(BASE64_URL_SAFE_NO_PAD.encode(bytes))
}

/// Waits for the browser to come back with the user's answer. `pause` waits
/// for as long as it's told, and returns false if the sign-in is called off
/// meanwhile.
pub fn wait(
    web: &dyn Transport,
    app: &App,
    request: Request,
    pause: impl Fn(Duration) -> bool,
) -> Result<Answer, String> {
    let deadline = Instant::now() + PATIENCE;
    let code = loop {
        if Instant::now() > deadline {
            return Ok(Answer::Expired);
        }
        if !pause(LOOK) {
            return Ok(Answer::Cancelled);
        }
        let Ok((stream, _)) = request.listener.accept() else {
            continue;
        };
        // Anything on this computer can connect, and any web page can send
        // the browser here. Only the right `state` counts for something.
        match receive(stream, &request.state) {
            Some(Return::Code(code)) => break code,
            Some(Return::Error(code)) if code == "access_denied" => return Ok(Answer::Denied),
            Some(Return::Error(code)) => return Err(format!("{} said {code}", app.host)),
            None => {}
        }
    };
    let Request {
        listener, verifier, ..
    } = request;
    drop(listener);
    // It may have been called off while the browser was talking.
    if !pause(Duration::ZERO) {
        return Ok(Answer::Cancelled);
    }
    let fields = [
        ("client_id", app.client_id),
        ("grant_type", "authorization_code"),
        ("code", code.reveal()),
        ("redirect_uri", app.redirect.unwrap_or_default()),
        ("code_verifier", verifier.reveal()),
    ];
    let reply = web.post(app.token_url, &fields)?;
    Grant::read(&reply.body)
        .map(Answer::Granted)
        .ok_or_else(|| match reply.body["error"].as_str() {
            Some(code) => format!("{} said {code}", app.host),
            None => format!("{} answered with status {}", app.host, reply.status),
        })
}

/// What a forge sends the browser back with.
enum Return {
    Code(Token),
    Error(String),
}

/// Reads what the browser asks for and answers it. None if it isn't the
/// forge's reply to the sign-in with `state`.
fn receive(mut stream: TcpStream, state: &str) -> Option<Return> {
    let target = read_target(&mut stream)?;
    let answer = read_return(&target, state);
    let (status, title, message) = match &answer {
        Some(Return::Code(_)) => (
            "200 OK",
            "Approved",
            "You can close this page and go back to NachoGit.",
        ),
        Some(Return::Error(_)) => (
            "200 OK",
            "Not signed in",
            "You can close this page and go back to NachoGit to try again.",
        ),
        None => ("404 Not Found", "Nothing here", "This isn't a sign-in."),
    };
    let body = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>NachoGit: {title}</title>\
         <style>:root{{color-scheme:light dark}}body{{font:16px system-ui,sans-serif;\
         margin:20vh auto;max-width:28em;text-align:center}}</style>\
         <h1>{title}</h1><p>{message}</p></html>"
    );
    // Whether the browser gets to show this makes no difference.
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n\
         Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\n\r\n{body}",
        body.len()
    );
    answer
}

/// The path and query of a GET request, once all of it is here.
fn read_target(stream: &mut TcpStream) -> Option<String> {
    let deadline = Instant::now() + REQUEST_TIME;
    stream.set_nonblocking(false).ok()?;
    stream.set_write_timeout(Some(REQUEST_TIME)).ok()?;
    let mut request = Vec::new();
    let mut part = [0; 2048];
    // Browsers also connect without asking for anything, to save time later.
    while !request.windows(4).any(|end| end == b"\r\n\r\n") {
        let left = deadline.checked_duration_since(Instant::now())?;
        stream
            .set_read_timeout(Some(left.max(Duration::from_millis(1))))
            .ok()?;
        match stream.read(&mut part) {
            Ok(n) if n > 0 && request.len() < REQUEST_SIZE => {
                request.extend_from_slice(&part[..n]);
            }
            _ => return None,
        }
    }
    let line = request.split(|b| *b == b'\r').next()?;
    let target = std::str::from_utf8(line).ok()?.strip_prefix("GET ")?;
    Some(target.split(' ').next()?.to_owned())
}

fn read_return(target: &str, state: &str) -> Option<Return> {
    let url = Url::parse("http://127.0.0.1").ok()?.join(target).ok()?;
    let get = |key: &str| {
        let mut pairs = url.query_pairs();
        pairs.find_map(|(k, v)| (k == key).then(|| v.into_owned()))
    };
    if url.path() != "/callback" || get("state")? != state {
        return None;
    }
    match get("code") {
        Some(code) => Token::new(&code).map(Return::Code),
        // It ends up in a message, so only what an error code can be.
        None => get("error")
            .filter(|e| e.len() < 64 && e.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
            .map(Return::Error),
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::forge::own::GITLAB;
    use crate::forge::own::tests::Script;
    use serde_json::{Value, json};
    use std::collections::HashMap;
    use std::sync::Arc;

    /// What's in the link to the page where the user approves.
    pub fn link(prompt: &Prompt) -> HashMap<String, String> {
        let url = Url::parse(&prompt.url).unwrap();
        assert!(
            prompt
                .url
                .starts_with("https://gitlab.com/oauth/authorize?")
        );
        url.query_pairs().into_owned().collect()
    }

    /// Goes to `target` on `port` as a browser would, and returns the page.
    pub fn visit(port: u16, target: &str) -> String {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        write!(
            stream,
            "GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
        )
        .unwrap();
        let mut page = String::new();
        stream.read_to_string(&mut page).unwrap();
        page
    }

    fn granted() -> Result<Value, String> {
        Ok(json!({
            "access_token": "made-up", "token_type": "bearer", "expires_in": 7200,
            "refresh_token": "made-up-too", "created_at": 1_797_400_000, "scope": "api",
        }))
    }

    /// Signs in while a browser goes to what `targets` makes of `state`.
    /// Returns how that went, the pages it saw, and what was sent.
    fn sign_in(
        answers: impl IntoIterator<Item = Result<Value, String>>,
        targets: impl Fn(&str) -> Vec<String>,
    ) -> (Result<Answer, String>, Vec<String>, Arc<Script>) {
        let web = Script::new(answers);
        let request = start(&GITLAB, 0).unwrap();
        let port = request.listener.local_addr().unwrap().port();
        let targets = targets(&request.state);
        let browser = std::thread::spawn(move || {
            let pages = targets.iter().map(|target| visit(port, target));
            pages.collect::<Vec<_>>()
        });
        let answer = wait(&*web, &GITLAB, request, |time| {
            std::thread::sleep(time / 10);
            true
        });
        (answer, browser.join().unwrap(), web)
    }

    #[test]
    fn asks_for_approval_with_a_new_secret_each_time() {
        let one = start(&GITLAB, 0).unwrap();
        let two = start(&GITLAB, 0).unwrap();
        let asked = link(&one.prompt);
        assert_eq!(asked["client_id"], GITLAB.client_id);
        assert_eq!(asked["redirect_uri"], "http://127.0.0.1:47823/callback");
        assert_eq!(asked["response_type"], "code");
        assert_eq!(asked["scope"], "api");
        assert_eq!(asked["code_challenge_method"], "S256");
        assert_eq!(asked["state"], one.state);
        assert_eq!(asked["state"].len(), 43);
        let again = link(&two.prompt);
        assert_ne!(asked["state"], again["state"]);
        assert_ne!(asked["code_challenge"], again["code_challenge"]);
        // The secret itself stays here.
        assert!(!one.prompt.url.contains(one.verifier.reveal()));
        assert!(one.listener.local_addr().unwrap().ip().is_loopback());
    }

    #[test]
    fn makes_the_challenge_the_way_gitlab_checks_it() {
        // The example in GitLab's documentation.
        let hash = digest(&SHA256, b"ks02i3jdikdo2k0dkfodf3m39rjfjsdk0wk349rj3jrhf");
        assert_eq!(
            BASE64_URL_SAFE_NO_PAD.encode(hash),
            "2i0WFA-0AerkjQm4X4oDEhqA17QIAKNjXpagHBXmO_U"
        );
    }

    #[test]
    fn signs_in_with_the_code_the_browser_brings() {
        let (answer, pages, web) = sign_in([granted()], |state| {
            vec![format!("/callback?code=made-up-code&state={state}")]
        });
        assert!(matches!(answer, Ok(Answer::Granted(g)) if g.access().reveal() == "made-up"));
        assert!(pages[0].starts_with("HTTP/1.1 200 OK") && pages[0].contains("Approved"));
        assert!(!pages[0].contains("made-up-code"));
        let sent = web.sent.lock().unwrap();
        let expected = format!(
            "{} client_id={}&grant_type=authorization_code&code=made-up-code\
             &redirect_uri=http://127.0.0.1:47823/callback&code_verifier=",
            GITLAB.token_url, GITLAB.client_id
        );
        assert_eq!(sent.len(), 1);
        assert!(sent[0].starts_with(&expected), "{}", sent[0]);
    }

    #[test]
    fn takes_no_notice_of_anyone_else() {
        let (answer, pages, web) = sign_in([granted()], |state| {
            vec![
                "/favicon.ico".to_owned(),
                "/callback?code=someone-elses".to_owned(),
                "/callback?code=someone-elses&state=a-guess".to_owned(),
                "/callback?error=access_denied&state=a-guess".to_owned(),
                format!("/elsewhere?code=x&state={state}"),
                format!("/callback?code=the-right-one&state={state}"),
            ]
        });
        assert!(matches!(answer, Ok(Answer::Granted(_))));
        assert!(pages[..5].iter().all(|p| p.starts_with("HTTP/1.1 404")));
        let sent = web.sent.lock().unwrap();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains("code=the-right-one&"));
    }

    #[test]
    fn says_how_it_went_wrong() {
        let back = |error: &'static str| {
            sign_in([], move |state| {
                vec![format!("/callback?error={error}&state={state}")]
            })
            .0
        };
        assert!(matches!(back("access_denied"), Ok(Answer::Denied)));
        assert_eq!(
            back("invalid_scope").err().unwrap(),
            "gitlab.com said invalid_scope"
        );
        let refused = Ok(json!({ "error": "invalid_grant" }));
        let (answer, ..) = sign_in([refused], |state| {
            vec![format!("/callback?code=x&state={state}")]
        });
        assert_eq!(answer.err().unwrap(), "gitlab.com said invalid_grant");
    }

    #[test]
    fn listens_only_while_signing_in() {
        let request = start(&GITLAB, 0).unwrap();
        let port = request.listener.local_addr().unwrap().port();
        // Someone else has it, until they're done.
        let taken = start(&GITLAB, port).err().unwrap();
        assert!(taken.contains(&format!("using port {port}")), "{taken}");
        let answer = wait(&*Script::new([]), &GITLAB, request, |_| false);
        assert!(matches!(answer, Ok(Answer::Cancelled)));
        // A program that's being started, like the git of another test, has the
        // port too for the moment until it runs.
        let soon = Instant::now() + Duration::from_secs(5);
        while TcpStream::connect((Ipv4Addr::LOCALHOST, port)).is_ok() {
            assert!(Instant::now() < soon, "still listening");
        }
        assert!(start(&GITLAB, port).is_ok());
    }

    #[test]
    fn puts_up_with_a_connection_that_says_nothing() {
        let request = start(&GITLAB, 0).unwrap();
        let port = request.listener.local_addr().unwrap().port();
        let silent = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        let target = format!("/callback?code=x&state={}", request.state);
        let browser = std::thread::spawn(move || visit(port, &target));
        let answer = wait(&*Script::new([granted()]), &GITLAB, request, |_| true);
        assert!(matches!(answer, Ok(Answer::Granted(_))));
        assert!(browser.join().unwrap().contains("Approved"));
        drop(silent);
    }
}
