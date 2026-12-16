//! Accounts signed in to from NachoGit itself: kept in the operating
//! system's keychain, and renewed as their tokens run out.

use std::fs::{File, TryLockError};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use super::accounts::{Host, Source, TOKEN_LIFE, Token};
use super::http::Transport;
use super::{Kind, text};

/// NachoGit as a forge knows it. None of this is secret, and there's no
/// client secret: an app people have a copy of can't keep one.
pub struct App {
    pub kind: Kind,
    pub host: &'static str,
    pub client_id: &'static str,
    /// Where tokens are given out and renewed.
    pub token_url: &'static str,
    /// Where the browser is sent back to, as it's registered.
    pub redirect: Option<&'static str>,
    /// Where to end a sign-in, if that works without a client secret.
    pub revoke_url: Option<&'static str>,
    /// The page where the user can see and take back NachoGit's access.
    pub manage_url: &'static str,
}

pub const GITHUB: App = App {
    kind: Kind::GitHub,
    host: "github.com",
    client_id: "Ov23liAareqnPNbj8UKn",
    token_url: "https://github.com/login/oauth/access_token",
    redirect: None,
    revoke_url: None,
    manage_url: "https://github.com/settings/connections/applications/Ov23liAareqnPNbj8UKn",
};

/// Only gitlab.com, as each GitLab has apps of its own.
pub const GITLAB: App = App {
    kind: Kind::GitLab,
    host: "gitlab.com",
    client_id: "491b6cdde4978b83dd09977353d405c6a99e9a62d7c75fb06507a44c8abb4ad9",
    token_url: "https://gitlab.com/oauth/token",
    // The port is `super::browser::PORT`.
    redirect: Some("http://127.0.0.1:47823/callback"),
    revoke_url: Some("https://gitlab.com/oauth/revoke"),
    manage_url: "https://gitlab.com/-/user_settings/applications",
};

/// How long before a token runs out to get the next. More than the while
/// that [`super::accounts::Accounts`] goes on using one.
const RENEW_EARLY: Duration = Duration::from_secs(TOKEN_LIFE.as_secs() + 300);

/// How long to wait for another NachoGit to renew a token, which takes one
/// question to the forge.
const TURN_WAIT: Duration = Duration::from_secs(30);

/// [`RENEW_EARLY`], or in a debug build the seconds in `NACHOGIT_RENEW_EARLY`,
/// to see a token renewed without waiting hours for it.
fn renew_early() -> Duration {
    let set = || std::env::var("NACHOGIT_RENEW_EARLY").ok()?.parse().ok();
    match cfg!(debug_assertions).then(set).flatten() {
        Some(seconds) => Duration::from_secs(seconds),
        None => RENEW_EARLY,
    }
}

/// What a forge gives when someone signs in or a token is renewed.
pub struct Grant {
    access: Token,
    /// When `access` runs out, in seconds since 1970, if it does.
    until: Option<u64>,
    /// Good for one new grant.
    refresh: Option<Token>,
}

impl Grant {
    /// Reads a token response. None if there's no token in it.
    pub fn read(body: &Value) -> Option<Self> {
        Some(Self {
            access: token(&body["access_token"])?,
            until: body["expires_in"].as_u64().map(|s| now() + s),
            refresh: token(&body["refresh_token"]),
        })
    }

    pub fn access(&self) -> &Token {
        &self.access
    }
}

/// Like [`Token`], this has no `Debug` or `Serialize`.
struct SignIn {
    /// The account's name, if the forge told.
    login: Option<String>,
    grant: Grant,
}

impl SignIn {
    fn to_text(&self) -> String {
        json!({
            "login": self.login,
            "access": self.grant.access.reveal(),
            "until": self.grant.until,
            "refresh": self.grant.refresh.as_ref().map(Token::reveal),
        })
        .to_string()
    }

