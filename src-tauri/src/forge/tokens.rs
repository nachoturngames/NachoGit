//! Self-hosted GitLab, where NachoGit isn't registered as an app: the user
//! makes a personal access token there and gives it to NachoGit, which keeps
//! it in the system's keychain.

use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::Url;

use super::accounts::{Host, Source, Token};
use super::http::{self, Transport, Trouble};
use super::own::{BUSY, GITLAB, Vault};
use super::{Kind, gitlab, remotes, text};

/// Who the token is for, and one project, whose address tells what the host
/// is called in SSH remotes.
const WHO: &str =
    "{ currentUser { username } projects(membership: true, first: 1) { nodes { sshUrlToRepo } } }";

/// A GitLab the user has given a token for. The token isn't part of this.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitLabHost {
    host: String,
    login: Option<String>,
    /// Whether it no longer accepts the token.
    refused: bool,
}

impl GitLabHost {
    pub fn is(&self, host: &str) -> bool {
        self.host == host
    }
}

/// Like [`Token`], this has no `Debug` or `Serialize`.
struct Entry {
    host: String,
    ssh_name: Option<String>,
    login: Option<String>,
    token: Token,
    /// Not kept: it's found out again next time.
    refused: bool,
}

impl Entry {
    fn to_json(&self) -> Value {
        json!({
            "host": self.host,
            "ssh": self.ssh_name,
            "login": self.login,
            "token": self.token.reveal(),
        })
    }

    fn from_json(kept: &Value) -> Option<Self> {
        Some(Self {
            host: text(&kept["host"])?,
            ssh_name: text(&kept["ssh"]),
            login: text(&kept["login"]),
            token: Token::new(kept["token"].as_str()?)?,
            refused: false,
        })
    }
}

/// The tokens the user gave, all in one entry of the keychain, as it can't
/// be asked what it holds.
pub struct Tokens {
    vault: Box<dyn Vault>,
    web: Arc<dyn Transport>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    entries: Vec<Entry>,
    /// Whether the vault was asked for them, which is done once, as the
    /// system may ask the user each time.
    asked: bool,
}

impl Tokens {
    pub fn new(vault: Box<dyn Vault>, web: Arc<dyn Transport>) -> Self {
        Self {
            vault,
            web,
            state: Mutex::default(),
        }
    }

    pub fn list(&self) -> Vec<GitLabHost> {
        self.with(|State { entries, .. }| {
            let host = |e: &Entry| GitLabHost {
                host: e.host.clone(),
                login: e.login.clone(),
                refused: e.refused,
            };
            entries.iter().map(host).collect()
        })
    }

    /// Tries `token` on the GitLab at `address`, and keeps it if it works.
    pub fn add(&self, address: &str, token: &str) -> Result<(), String> {
        let places = places(address)?;
        let token = Token::new(token).ok_or("That isn't a token.")?;
        let mut problem = None;
        for host in places {
            match self.try_at(&host, &token) {
                Ok(answer) => return self.keep(host, token, &answer),
                // A GitLab, so it's not somewhere else.
                Err((why, true)) => return Err(why),
                // What's wrong with the address as it was given says the most.
                Err((why, false)) => {
                    problem.get_or_insert(why);
                }
            }
        }
        Err(problem.unwrap_or_default())
    }

    /// Asks the GitLab at `host` who `token` is for. If it can't tell, says
    /// why, and whether there seems to be a GitLab there at all.
    fn try_at(&self, host: &str, token: &Token) -> Result<Value, (String, bool)> {
        let url = gitlab::api_url(host);
        let answer = http::ask(self.web.as_ref(), &url, token, WHO, Value::Null);
        match answer {
            Ok(answer) if !answer["data"].is_object() => {
                Err((format!("{host} doesn't seem to be a GitLab."), false))
            }
            Ok(answer) if text(&answer["data"]["currentUser"]["username"]).is_some() => Ok(answer),
            Ok(_) | Err(Trouble::Refused | Trouble::NoAccess) => {
                let why = format!(
                    "{host} didn't accept the token. Check that it hasn't expired and has the \
                     api or read_api scope."
                );
                Err((why, true))
            }
            Err(Trouble::Wait(wait)) => {
                let seconds = wait.as_secs();
                let why = format!("{host} wants to be left alone for {seconds} s.");
                Err((why, true))
            }
            Err(Trouble::Unreachable(why)) => Err((format!("Couldn't ask {host}: {why}"), false)),
        }
    }

    /// Keeps a token that works, with what its GitLab said.
    fn keep(&self, host: String, token: Token, answer: &Value) -> Result<(), String> {
        let data = &answer["data"];
        let login = text(&data["currentUser"]["username"]);
        let ssh_name = text(&data["projects"]["nodes"][0]["sshUrlToRepo"])
            .and_then(|url| remotes::host_name(&url))
            .filter(|name| *name != host);
        self.change(|entries| {
            entries.retain(|e| e.host != host);
            entries.push(Entry {
                host: host.clone(),
                ssh_name,
                login,
                token,
                refused: false,
            });
        })
    }

