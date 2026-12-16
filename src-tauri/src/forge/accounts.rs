//! Signing in to a forge with an account the user already has: where tokens
//! come from, and keeping them on this side of the app.
//!
//! Tokens never go to the frontend, to a log or to a file of NachoGit's.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::Kind;

/// How long to trust a token before reading it again, in case the user has
/// switched accounts since.
pub const TOKEN_LIFE: Duration = Duration::from_secs(600);
/// How long to go without looking again when there was no token.
const NO_TOKEN_LIFE: Duration = Duration::from_secs(60);
/// `gh` and `glab` answer at once, unless a keychain is waiting to be unlocked.
const TOOL_TIMEOUT: Duration = Duration::from_secs(30);

/// A token. It has no `Debug` or `Serialize`, so it can't be logged or sent
/// to the frontend by accident.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl Token {
    pub fn new(text: &str) -> Option<Self> {
        let text = text.trim();
        let plain = !text.is_empty() && text.bytes().all(|b| b.is_ascii_graphic());
        plain.then(|| Self(text.to_owned()))
    }

    /// The token itself, for the request it authorises.
    pub fn reveal(&self) -> &str {
        &self.0
    }
}

/// A host some account is signed in to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Host {
    pub kind: Kind,
    /// With its path, for a GitLab that's under one: `example.com/gitlab`.
    pub name: String,
    /// The name it has in SSH remotes, where that's another one.
    pub ssh_name: Option<String>,
}

/// Somewhere tokens come from.
pub trait Source: Send + Sync {
    /// The hosts it's signed in to, as cheaply as it can tell.
    fn hosts(&self) -> Vec<Host>;
    /// Its token for a host that `hosts` gave.
    fn token(&self, kind: Kind, host: &str) -> Option<Token>;
    /// Tries to make `token` give a fresh one, as the host has `refused` one.
    fn renew(&self, _kind: Kind, _host: &str, _refused: &Token) {}
}

/// What was last found for a host, and when.
type Found = (Instant, Option<Token>);

/// The user's accounts, from each source in turn.
pub struct Accounts {
    /// The first with a token for a host is the one used.
    sources: Vec<Box<dyn Source>>,
    found: Mutex<Memory>,
}

#[derive(Default)]
struct Memory {
    tokens: HashMap<(Kind, String), Found>,
    /// Counts the times it was all forgotten, as what's being looked up then
    /// may be out of date.
    times: u32,
}

impl Accounts {
    pub fn new(sources: Vec<Box<dyn Source>>) -> Self {
        Self {
            sources,
            found: Mutex::default(),
        }
    }

    pub fn hosts(&self) -> Vec<Host> {
        self.sources.iter().flat_map(|s| s.hosts()).collect()
    }

    /// The token for `host`; None when no account is signed in to it.
    pub fn token(&self, kind: Kind, host: &str) -> Option<Token> {
        let key = (kind, host.to_owned());
        let memory = self.lock();
        let times = memory.times;
        if let Some((at, token)) = memory.tokens.get(&key) {
            let life = if token.is_some() {
                TOKEN_LIFE
            } else {
                NO_TOKEN_LIFE
            };
            if at.elapsed() < life {
                return token.clone();
            }
        }
        drop(memory);
        let token = self
            .sources_for(kind, host)
            .find_map(|s| s.token(kind, host));
        self.remember(key, &token, times);
        token
    }

    /// Another token for `host`, which has just refused `old`. None when
    /// there's no better one, and for a while after.
    pub fn replace(&self, kind: Kind, host: &str, old: &Token) -> Option<Token> {
        let times = self.lock().times;
        let token = self.sources_for(kind, host).find_map(|s| {
            s.renew(kind, host, old);
            s.token(kind, host).filter(|token| token != old)
        });
        self.remember((kind, host.to_owned()), &token, times);
        token
    }

    /// Looks everything up again, as the user has signed in or out.
    pub fn forget(&self) {
        let mut memory = self.lock();
        memory.tokens.clear();
        memory.times += 1;
    }