    fn from_text(kept: &str) -> Option<Self> {
        let kept: Value = serde_json::from_str(kept).ok()?;
        Some(Self {
            login: text(&kept["login"]),
            grant: Grant {
                access: token(&kept["access"])?,
                until: kept["until"].as_u64(),
                refresh: token(&kept["refresh"]),
            },
        })
    }
}

fn token(value: &Value) -> Option<Token> {
    Token::new(value.as_str()?)
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Somewhere safe for one piece of text. Err says what went wrong, and never
/// what the text is.
pub trait Vault: Send + Sync {
    fn read(&self) -> Result<Option<String>, String>;
    fn write(&self, text: &str) -> Result<(), String>;
    /// Having nothing to clear isn't an error.
    fn clear(&self) -> Result<(), String>;
    /// Keeps every other NachoGit from changing it for as long as the result
    /// lives. None if another one is at it and won't finish.
    fn turn(&self) -> Option<Turn>;
}

/// See [`Vault::turn`]. The file is locked until it's closed.
pub struct Turn {
    _file: Option<File>,
}

impl Turn {
    /// Waits for the lock on the file at `path`, which has nothing in it.
    pub fn wait(path: &Path) -> Option<Self> {
        let opened = path.parent().map_or(Ok(()), std::fs::create_dir_all);
        let opened = opened.and_then(|()| File::create(path));
        let deadline = Instant::now() + TURN_WAIT;
        let why = match opened {
            Ok(file) => loop {
                match file.try_lock() {
                    Ok(()) => return Some(Self { _file: Some(file) }),
                    Err(TryLockError::WouldBlock) if Instant::now() > deadline => return None,
                    Err(TryLockError::WouldBlock) => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    Err(TryLockError::Error(e)) => break e,
                }
            },
            Err(e) => e,
        };
        // Better to go without than to never renew a token.
        log::warn!("couldn't lock {}: {why}", path.display());
        Some(Self { _file: None })
    }
}

/// An entry in the macOS Keychain, the Windows Credential Manager, or the
/// Secret Service on Linux.
pub struct Keychain {
    /// The app's identifier, so a test build has entries of its own.
    pub service: String,
    pub name: &'static str,
}

impl Keychain {
    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, self.name).map_err(|e| e.to_string())
    }
}