    pub fn remove(&self, host: &str) -> Result<(), String> {
        self.change(|entries| entries.retain(|e| e.host != host))
    }

    /// Changes what's kept. If the keychain won't have that, nothing changes.
    fn change(&self, change: impl FnOnce(&mut Vec<Entry>)) -> Result<(), String> {
        self.with(|state| {
            let _turn = self
                .vault
                .turn()
                .ok_or_else(|| format!("Couldn't change what's in the keychain: {BUSY}"))?;
            // Another NachoGit may have changed it. And if it can't be read,
            // writing to it would replace tokens this one doesn't know of.
            self.read(state)
                .map_err(|why| format!("Couldn't read what's in the keychain: {why}"))?;
            let copy = |e: &Entry| Entry {
                refused: e.refused,
                ..Entry::from_json(&e.to_json()).expect("an entry reads back")
            };
            let mut changed: Vec<Entry> = state.entries.iter().map(copy).collect();
            change(&mut changed);
            let saved = if changed.is_empty() {
                self.vault.clear()
            } else {
                let list: Value = changed.iter().map(Entry::to_json).collect();
                self.vault.write(&list.to_string())
            };
            saved.map_err(|why| format!("Couldn't change what's in the keychain: {why}"))?;
            state.entries = changed;
            Ok(())
        })
    }

    fn with<T>(&self, act: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.asked
            && let Err(why) = self.read(&mut state)
        {
            log::warn!("couldn't read the keychain: {why}");
        }
        act(&mut state)
    }

    fn read(&self, state: &mut State) -> Result<(), String> {
        state.asked = true;
        let kept = self.vault.read()?;
        let list: Value = kept
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let list = list.as_array().into_iter().flatten();
        let mut entries: Vec<_> = list.filter_map(Entry::from_json).collect();
        for entry in &mut entries {
            let same = |e: &&Entry| e.host == entry.host && e.token == entry.token;
            let before = state.entries.iter().find(same);
            entry.refused = before.is_some_and(|e| e.refused);
        }
        state.entries = entries;
        Ok(())
    }
}

/// How many parts of an address's path may belong to the GitLab.
const MAX_ROOT: usize = 3;

/// Where the GitLab at `address`, as someone might type or paste it, may be:
/// under all of its path, or less of it, as it could be a page there. The
/// longest is first, so that a token for `example.com/gitlab` isn't sent to
/// whatever is at `example.com`.
fn places(address: &str) -> Result<Vec<String>, String> {
    let address = address.trim();
    let bad = || "Enter the address of a GitLab, like gitlab.example.com.".to_owned();
    let full = if address.contains("://") {
        address.to_owned()
    } else {
        format!("https://{address}")
    };
    let url = Url::parse(&full).map_err(|_| bad())?;
    if url.scheme() != "https" {
        return Err(
            "NachoGit only sends a token over https, so it can't use that address.".to_owned(),
        );
    }
    let name = url.host_str().filter(|h| !h.is_empty()).ok_or_else(bad)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(bad());
    }
    if name == GITLAB.host {
        return Err("For gitlab.com, sign in with your browser instead.".to_owned());
    }
    let host = match url.port() {
        Some(port) => format!("{name}:{port}"),
        None => name.to_owned(),
    };
    let parts: Vec<&str> = url
        .path()
        .split('/')
        .filter(|part| !part.is_empty())
        // What follows this is a page of a project's.
        .take_while(|part| *part != "-")
        .take(MAX_ROOT)
        .collect();
    let place = |n| {
        let parts = std::iter::once(&*host).chain(parts[..n].iter().copied());
        parts.collect::<Vec<_>>().join("/")
    };
    Ok((0..=parts.len()).rev().map(place).collect())
}

impl Source for Arc<Tokens> {
    fn hosts(&self) -> Vec<Host> {
        self.with(|State { entries, .. }| {
            let host = |e: &Entry| Host {
                kind: Kind::GitLab,
                name: e.host.clone(),
                ssh_name: e.ssh_name.clone(),
            };
            entries.iter().map(host).collect()
        })
    }

    fn token(&self, _kind: Kind, host: &str) -> Option<Token> {
        self.with(|State { entries, .. }| {
            let entry = entries.iter().find(|e| e.host == host && !e.refused)?;
            Some(entry.token.clone())
        })
    }