    fn remember(&self, key: (Kind, String), token: &Option<Token>, times: u32) {
        let mut memory = self.lock();
        if memory.times == times {
            memory.tokens.insert(key, (Instant::now(), token.clone()));
        }
    }

    fn sources_for(&self, kind: Kind, host: &str) -> impl Iterator<Item = &dyn Source> {
        self.sources
            .iter()
            .map(Box::as_ref)
            .filter(move |s| s.hosts().iter().any(|h| h.kind == kind && h.name == host))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Memory> {
        self.found.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The account `gh`, GitHub's command-line tool, is signed in to.
pub struct Gh;

impl Source for Gh {
    fn hosts(&self) -> Vec<Host> {
        // Asking `gh` for a token isn't enough to tell: with
        // GH_ENTERPRISE_TOKEN set it has one for any host at all.
        let text = gh_config_dir()
            .and_then(|dir| std::fs::read_to_string(dir.join("hosts.yml")).ok())
            .unwrap_or_default();
        let mut names: Vec<String> = entries(&text).into_iter().map(|e| e.name).collect();
        let set = |var| std::env::var_os(var).is_some_and(|v| !v.is_empty());
        if set("GH_TOKEN") || set("GITHUB_TOKEN") {
            names.push("github.com".to_owned());
        }
        names
            .into_iter()
            .map(|name| Host {
                kind: Kind::GitHub,
                name,
                ssh_name: None,
            })
            .collect()
    }

    fn token(&self, _kind: Kind, host: &str) -> Option<Token> {
        Token::new(&run_tool("gh", &["auth", "token", "--hostname", host])?)
    }
}

/// The account `glab`, GitLab's command-line tool, is signed in to.
pub struct Glab;

impl Source for Glab {
    fn hosts(&self) -> Vec<Host> {
        let text = glab_config_files()
            .iter()
            .find_map(|file| std::fs::read_to_string(file).ok())
            .unwrap_or_default();
        entries(&section(&text, "hosts"))
            .into_iter()
            .map(|e| Host {
                kind: Kind::GitLab,
                ssh_name: e.get("ssh_host"),
                name: e.name,
            })
            .collect()
    }

    fn token(&self, _kind: Kind, host: &str) -> Option<Token> {
        Token::new(&run_tool(
            "glab",
            &["config", "get", "token", "--host", host],
        )?)
    }

    /// Tokens from signing in with a browser last two hours. `glab` renews
    /// one when it next uses it, which this makes it do.
    fn renew(&self, _kind: Kind, host: &str, _refused: &Token) {
        run_tool("glab", &["auth", "status", "--hostname", host]);
    }
}

/// Where `gh` keeps its settings, found the way `gh` does.
fn gh_config_dir() -> Option<PathBuf> {
    if let Some(dir) = env_path("GH_CONFIG_DIR") {
        return Some(dir);
    }
    if let Some(dir) = env_path("XDG_CONFIG_HOME") {
        return Some(dir.join("gh"));
    }
    if cfg!(windows)
        && let Some(dir) = env_path("AppData")
    {
        return Some(dir.join("GitHub CLI"));
    }
    Some(std::env::home_dir()?.join(".config").join("gh"))
}

/// Where `glab` may keep its settings, in the order it looks.
fn glab_config_files() -> Vec<PathBuf> {
    if let Some(dir) = env_path("GLAB_CONFIG_DIR") {
        return vec![dir.join("config.yml")];
    }
    let home = std::env::home_dir();
    let standard = env_path("XDG_CONFIG_HOME").or_else(|| {
        if cfg!(windows) {
            env_path("LocalAppData")
        } else if cfg!(target_os = "macos") {
            Some(home.as_ref()?.join("Library/Application Support"))
        } else {
            None
        }
    });
    let dirs = home.map(|h| h.join(".config")).into_iter().chain(standard);
    dirs.map(|dir| dir.join("glab-cli").join("config.yml"))
        .collect()
}

fn env_path(var: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// A key in a YAML file, with the plain values one level below it.
struct Entry {
    name: String,
    values: Vec<(String, String)>,
}

impl Entry {
    fn get(&self, key: &str) -> Option<String> {
        self.values
            .iter()
            .find(|(k, v)| k == key && !v.is_empty())
            .map(|(_, v)| v.clone())
    }
}

/// Reads the host names and their settings from the YAML that `gh` and `glab`
/// write: keys at the margin, with their settings indented below. Anything
/// deeper is skipped, and so is what isn't `key: value`.
fn entries(text: &str) -> Vec<Entry> {
    let mut list: Vec<Entry> = Vec::new();
    let mut depth = None;
    for line in text.lines() {
        let Some((indent, key, value)) = key_value(line) else {
            continue;
        };
        if indent == 0 {
            depth = None;
            list.push(Entry {
                name: key.to_ascii_lowercase(),
                values: Vec::new(),
            });
        } else if let Some(entry) = list.last_mut()
            && indent == *depth.get_or_insert(indent)
        {
            entry.values.push((key, value));
        }
    }
    list
}

/// The lines below `key`, which is at the margin, moved to the margin.
fn section(text: &str, key: &str) -> String {
    let below = text
        .lines()
        .skip_while(|line| key_value(line).is_none_or(|(indent, k, _)| indent > 0 || k != key))
        .skip(1)
        .filter(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
        .take_while(|line| line.starts_with(' '));
    let mut margin = None;
    let mut out = String::new();
    for line in below {
        let indent = line.len() - line.trim_start().len();
        let margin = *margin.get_or_insert(indent);
        out.push_str(&line[margin.min(indent)..]);
        out.push('\n');
    }
    out
}

fn key_value(line: &str) -> Option<(usize, String, String)> {
    let content = line.trim_start();
    if content.starts_with('#') || content.starts_with('-') {
        return None;
    }
    // A host may have a port, so the colon that counts is the one that ends
    // the line or has a space after it.
    let content = content.trim_end();
    let (key, value) = content
        .split_once(": ")
        .or_else(|| Some((content.strip_suffix(':')?, "")))?;
    let bare = |s: &str| s.trim().trim_matches(['"', '\'']).to_owned();
    let indent = line.len() - line.trim_start().len();
    Some((indent, bare(key), bare(value)))
}

/// Runs `gh` or `glab` and returns what it printed. None if it isn't
/// installed, fails or takes too long; what it said is of no use to anyone
/// then, and might name an account.
fn run_tool(name: &str, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(find_tool(name)?);
    cmd.args(args)
        .env("NO_COLOR", "1")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_PROMPT", "1")
        .env("GLAB_CHECK_UPDATE", "false")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Not in a repository, whose settings could change what it does.
    if let Some(home) = std::env::home_dir() {
        cmd.current_dir(home);
    }
    no_window(&mut cmd);
    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + TOOL_TIMEOUT;
    // A token fits in the pipe many times over, so it can be read afterwards.
    let status = loop {
        if let Some(status) = child.try_wait().ok()? {
            break status;
        }
        if Instant::now() > deadline {
            log::warn!("{name} took too long to answer");
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    let mut out = String::new();
    std::io::Read::read_to_string(&mut child.stdout.take()?, &mut out).ok()?;
    status.success().then_some(out)
}

/// Keeps a console window from flashing up on Windows.
pub fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Finds a command-line tool on PATH or where package managers put it. An app
/// started from Finder or the Dock has a PATH without Homebrew's folder.
fn find_tool(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(programs) = env_path(var) {
                dirs.push(programs.join("GitHub CLI"));
                dirs.push(programs.join("glab"));
            }
        }
        dirs.extend(env_path("LocalAppData").map(|d| d.join("Microsoft/WinGet/Links")));
    } else {
        for dir in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/opt/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            "/run/current-system/sw/bin",
        ] {
            dirs.push(dir.into());
        }
        if let Some(home) = std::env::home_dir() {
            dirs.push(home.join(".local/bin"));
            dirs.push(home.join(".nix-profile/bin"));
        }
    }
    let file = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    dirs.iter()
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&file))
        .find(|file| runnable(file))
}

fn runnable(file: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    file.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn reads_hosts_from_gh_settings() {
        let text = "github.com:\n    users:\n        someone:\n    git_protocol: ssh\n    \
                    user: someone\ngithub.corp.example:\n    user: other\n";
        let names: Vec<String> = entries(text).into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["github.com", "github.corp.example"]);
    }

    #[test]
    fn reads_hosts_from_glab_settings() {
        let text = "\
# What protocol to use
git_protocol: ssh
hosts:
    gitlab.com:
        api_protocol: https
        # a comment
        token:
    \"Code.example:8443\":
        ssh_host: ssh.example
        user: someone

last_update_check: 2026-12-16T00:00:00Z
";
        let hosts = entries(&section(text, "hosts"));
        let read: Vec<_> = hosts
            .iter()
            .map(|e| (e.name.as_str(), e.get("ssh_host")))
            .collect();
        assert_eq!(
            read,
            [
                ("gitlab.com", None),
                ("code.example:8443", Some("ssh.example".to_owned())),
            ]
        );
        assert!(entries(&section("git_protocol: ssh\n", "hosts")).is_empty());
    }

    #[test]
    fn takes_only_what_could_be_a_token() {
        assert_eq!(Token::new(" abc_123\n").unwrap().reveal(), "abc_123");
        assert!(Token::new("").is_none());
        assert!(Token::new("no token\nfor you").is_none());
    }

    /// Gives out the first of `tokens`, and the next each time it's renewed.
    struct Fake {
        tokens: &'static [&'static str],
        renewed: AtomicUsize,
        asked: Arc<AtomicUsize>,
    }