impl Vault for Keychain {
    fn read(&self) -> Result<Option<String>, String> {
        match self.entry()?.get_password() {
            Ok(text) => Ok(Some(text)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write(&self, text: &str) -> Result<(), String> {
        self.entry()?.set_password(text).map_err(|e| e.to_string())
    }

    fn clear(&self) -> Result<(), String> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn turn(&self) -> Option<Turn> {
        // The same folder as Tauri's `app_local_data_dir`.
        let Some(folder) = dirs::data_local_dir() else {
            return Some(Turn { _file: None });
        };
        Turn::wait(&folder.join(&self.service).join("sign-in.lock"))
    }
}

/// Why something can't be done without a [`Vault::turn`].
pub const BUSY: &str = "another NachoGit is busy with the keychain";

/// Whether two sign-ins have the same tokens.
fn same(one: &Option<SignIn>, other: &Option<SignIn>) -> bool {
    match (one, other) {
        (Some(a), Some(b)) => {
            a.grant.access == b.grant.access && a.grant.refresh == b.grant.refresh
        }
        (None, None) => true,
        _ => false,
    }
}

/// The account signed in to from NachoGit at one forge, if there is one.
pub struct Own {
    pub app: &'static App,
    vault: Box<dyn Vault>,
    web: Arc<dyn Transport>,
    /// Held while a token is renewed, as a refresh token only works once.
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// Whether the vault has been read. It's done once, as the system may
    /// ask the user each time.
    read: bool,
    sign_in: Option<SignIn>,
    /// Whether the vault couldn't be made to hold `sign_in`, so that what it
    /// does hold is older.
    unsaved: bool,
}

/// How renewing a token went.
enum Renewal {
    Granted(Grant),
    /// The sign-in is over.
    Refused(String),
    /// There was no answer, or none that says either.
    Unknown(String),
}

impl Own {
    pub fn new(app: &'static App, vault: Box<dyn Vault>, web: Arc<dyn Transport>) -> Self {
        Self {
            app,
            vault,
            web,
            state: Mutex::default(),
        }
    }

    pub fn signed_in(&self) -> bool {
        self.state().sign_in.is_some()
    }

    /// The name of the account signed in to, if it's known.
    pub fn login(&self) -> Option<String> {
        self.state().sign_in.as_ref()?.login.clone()
    }

    /// Takes on a new sign-in. Returns whether it will still be there the
    /// next time NachoGit starts.
    pub fn sign_in(&self, login: Option<String>, grant: Grant) -> bool {
        let mut state = self.lock();
        state.read = true;
        let sign_in = SignIn { login, grant };
        if let Some(_turn) = self.vault.turn() {
            self.keep(&mut state, sign_in);
        } else {
            // Another NachoGit could still write over it.
            log::warn!("{BUSY}, so the sign-in isn't kept");
            state.unsaved = true;
            state.sign_in = Some(sign_in);
        }
        !state.unsaved
    }

    /// Forgets the account. Err says why the keychain still has it. `gone_here`
    /// is called once it's forgotten here, before the forge is told, which can
    /// take a while.
    pub fn sign_out(&self, gone_here: impl FnOnce()) -> Result<(), String> {
        let mut state = self.state();
        // Without a turn, another NachoGit could bring it back.
        let turn = self.vault.turn().ok_or(BUSY)?;
        // So that it's the latest token that's told of below.
        self.adopt(&mut state);
        self.vault.clear()?;
        let gone = state.sign_in.take();
        state.unsaved = false;
        drop(state);
        drop(turn);
        gone_here();
        if let (Some(url), Some(gone)) = (self.app.revoke_url, gone) {
            let token = gone.grant.access.reveal();
            let fields = [("client_id", self.app.client_id), ("token", token)];
            // It's out of NachoGit's hands by now, so this is for good measure.
            match self.web.post(url, &fields) {
                Ok(reply) if reply.status == 200 => {}
                Ok(reply) => log::info!("{url} answered with status {}", reply.status),
                Err(why) => log::info!("couldn't tell {}: {why}", self.app.host),
            }
        }
        Ok(())
    }

    fn keep(&self, state: &mut State, sign_in: SignIn) {
        let saved = self.vault.write(&sign_in.to_text());
        state.unsaved = saved.is_err();
        if let Err(e) = saved {
            log::warn!(
                "couldn't keep the {} sign-in in the keychain: {e}",
                self.app.host
            );
        }
        state.sign_in = Some(sign_in);
    }

    /// Gets a new token in place of the one there is, which ends the sign-in
    /// if the forge won't have it. Without an answer, all stays as it was.
    fn refresh(&self, state: &mut State) {
        // A refresh token works once, so another NachoGit that's using it has
        // to be done, and to have kept what it got, before this one looks.
        let Some(_turn) = self.vault.turn() else {
            log::info!("{BUSY}, so the token isn't renewed");
            return;
        };
        if self.adopt(state) {
            return;
        }
        let Some(current) = &state.sign_in else {
            return;
        };
        let renewal = match &current.grant.refresh {
            Some(refresh) => self.ask_for_another(refresh),
            None => Renewal::Refused("there's no refresh token".to_owned()),
        };
        let host = self.app.host;
        match renewal {
            Renewal::Granted(grant) => {
                let login = current.login.clone();
                self.keep(state, SignIn { login, grant });
                log::info!("renewed the sign-in to {host}");
            }
            Renewal::Unknown(why) => log::info!("couldn't renew the sign-in to {host}: {why}"),
            Renewal::Refused(why) => {
                log::warn!("the sign-in to {host} is over: {why}");
                let over = state.sign_in.take();
                state.unsaved = false;
                // The vault may have another, if this one couldn't be kept.
                let cleared = self.vault.read().and_then(|kept| {
                    let kept = kept.and_then(|text| SignIn::from_text(&text));
                    if same(&kept, &over) {
                        self.vault.clear()
                    } else {
                        Ok(())
                    }
                });
                if let Err(e) = cleared {
                    log::warn!("couldn't remove it from the keychain: {e}");
                }
            }
        }
    }

    /// Switches to what the vault holds, if another NachoGit has changed it.
    fn adopt(&self, state: &mut State) -> bool {
        if state.unsaved {
            return false;
        }
        let Ok(kept) = self.vault.read() else {
            return false;
        };
        let kept = kept.and_then(|text| SignIn::from_text(&text));
        if same(&kept, &state.sign_in) {
            return false;
        }
        state.sign_in = kept;
        true
    }

    fn ask_for_another(&self, refresh: &Token) -> Renewal {
        // No client secret: GitHub only wants one for tokens that didn't
        // come from the device flow, and GitLab knows NachoGit hasn't got one.
        let mut fields = vec![
            ("client_id", self.app.client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.reveal()),
        ];
        // GitLab wants the one from signing in again.
        fields.extend(self.app.redirect.map(|url| ("redirect_uri", url)));
        let reply = match self.web.post(self.app.token_url, &fields) {
            Ok(reply) => reply,
            Err(why) => return Renewal::Unknown(why),
        };
        if let Some(grant) = Grant::read(&reply.body) {
            return Renewal::Granted(grant);
        }
        match reply.body["error"].as_str() {
            Some(
                code @ ("bad_refresh_token"
                | "invalid_grant"
                | "incorrect_client_credentials"
                | "invalid_client"
                | "unauthorized_client"),
            ) => Renewal::Refused(code.to_owned()),
            _ => Renewal::Unknown(format!(
                "the server answered with status {} and no token",
                reply.status
            )),
        }
    }

    /// The state, with what the vault holds.
    fn state(&self) -> MutexGuard<'_, State> {
        let mut state = self.lock();
        if !state.read {
            state.read = true;
            match self.vault.read() {
                Ok(kept) => state.sign_in = kept.and_then(|text| SignIn::from_text(&text)),
                // Not asked again until NachoGit next starts: the user may
                // have said no.
                Err(e) => log::warn!("couldn't read the keychain: {e}"),
            }
        }
        state
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Source for Arc<Own> {
    fn hosts(&self) -> Vec<Host> {
        let host = || Host {
            kind: self.app.kind,
            name: self.app.host.to_owned(),
            ssh_name: None,
        };
        self.signed_in().then(host).into_iter().collect()
    }

    fn token(&self, _kind: Kind, _host: &str) -> Option<Token> {
        let mut state = self.state();
        let grant = &state.sign_in.as_ref()?.grant;
        let soon = now() + renew_early().as_secs();
        if grant.refresh.is_some() && grant.until.is_some_and(|until| until < soon) {
            self.refresh(&mut state);
        }
        // If it couldn't be renewed for lack of a connection, the old one
        // will do to find that out, and is renewed when it's refused.
        Some(state.sign_in.as_ref()?.grant.access.clone())
    }

    fn renew(&self, _kind: Kind, _host: &str, refused: &Token) {
        let mut state = self.state();
        // Unless that was done while `refused` was on its way.
        if state
            .sign_in
            .as_ref()
            .is_some_and(|s| s.grant.access == *refused)
        {
            self.refresh(&mut state);
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::forge::accounts::Accounts;
    use crate::forge::http::Reply;
    use std::collections::{HashMap, VecDeque};

    /// A vault in memory, shared by its clones.
    #[derive(Clone, Default)]
    pub struct Drawer {
        pub text: Arc<Mutex<Option<String>>>,
        pub stuck: bool,
        /// The file to take turns with.
        pub lock: Option<std::path::PathBuf>,
        /// Whether another one never finishes its turn.
        pub busy: bool,
    }

    impl Vault for Drawer {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(self.text.lock().unwrap().clone())
        }
        fn write(&self, text: &str) -> Result<(), String> {
            if self.stuck {
                return Err("it's stuck".to_owned());
            }
            *self.text.lock().unwrap() = Some(text.to_owned());
            Ok(())
        }
        fn clear(&self) -> Result<(), String> {
            if self.stuck {
                return Err("it's stuck".to_owned());
            }
            *self.text.lock().unwrap() = None;
            Ok(())
        }
        fn turn(&self) -> Option<Turn> {
            match &self.lock {
                _ if self.busy => None,
                Some(path) => Turn::wait(path),
                None => Some(Turn { _file: None }),
            }
        }
    }

    /// Answers forms with `answers` in turn, and keeps what was sent.
    #[derive(Default)]
    pub struct Script {
        pub answers: Mutex<VecDeque<Result<Value, String>>>,
        pub sent: Mutex<Vec<String>>,
    }

    impl Script {
        pub fn new(answers: impl IntoIterator<Item = Result<Value, String>>) -> Arc<Self> {
            Arc::new(Self {
                answers: Mutex::new(answers.into_iter().collect()),
                sent: Mutex::default(),
            })
        }
    }

    impl Transport for Script {
        fn send(&self, _: &str, _: &Token, _: &Value) -> Result<Reply, String> {
            unreachable!("only forms here")
        }
        fn post(&self, url: &str, fields: &[(&str, &str)]) -> Result<Reply, String> {
            let fields: Vec<String> = fields.iter().map(|(k, v)| format!("{k}={v}")).collect();
            let line = format!("{url} {}", fields.join("&"));
            self.sent.lock().unwrap().push(line);
            let body = self.answers.lock().unwrap().pop_front().expect("no more")?;
            Ok(Reply {
                status: 200,
                limits: HashMap::new(),
                body,
            })
        }
    }

    /// The whole of a sign-in has to fit, which is tightest on Windows.
    #[test]
    #[cfg_attr(not(windows), ignore = "may ask to unlock the keychain")]
    fn the_real_keychain_gives_back_what_it_got() {
        let keychain = Keychain {
            service: format!("dev.nachogit.test-{}", std::process::id()),
            name: "example.com",
        };
        let long = "x".repeat(700);
        assert_eq!(keychain.read(), Ok(None));
        for text in ["first", &long] {
            keychain.write(text).unwrap();
            assert_eq!(keychain.read().unwrap().as_deref(), Some(text));
        }
        keychain.clear().unwrap();
        assert_eq!(keychain.read(), Ok(None));
        assert_eq!(keychain.clear(), Ok(()));
    }

    const HOUR: i64 = 3600;

    /// A grant whose tokens are named after `n`, good for `left` seconds.
    fn kept(n: u32, left: i64) -> String {
        json!({
            "login": "octo",
            "access": format!("access-{n}"),
            "until": now().saturating_add_signed(left),
            "refresh": format!("refresh-{n}"),
        })
        .to_string()
    }

    fn renewed(n: u32) -> Result<Value, String> {
        Ok(json!({
            "access_token": format!("access-{n}"), "expires_in": 28800,
            "refresh_token": format!("refresh-{n}"), "refresh_token_expires_in": 15_897_600,
            "token_type": "bearer", "scope": "repo",
        }))
    }

    fn own(
        text: Option<String>,
        answers: impl IntoIterator<Item = Result<Value, String>>,
    ) -> (Arc<Own>, Drawer, Arc<Script>) {
        let drawer = Drawer::default();
        *drawer.text.lock().unwrap() = text;
        let script = Script::new(answers);
        let web = Arc::clone(&script) as Arc<dyn Transport>;
        let own = Own::new(&GITHUB, Box::new(drawer.clone()), web);
        (Arc::new(own), drawer, script)
    }

    fn get(own: &Arc<Own>) -> Option<String> {
        own.token(Kind::GitHub, "github.com")
            .map(|t| t.reveal().to_owned())
    }

    #[test]
    fn keeps_a_sign_in_for_next_time_and_forgets_it_on_request() {
        let (first, drawer, _) = own(None, []);
        assert!(first.hosts().is_empty());
        assert_eq!(get(&first), None);
        let grant = Grant::read(&renewed(1).unwrap()).unwrap();
        assert!(first.sign_in(Some("octo".to_owned()), grant));

        let (next, ..) = own(drawer.text.lock().unwrap().clone(), []);
        assert_eq!(next.login().as_deref(), Some("octo"));
        assert_eq!(next.hosts()[0].name, "github.com");
        assert_eq!(get(&next).as_deref(), Some("access-1"));

        first.sign_out(|| {}).unwrap();
        assert!(!first.signed_in());
        assert_eq!(*drawer.text.lock().unwrap(), None);
    }

    #[test]
    fn renews_a_token_before_it_runs_out_without_a_secret() {
        let (own, drawer, script) = own(Some(kept(1, 60)), [renewed(2)]);
        assert_eq!(get(&own).as_deref(), Some("access-2"));
        assert_eq!(get(&own).as_deref(), Some("access-2"));
        assert_eq!(
            *script.sent.lock().unwrap(),
            [format!(
                "{} client_id={}&grant_type=refresh_token&refresh_token=refresh-1",
                GITHUB.token_url, GITHUB.client_id
            )]
        );
        // The old refresh token is no good any more.
        let text = drawer.text.lock().unwrap().clone().unwrap();
        assert!(text.contains("refresh-2") && text.contains("octo"));
        assert!(!text.contains("refresh-1"));
    }

    #[test]
    fn ends_a_gitlab_sign_in_on_gitlab_too() {
        let drawer = Drawer::default();
        *drawer.text.lock().unwrap() = Some(kept(1, 60));
        let script = Script::new([renewed(2), Err("no route".to_owned())]);
        let web = Arc::clone(&script) as Arc<dyn Transport>;
        let own = Arc::new(Own::new(&GITLAB, Box::new(drawer.clone()), web));
        assert_eq!(own.hosts()[0].name, "gitlab.com");
        assert_eq!(get(&own).as_deref(), Some("access-2"));
        // Not being able to say so doesn't keep anyone signed in.
        let asked = || script.sent.lock().unwrap().len();
        own.sign_out(|| assert_eq!(asked(), 1, "GitLab was told first"))
            .unwrap();
        assert!(!own.signed_in());
        assert_eq!(*drawer.text.lock().unwrap(), None);
        let id = GITLAB.client_id;
        assert_eq!(
            *script.sent.lock().unwrap(),
            [
                format!(
                    "https://gitlab.com/oauth/token client_id={id}&grant_type=refresh_token\
                     &refresh_token=refresh-1&redirect_uri=http://127.0.0.1:47823/callback"
                ),
                format!("https://gitlab.com/oauth/revoke client_id={id}&token=access-2"),
            ]
        );
    }

    #[test]
    fn renews_a_refused_token_only_once() {
        let (own, _, script) = own(Some(kept(1, HOUR)), [renewed(2)]);
        let old = Token::new("access-1").unwrap();
        own.renew(Kind::GitHub, "github.com", &old);
        // Another question that was under way with the same token.
        own.renew(Kind::GitHub, "github.com", &old);
        assert_eq!(get(&own).as_deref(), Some("access-2"));
        assert_eq!(script.sent.lock().unwrap().len(), 1);
    }

    #[test]
    fn signs_out_when_the_sign_in_is_over() {
        for code in ["bad_refresh_token", "incorrect_client_credentials"] {
            let refused = Ok(json!({ "error": code }));
            let (own, drawer, _) = own(Some(kept(1, -HOUR)), [refused]);
            assert_eq!(get(&own), None);
            assert!(!own.signed_in());
            assert_eq!(*drawer.text.lock().unwrap(), None);
        }
        // One that doesn't run out can still be revoked.
        let lasting = json!({ "access": "access-1" }).to_string();
        let (own, ..) = own(Some(lasting), []);
        assert_eq!(get(&own).as_deref(), Some("access-1"));
        let old = Token::new("access-1").unwrap();
        own.renew(Kind::GitHub, "github.com", &old);
        assert!(!own.signed_in());
    }

    #[test]
    fn stays_signed_in_without_a_connection() {
        let busy = Ok(json!({ "error": "try_later" }));
        let gone = Err("no route".to_owned());
        let (own, _, _) = own(Some(kept(1, -HOUR)), [gone, Ok(Value::Null), busy]);
        for _ in 0..3 {
            assert_eq!(get(&own).as_deref(), Some("access-1"));
        }
        assert!(own.signed_in());
    }

    #[test]
    fn goes_along_with_what_another_nachogit_did() {
        // It renewed the token: the refresh token here has been used.
        let (first, drawer, script) = own(Some(kept(1, HOUR)), []);
        assert_eq!(get(&first).as_deref(), Some("access-1"));
        *drawer.text.lock().unwrap() = Some(kept(2, HOUR));
        let old = Token::new("access-1").unwrap();
        first.renew(Kind::GitHub, "github.com", &old);
        assert_eq!(get(&first).as_deref(), Some("access-2"));
        // It signed out.
        *drawer.text.lock().unwrap() = None;
        let old = Token::new("access-2").unwrap();
        first.renew(Kind::GitHub, "github.com", &old);
        assert!(!first.signed_in());
        assert!(script.sent.lock().unwrap().is_empty());
    }

    /// A forge that takes a while, and takes each refresh token once.
    struct Strict(Mutex<u32>);

    impl Transport for Strict {
        fn send(&self, _: &str, _: &Token, _: &Value) -> Result<Reply, String> {
            unreachable!("only tokens are asked for")
        }
        fn post(&self, _: &str, fields: &[(&str, &str)]) -> Result<Reply, String> {
            let mut latest = self.0.lock().unwrap();
            let sent = fields.iter().find(|(k, _)| *k == "refresh_token").unwrap();
            let body = if sent.1 == format!("refresh-{latest}") {
                *latest += 1;
                renewed(*latest).unwrap()
            } else {
                json!({ "error": "bad_refresh_token" })
            };
            drop(latest);
            // It's used up before the one who used it has heard.
            std::thread::sleep(Duration::from_millis(100));
            Ok(Reply {
                status: 200,
                limits: HashMap::new(),
                body,
            })
        }
    }

    #[test]
    fn several_nachogits_at_once_stay_signed_in() {
        let folder = std::env::temp_dir().join(format!("nachogit-turns-{}", std::process::id()));
        let drawer = Drawer {
            lock: Some(folder.join("new").join("sign-in.lock")),
            ..Drawer::default()
        };
        *drawer.text.lock().unwrap() = Some(kept(1, 60));
        let web = Arc::new(Strict(Mutex::new(1)));
        let start = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    let web = Arc::clone(&web) as Arc<dyn Transport>;
                    let own = Arc::new(Own::new(&GITHUB, Box::new(drawer.clone()), web));
                    assert!(own.signed_in());
                    start.wait();
                    assert_eq!(get(&own).as_deref(), Some("access-2"));
                });
            }
        });
        assert!(
            drawer
                .text
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .contains("refresh-2")
        );
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn leaves_the_keychain_alone_while_another_nachogit_is_at_it() {
        let drawer = Drawer {
            busy: true,
            ..Drawer::default()
        };
        *drawer.text.lock().unwrap() = Some(kept(1, 60));
        // Nothing is asked either, as the answer couldn't be kept.
        let own = Arc::new(Own::new(&GITHUB, Box::new(drawer.clone()), Script::new([])));
        assert_eq!(get(&own).as_deref(), Some("access-1"));
        assert_eq!(own.sign_out(|| {}), Err(BUSY.to_owned()));
        assert!(own.signed_in());
        let grant = Grant::read(&renewed(2).unwrap()).unwrap();
        assert!(!own.sign_in(None, grant));
        assert_eq!(get(&own).as_deref(), Some("access-2"));
        assert_eq!(drawer.text.lock().unwrap().as_ref(), Some(&kept(1, 60)));
    }

    #[test]
    fn an_end_to_one_sign_in_leaves_another_in_the_keychain() {
        let stuck = Drawer {
            stuck: true,
            ..Drawer::default()
        };
        let refusal = Ok(json!({ "error": "bad_refresh_token" }));
        let script = Script::new([refusal]);
        let own = Arc::new(Own::new(&GITHUB, Box::new(stuck.clone()), script));
        let grant = Grant::read(&renewed(2).unwrap()).unwrap();
        assert!(!own.sign_in(None, grant));
        // Another NachoGit signs in, and its keychain does work.
        *stuck.text.lock().unwrap() = Some(kept(5, HOUR));
        own.renew(Kind::GitHub, "github.com", &Token::new("access-2").unwrap());
        assert!(!own.signed_in());
        assert_eq!(stuck.text.lock().unwrap().as_ref(), Some(&kept(5, HOUR)));
    }

    #[test]
    fn still_knows_of_the_account_when_signing_out_fails_first_thing() {
        let drawer = Drawer {
            stuck: true,
            ..Drawer::default()
        };
        *drawer.text.lock().unwrap() = Some(kept(1, HOUR));
        let own = Own::new(&GITHUB, Box::new(drawer), Script::new([]));
        assert!(own.sign_out(|| {}).is_err());
        assert!(own.signed_in());
    }

    #[test]
    fn works_until_it_closes_when_the_keychain_wont_have_it() {
        let drawer = Drawer {
            stuck: true,
            ..Drawer::default()
        };
        *drawer.text.lock().unwrap() = Some(kept(1, HOUR));
        let script = Script::new([renewed(3)]);
        let own = Arc::new(Own::new(&GITHUB, Box::new(drawer), script));
        let grant = Grant::read(&renewed(2).unwrap()).unwrap();
        assert!(!own.sign_in(None, grant));
        assert_eq!(get(&own).as_deref(), Some("access-2"));
        // It doesn't fall back to the older one that's still in there.
        let old = Token::new("access-2").unwrap();
        own.renew(Kind::GitHub, "github.com", &old);
        assert_eq!(get(&own).as_deref(), Some("access-3"));
        // Saying it's signed out would be wrong, as it would be back.
        assert!(own.sign_out(|| {}).is_err());
        assert!(own.signed_in());
    }

    #[test]
    fn goes_before_other_accounts_until_signed_out() {
        struct Other;
        impl Source for Other {
            fn hosts(&self) -> Vec<Host> {
                vec![Host {
                    kind: Kind::GitHub,
                    name: "github.com".to_owned(),
                    ssh_name: None,
                }]
            }
            fn token(&self, _: Kind, _: &str) -> Option<Token> {
                Token::new("from-gh")
            }
        }
        let (own, ..) = own(Some(kept(1, HOUR)), []);
        let accounts = Accounts::new(vec![Box::new(Arc::clone(&own)), Box::new(Other)]);
        let get = || accounts.token(Kind::GitHub, "github.com").unwrap();
        assert_eq!(get().reveal(), "access-1");
        own.sign_out(|| {}).unwrap();
        accounts.forget();
        assert_eq!(get().reveal(), "from-gh");
    }
}