    /// There's no other to be had. It's kept for the user to see which it is.
    fn renew(&self, _kind: Kind, host: &str, refused: &Token) {
        self.with(|State { entries, .. }| {
            for entry in entries {
                if entry.host == host && entry.token == *refused {
                    entry.refused = true;
                    log::warn!("{host} no longer accepts the token for it");
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::http::Reply;
    use super::super::own::Turn;
    use super::super::own::tests::Drawer;
    use super::*;
    use std::collections::HashMap;

    /// Answers every question with a status and a body, or not at all.
    struct Says(Option<(u16, Value)>);

    impl Transport for Says {
        fn send(&self, url: &str, _: &Token, _: &Value) -> Result<Reply, String> {
            assert!(url.starts_with("https://") && url.ends_with("/api/graphql"));
            let (status, body) = self.0.clone().ok_or("no route")?;
            Ok(Reply {
                status,
                limits: HashMap::new(),
                body,
            })
        }
        fn post(&self, _: &str, _: &[(&str, &str)]) -> Result<Reply, String> {
            unreachable!("there's nothing to sign in to")
        }
    }

    fn welcome(ssh: &str) -> Option<(u16, Value)> {
        let nodes = json!([{ "sshUrlToRepo": ssh }]);
        let data = json!({ "currentUser": { "username": "octo" }, "projects": { "nodes": nodes } });
        Some((200, json!({ "data": data })))
    }

    fn tokens(answer: Option<(u16, Value)>, drawer: &Drawer) -> Arc<Tokens> {
        Arc::new(Tokens::new(
            Box::new(drawer.clone()),
            Arc::new(Says(answer)),
        ))
    }

    #[test]
    fn reads_an_address_however_its_given() {
        for (given, host) in [
            ("gitlab.example.com", "gitlab.example.com"),
            (" https://GitLab.example.com/ ", "gitlab.example.com"),
            ("code.example:8443", "code.example:8443"),
            ("https://code.example:443", "code.example"),
            ("example.com/GitLab/", "example.com/GitLab example.com"),
            (
                "https://example.com/gitlab/me/repo/-/issues?page=2",
                "example.com/gitlab/me/repo example.com/gitlab/me example.com/gitlab example.com",
            ),
        ] {
            assert_eq!(places(given).unwrap().join(" "), host, "{given}");
        }
        for given in ["", "https://", "me:pass@code.example", "not a host"] {
            assert!(places(given).unwrap_err().starts_with("Enter"), "{given}");
        }
        assert!(places("http://code.example").unwrap_err().contains("https"));
        assert!(places("gitlab.com").unwrap_err().contains("browser"));
    }

    #[test]
    fn keeps_a_token_that_works() {
        let drawer = Drawer::default();
        let first = tokens(welcome("git@ssh.code.example:me/repo.git"), &drawer);
        first.add("code.example", " made-up-1 ").unwrap();
        first.add("https://other.example/", "made-up-2").unwrap();
        // In place of the one there was.
        first.add("code.example", "made-up-3").unwrap();

        let next = tokens(None, &drawer);
        let hosts = next.hosts();
        let names: Vec<_> = hosts.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, ["other.example", "code.example"]);
        assert_eq!(hosts[1].ssh_name.as_deref(), Some("ssh.code.example"));
        let get = |host| next.token(Kind::GitLab, host);
        assert_eq!(get("code.example").unwrap().reveal(), "made-up-3");
        assert!(get("elsewhere.example").is_none());
        // What the frontend gets.
        let shown = serde_json::to_string(&next.list()).unwrap();
        assert!(shown.contains("octo") && !shown.contains("made-up"));

        next.remove("code.example").unwrap();
        next.remove("other.example").unwrap();
        assert_eq!(*drawer.text.lock().unwrap(), None);
    }

    /// A server with a GitLab under `/gitlab`, and what it was asked for.
    struct Under(u16, Arc<Mutex<Vec<String>>>);

    impl Transport for Under {
        fn send(&self, url: &str, _: &Token, _: &Value) -> Result<Reply, String> {
            self.1.lock().unwrap().push(url.to_owned());
            let (status, body) = match url {
                "https://example.com/gitlab/api/graphql" => {
                    let (_, body) = welcome("git@example.com:me/repo.git").unwrap();
                    (self.0, body)
                }
                // What GitLab says to this at a page of its own.
                _ => (422, Value::Null),
            };
            Ok(Reply {
                status,
                limits: HashMap::new(),
                body,
            })
        }
        fn post(&self, _: &str, _: &[(&str, &str)]) -> Result<Reply, String> {
            unreachable!("there's nothing to sign in to")
        }
    }

    #[test]
    fn finds_a_gitlab_under_a_path() {
        let add = |status, address: &str| {
            let asked = Arc::default();
            let web = Arc::new(Under(status, Arc::clone(&asked)));
            let tokens = Arc::new(Tokens::new(Box::new(Drawer::default()), web));
            let added = tokens.add(address, "made-up");
            let asked = asked.lock().unwrap().len();
            (added, asked, tokens.hosts())
        };
        for (address, times) in [
            ("example.com/gitlab", 1),
            ("https://example.com/gitlab/me/repo/-/issues", 3),
        ] {
            let (added, asked, hosts) = add(200, address);
            added.unwrap();
            assert_eq!(asked, times);
            assert_eq!(hosts[0].name, "example.com/gitlab");
            assert_eq!(hosts[0].ssh_name.as_deref(), Some("example.com"));
        }
        // Whatever else is on the server doesn't get the token.
        let (added, asked, _) = add(401, "example.com/gitlab");
        assert!(added.unwrap_err().starts_with("example.com/gitlab didn't"));
        assert_eq!(asked, 1);
        let (added, _, hosts) = add(200, "example.com/other");
        assert!(added.unwrap_err().contains("ask example.com/other:"));
        assert!(hosts.is_empty());
    }

    #[test]
    fn says_why_a_token_wont_do() {
        let nobody = json!({ "data": { "currentUser": null } });
        for (answer, why) in [
            (None, "no route"),
            (Some((401, Value::Null)), "read_api"),
            (Some((403, Value::Null)), "read_api"),
            (Some((200, nobody)), "read_api"),
            (Some((200, json!({ "hello": 1 }))), "doesn't seem"),
            (Some((404, Value::Null)), "status 404"),
        ] {
            let drawer = Drawer::default();
            let tokens = tokens(answer, &drawer);
            let said = tokens.add("code.example", "made-up").unwrap_err();
            assert!(said.contains(why), "{said}");
            assert!(!said.contains("made-up"));
            assert!(tokens.list().is_empty());
            assert_eq!(*drawer.text.lock().unwrap(), None);
        }
        let stuck = Drawer {
            stuck: true,
            ..Drawer::default()
        };
        let busy = Drawer {
            busy: true,
            ..Drawer::default()
        };
        for drawer in [stuck, busy] {
            let tokens = tokens(welcome(""), &drawer);
            assert!(tokens.add("code.example", "made-up").is_err());
            assert!(tokens.list().is_empty());
            assert_eq!(*drawer.text.lock().unwrap(), None);
        }
    }

    /// A keychain the user hasn't let NachoGit into, until they do.
    struct Locked(Drawer, Arc<std::sync::atomic::AtomicBool>);

    impl Vault for Locked {
        fn read(&self) -> Result<Option<String>, String> {
            if self.1.load(std::sync::atomic::Ordering::Relaxed) {
                return Err("denied".to_owned());
            }
            self.0.read()
        }
        fn write(&self, text: &str) -> Result<(), String> {
            self.0.write(text)
        }
        fn clear(&self) -> Result<(), String> {
            self.0.clear()
        }
        fn turn(&self) -> Option<Turn> {
            self.0.turn()
        }
    }

    #[test]
    fn never_replaces_tokens_it_couldnt_read() {
        let drawer = Drawer::default();
        let web = || Arc::new(Says(welcome("")));
        Tokens::new(Box::new(drawer.clone()), web())
            .add("one.example", "made-up-1")
            .unwrap();
        let locked = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let vault = Locked(drawer.clone(), Arc::clone(&locked));
        let tokens = Tokens::new(Box::new(vault), web());
        assert!(tokens.list().is_empty());
        assert!(tokens.add("two.example", "made-up-2").is_err());
        assert!(tokens.remove("one.example").is_err());
        assert!(
            drawer
                .text
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .contains("one")
        );
        locked.store(false, std::sync::atomic::Ordering::Relaxed);
        tokens.add("two.example", "made-up-2").unwrap();
        assert_eq!(tokens.list().len(), 2);

        // One that another NachoGit adds meanwhile stays as well.
        let other = Tokens::new(Box::new(drawer.clone()), web());
        assert_eq!(other.list().len(), 2);
        tokens.add("three.example", "made-up-3").unwrap();
        other.remove("one.example").unwrap();
        assert_eq!(other.list().len(), 2);
        assert!(other.list().iter().any(|h| h.is("three.example")));
    }

    #[test]
    fn stops_using_a_token_thats_refused_but_still_shows_it() {
        let tokens = tokens(welcome("git@code.example:me/repo.git"), &Drawer::default());
        tokens.add("code.example", "made-up-1").unwrap();
        assert_eq!(tokens.hosts()[0].ssh_name, None);
        let old = Token::new("made-up-1").unwrap();
        tokens.renew(Kind::GitLab, "code.example", &old);
        assert!(tokens.token(Kind::GitLab, "code.example").is_none());
        assert!(tokens.list()[0].refused);
        tokens.add("code.example", "made-up-2").unwrap();
        // The old one, from a question that was under way.
        tokens.renew(Kind::GitLab, "code.example", &old);
        assert!(!tokens.list()[0].refused);
    }
}