    impl Source for Fake {
        fn hosts(&self) -> Vec<Host> {
            vec![Host {
                kind: Kind::GitHub,
                name: "github.com".to_owned(),
                ssh_name: None,
            }]
        }
        fn token(&self, _: Kind, _: &str) -> Option<Token> {
            self.asked.fetch_add(1, Ordering::Relaxed);
            let n = self.renewed.load(Ordering::Relaxed);
            Token::new(self.tokens.get(n).or(self.tokens.last())?)
        }
        fn renew(&self, _: Kind, _: &str, _: &Token) {
            self.renewed.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn fake(tokens: &'static [&'static str], asked: &Arc<AtomicUsize>) -> Box<dyn Source> {
        Box::new(Fake {
            tokens,
            renewed: AtomicUsize::new(0),
            asked: Arc::clone(asked),
        })
    }

    #[test]
    fn uses_the_first_account_there_is_and_remembers_it() {
        let asked = Arc::default();
        let accounts = Accounts::new(vec![fake(&[], &asked), fake(&["own-1", "own-2"], &asked)]);
        for _ in 0..3 {
            let token = accounts.token(Kind::GitHub, "github.com").unwrap();
            assert_eq!(token.reveal(), "own-1");
        }
        assert_eq!(asked.load(Ordering::Relaxed), 2);
        assert!(accounts.token(Kind::GitHub, "elsewhere.example").is_none());
        assert!(accounts.token(Kind::GitLab, "github.com").is_none());
    }

    #[test]
    fn replaces_a_token_the_host_refused() {
        let asked = Arc::default();
        let accounts = Accounts::new(vec![fake(&["own-1", "own-2"], &asked)]);
        let get = || accounts.token(Kind::GitHub, "github.com");
        let first = get().unwrap();
        let second = accounts
            .replace(Kind::GitHub, "github.com", &first)
            .unwrap();
        assert_eq!(second.reveal(), "own-2");
        assert!(get().is_some_and(|t| t == second));
        // Nothing better to be had: signed out, as far as anyone can tell.
        assert!(
            accounts
                .replace(Kind::GitHub, "github.com", &second)
                .is_none()
        );
        assert!(get().is_none());
    }
}
