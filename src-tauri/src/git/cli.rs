//! Running the `git` command-line tool.
//!
//! Anything that changes a repository goes through real `git`, so hooks,
//! credential helpers, signing and the user's config behave exactly as they
//! do in a terminal.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};

/// Whether a command only reads. Reads tell git not to take optional locks,
/// so refreshing status never blocks a `git` the user runs at the same time.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    Write,
}

/// How long a command that talks to a remote may go without printing anything
/// before it counts as hung and is stopped. With `--progress`, git reports at
/// least once a second while it transfers; the margin leaves time for a
/// credential helper's sign-in window.
pub const NETWORK_IDLE_TIMEOUT: Duration = Duration::from_secs(180);

/// Environment variables that make git use a repository, work tree or
/// index other than the one found from the directory it runs in.
const REPOSITORY_OVERRIDES: &[&str] = &[
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
];

fn command(dir: &Path, access: Access) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        // Output is parsed, so keep it plain and stable.
        .args(["-c", "color.ui=false", "-c", "core.quotepath=false"])
        // Puts what it says of a signature in front of each commit of a log.
        .args(["-c", "log.showSignature=false"])
        // Never wait on a terminal prompt nobody can see.
        .env("GIT_TERMINAL_PROMPT", "0")
        // Paths passed to git are file names the user picked, never patterns:
        // `[ab].txt` must not also match `a.txt`.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Variables that point git at another repository win over `-C`. NachoGit
    // may be started by something that set them (a git hook, an editor's
    // terminal); left in place, an action meant for `dir` would change that
    // repository instead.
    for var in REPOSITORY_OVERRIDES {
        cmd.env_remove(var);
    }
    if access == Access::Read {
        cmd.env("GIT_OPTIONAL_LOCKS", "0");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Runs git in `dir` and returns its stdout. Exit codes in `ok_codes` count
/// as success (0 always does); anything else is an error carrying git's message.
pub fn run(
    dir: &Path,
    access: Access,
    args: &[&str],
    stdin: Option<&[u8]>,
    ok_codes: &[i32],
) -> Result<Vec<u8>> {
    run_with(
        dir,
        access,
        args,
        Opts {
            stdin,
            ok_codes,
            ..Opts::default()
        },
    )
}

/// Runs a read-only git command that must succeed.
pub fn read(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    run(dir, Access::Read, args, None, &[])
}

/// Runs a git command that changes the repository.
pub fn write(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>> {
    run(dir, Access::Write, args, stdin, &[])
}

/// Runs a git command that changes the repository with the file at `index`
/// as its index. The repository's own index is left as it is.
pub fn write_with_index(
    dir: &Path,
    index: &Path,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> Result<Vec<u8>> {
    run_with(
        dir,
        Access::Write,
        args,
        Opts {
            stdin,
            index: Some(index),
            ..Opts::default()
        },
    )
}

/// Characters of paths to give one git command. Windows caps a whole
/// command line at 32,767 characters; this leaves room for the rest.
const PATHS_PER_COMMAND: usize = 16_000;

/// Splits `paths` into runs short enough to pass on one command line.
pub fn path_batches<'a>(paths: &'a [&'a str]) -> Vec<&'a [&'a str]> {
    let mut batches = Vec::new();
    let (mut start, mut len) = (0, 0);
    for (i, path) in paths.iter().enumerate() {
        // Each argument also costs a separator and possibly quotes.
        let cost = path.len() + 3;
        if i > start && len + cost > PATHS_PER_COMMAND {
            batches.push(&paths[start..i]);
            (start, len) = (i, 0);
        }
        len += cost;
    }
    if start < paths.len() {
        batches.push(&paths[start..]);
    }
    batches
}

/// Runs a git command that changes the repository, with its messages in
/// English whatever the user's language, for output that is parsed.
pub fn write_untranslated(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    run_with(
        dir,
        Access::Write,
        args,
        Opts {
            untranslated: true,
            ..Opts::default()
        },
    )
}

/// Runs a git command that changes the repository and may want to open an
/// editor for a message, such as `git rebase --continue`. Nobody could type
/// in it, so the editor is `true`, which keeps the message git proposes.
/// GIT_EDITOR is set rather than core.editor because it wins over the
/// user's own GIT_EDITOR.
pub fn write_no_editor(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    run_with(
        dir,
        Access::Write,
        args,
        Opts {
            no_editor: true,
            ..Opts::default()
        },
    )
}

/// [`write_no_editor`], with git's messages in English as for
/// [`write_untranslated`].
pub fn write_no_editor_untranslated(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    run_with(
        dir,
        Access::Write,
        args,
        Opts {
            no_editor: true,
            untranslated: true,
            ..Opts::default()
        },
    )
}

/// Runs a rebase command with `editor` as the shell command git runs on
/// messages, and `sequence_editor`, if any, on the todo list. Git appends
/// the file's path to each.
pub fn write_rebase(
    dir: &Path,
    args: &[&str],
    editor: &str,
    sequence_editor: Option<&str>,
) -> Result<Vec<u8>> {
    run_with(
        dir,
        Access::Write,
        args,
        Opts {
            editor: Some(editor),
            sequence_editor,
            ..Opts::default()
        },
    )
}

/// Runs a git command that talks to a remote (fetch, pull, push, ls-remote),
/// stopping it if it goes [`NETWORK_IDLE_TIMEOUT`] without a sign of life.
pub fn network(dir: &Path, access: Access, args: &[&str]) -> Result<Vec<u8>> {
    network_with_timeout(dir, access, args, NETWORK_IDLE_TIMEOUT)
}

pub fn network_with_timeout(
    dir: &Path,
    access: Access,
    args: &[&str],
    idle: Duration,
) -> Result<Vec<u8>> {
    run_with(
        dir,
        access,
        &with_progress(args),
        Opts {
            idle: Some(idle),
            ..Opts::default()
        },
    )
}

/// Progress output is what shows a slow transfer is still moving.
fn with_progress<'a>(args: &[&'a str]) -> Vec<&'a str> {
    let mut args = args.to_vec();
    if matches!(args.first(), Some(&("fetch" | "pull" | "push" | "clone"))) {
        args.insert(1, "--progress");
    }
    args
}

/// Runs a git command that talks to a remote, like [`network`], calling
/// `watch` about every 50 ms with the end of what git has written to stderr
/// (its progress) if that grew since, or else with nothing. When `watch`
/// returns false, git is stopped and the result is a [`Cancelled`] error.
pub fn network_watched(
    dir: &Path,
    access: Access,
    args: &[&str],
    watch: Watch<'_>,
) -> Result<Vec<u8>> {
    run_with(
        dir,
        access,
        &with_progress(args),
        Opts {
            idle: Some(NETWORK_IDLE_TIMEOUT),
            watch: Some(watch),
            ..Opts::default()
        },
    )
}

/// Runs a git command that talks to a remote for no one in particular, such
/// as a fetch on a timer: like [`network_watched`], but it never asks for a
/// password or a passphrase. Anything it would need to ask for makes it fail.
pub fn network_unattended(
    dir: &Path,
    access: Access,
    args: &[&str],
    watch: Watch<'_>,
) -> Result<Vec<u8>> {
    run_with(
        dir,
        access,
        &with_progress(args),
        Opts {
            idle: Some(NETWORK_IDLE_TIMEOUT),
            watch: Some(watch),
            unattended: true,
            ..Opts::default()
        },
    )
}

/// Runs a read-only git command that may take long, handing `follow` what it
/// writes to stdout as it goes, in pieces that can end anywhere, and nothing
/// when there's nothing new. It's called about every 50 ms. When it returns
/// false, git is stopped and the result is a [`Cancelled`] error. Returns the
/// whole output, which can have more at the end than `follow` was shown.
pub fn read_followed(dir: &Path, args: &[&str], follow: Watch<'_>) -> Result<Vec<u8>> {
    read_followed_ok(dir, args, &[], follow)
}

/// [`read_followed`], for a command that also succeeds with `ok_codes`.
pub fn read_followed_ok(
    dir: &Path,
    args: &[&str],
    ok_codes: &[i32],
    follow: Watch<'_>,
) -> Result<Vec<u8>> {
    run_with(
        dir,
        Access::Read,
        args,
        Opts {
            ok_codes,
            // It may well be quiet for long.
            idle: Some(Duration::MAX),
            follow: Some(follow),
            ..Opts::default()
        },
    )
}

/// Whether the installed git is at least version `major.minor`. False when
/// its version can't be read.
pub fn git_at_least(major: u32, minor: u32) -> bool {
    static VERSION: OnceLock<Option<(u32, u32)>> = OnceLock::new();
    VERSION
        .get_or_init(|| {
            let out = read(Path::new("."), &["version"]).ok()?;
            parse_version(&String::from_utf8_lossy(&out))
        })
        .is_some_and(|installed| installed >= (major, minor))
}

/// `git version 2.50.1 (Apple Git-155)` → (2, 50).
fn parse_version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.trim().strip_prefix("git version ")?.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?;
    let digits = minor
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(minor.len());
    Some((major, minor[..digits].parse().ok()?))
}

/// The error from a command its watcher stopped.
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("cancelled")
    }
}

impl std::error::Error for Cancelled {}

/// Sees the end of a command's stderr as it runs; see [`network_watched`].
pub type Watch<'a> = &'a mut dyn FnMut(&[u8]) -> bool;

/// Who and when [`commit_tree`] says wrote a commit.
pub struct Author<'a> {
    pub name: &'a str,
    pub email: &'a str,
    /// As git stores it: seconds since the epoch and a time zone.
    pub date: &'a str,
}

/// Runs `git commit-tree`, which makes a commit that nothing points to yet.
pub fn commit_tree(
    dir: &Path,
    args: &[&str],
    message: &str,
    author: &Author<'_>,
) -> Result<Vec<u8>> {
    let date = format!("@{}", author.date);
    run_with(
        dir,
        Access::Write,
        args,
        Opts {
            stdin: Some(message.as_bytes()),
            env: &[
                ("GIT_AUTHOR_NAME", author.name),
                ("GIT_AUTHOR_EMAIL", author.email),
                ("GIT_AUTHOR_DATE", &date),
            ],
            ..Opts::default()
        },
    )
}

/// Whether the repository at `dir` was cloned without every file. Asked for
/// nearly every command, so it's remembered; [`forget_partial`] undoes that.
pub fn is_partial(dir: &Path) -> bool {
    if let Some(&known) = lock_partial().get(dir) {
        return known;
    }
    // Not with `run_with`, which would ask this again.
    let partial = command(dir, Access::Read)
        .args(["config", "--get-regexp", r"^remote\..*\.promisor$"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    lock_partial().insert(dir.to_owned(), partial);
    partial
}

/// Has [`is_partial`] look again, for a folder that has a new repository.
pub fn forget_partial(dir: &Path) {
    lock_partial().remove(dir);
}

fn lock_partial() -> std::sync::MutexGuard<'static, HashMap<PathBuf, bool>> {
    static PARTIAL: LazyLock<Mutex<HashMap<PathBuf, bool>>> = LazyLock::new(Mutex::default);
    PARTIAL.lock().unwrap_or_else(|e| e.into_inner())
}

/// How [`run_with`] runs a command.
#[derive(Default)]
struct Opts<'a> {
    /// Fed to git's stdin.
    stdin: Option<&'a [u8]>,
    /// Exit codes besides 0 that count as success.
    ok_codes: &'a [i32],
    /// Stops git once it has been quiet this long.
    idle: Option<Duration>,
    /// Runs git in the C locale, for output that is parsed.
    untranslated: bool,
    /// Needs `idle`.
    watch: Option<Watch<'a>>,
    /// Sees stdout as it's written; see [`read_followed`]. Needs `idle`, and
    /// doesn't go with `watch`.
    follow: Option<Watch<'a>>,
    /// Keeps git from opening an editor; see [`write_no_editor`].
    no_editor: bool,
    /// The command git runs to edit a rebase's todo list.
    sequence_editor: Option<&'a str>,
    /// The command git runs to edit a message, in place of `no_editor`'s.
    editor: Option<&'a str>,
    /// Nobody is waiting on it, so no window may ask for credentials; see
    /// [`network_unattended`].
    unattended: bool,
    /// The index file to use in place of the repository's own.
    index: Option<&'a Path>,
    /// Set for git on top of the rest.
    env: &'a [(&'a str, &'a str)],
}

fn run_with(dir: &Path, access: Access, args: &[&str], opts: Opts<'_>) -> Result<Vec<u8>> {
    let Opts {
        stdin,
        ok_codes,
        idle,
        untranslated,
        watch,
        follow,
        no_editor,
        sequence_editor,
        editor,
        unattended,
        index,
        env,
    } = opts;
    // Looking at something never needs a password, except in a clone made
    // without every file: git gets those from the remote when it comes to
    // them. Nobody asked for that, so it may not ask for credentials, nor
    // wait forever for a remote that doesn't answer.
    let looking = access == Access::Read && (idle.is_none() || follow.is_some());
    let unattended = unattended || looking;
    let idle = idle.or_else(|| (looking && is_partial(dir)).then_some(NETWORK_IDLE_TIMEOUT));
    let started = Instant::now();
    let mut cmd = command(dir, access);
    cmd.args(args);
    cmd.envs(env.iter().copied());
    if let Some(index) = index {
        cmd.env("GIT_INDEX_FILE", index);
    }
    if untranslated {
        // The C locale turns off git's translations.
        cmd.env("LC_ALL", "C");
    }
    if let Some(editor) = editor {
        cmd.env("GIT_EDITOR", editor);
    } else if no_editor {
        cmd.env("GIT_EDITOR", "true");
    }
    if let Some(editor) = sequence_editor {
        cmd.env("GIT_SEQUENCE_EDITOR", editor);
    }
    if unattended {
        // Empty, rather than unset: git then asks nothing, instead of going on
        // to core.askPass and SSH_ASKPASS.
        cmd.env("GIT_ASKPASS", "")
            .env("SSH_ASKPASS_REQUIRE", "never")
            // Git Credential Manager's sign-in window.
            .env("GCM_INTERACTIVE", "never");
    }
    // `git stash` runs git with pathspecs of its own, such as `:/` to remove
    // untracked files once they're stashed. Literal pathspecs break those:
    // the files would be stashed and also left in place. A user's path
    // passed to it has to say it's literal itself, with `:(literal)`.
    // `git check-ignore` refuses to run with literal pathspecs at all.
    if matches!(args.first(), Some(&("stash" | "check-ignore"))) {
        cmd.env("GIT_LITERAL_PATHSPECS", "0");
    }
    if stdin.is_some() {
        cmd.stdin(Stdio::piped());
    }
    // A command that may be stopped gets a process group of its own, so
    // stopping it also stops what it started (ssh, remote helpers).
    #[cfg(unix)]
    if idle.is_some() {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .context("couldn't run git; is it installed and on your PATH?")?;

    // Feed stdin and drain stdout and stderr on their own threads: if git
    // fills one pipe while we block on another, both sides wait forever.
    // The writer isn't waited for: a write error means git exited early, and
    // git's own message says more.
    if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
        let input = input.to_vec();
        // Dropping `pipe` when the thread ends closes git's stdin.
        std::thread::spawn(move || pipe.write_all(&input));
    }
    let last_output = Arc::new(AtomicU64::new(0));
    let stdout = drain(child.stdout.take(), &last_output, started);
    let stderr = drain(child.stderr.take(), &last_output, started);

    let ended = match idle {
        None => {
            child.wait().context("git didn't finish")?;
            Ended::Exited
        }
        Some(idle) => {
            let pipe = |r: &Option<Reader>| r.as_ref().map(|r| Arc::clone(&r.out));
            let watched = match follow {
                Some(follow) => Some(follow).zip(pipe(&stdout)).map(|(see, out)| Watched {
                    see,
                    out,
                    whole: true,
                }),
                None => watch.zip(pipe(&stderr)).map(|(see, out)| Watched {
                    see,
                    out,
                    whole: false,
                }),
            };
            wait_or_stop(&mut child, idle, &last_output, started, watched)?
        }
    };
    let timed_out = ended == Ended::Quiet;
    let status = child.wait().context("git didn't finish")?;
    let deadline = Instant::now() + PIPE_GRACE;
    let stdout = finish(stdout, deadline)?;
    let stderr = finish(stderr, deadline)?;

    let name = args.first().copied().unwrap_or("");
    let logged = loggable(args);
    let code = status.code().unwrap_or(-1);
    let elapsed = started.elapsed();
    if ended == Ended::Stopped {
        log::info!("git {logged} was cancelled after {elapsed:.1?}");
        return Err(Cancelled.into());
    }
    if timed_out {
        let quiet = idle.unwrap_or_default().as_secs();
        log::warn!("git {logged} stopped after {quiet}s without output");
        let said = clean_progress(&String::from_utf8_lossy(&stderr));
        bail!(
            "git {name} stopped responding: it showed no progress for {}, so NachoGit stopped \
             it. Either the remote stopped answering, or a hook or credential helper ran \
             that long without printing anything. Check your connection and try again.{}",
            if quiet >= 60 {
                format!("{} minutes", quiet / 60)
            } else {
                format!("{quiet} seconds")
            },
            if said.is_empty() {
                String::new()
            } else {
                format!("\n\n{said}")
            }
        );
    }
    if code != 0 && !ok_codes.contains(&code) {
        log::info!("git {logged} exited with {code} after {elapsed:.1?}");
        let stderr = clean_progress(&String::from_utf8_lossy(&stderr));
        let stdout = String::from_utf8_lossy(&stdout);
        let message = if stderr.is_empty() {
            stdout.trim()
        } else {
            stderr.as_str()
        };
        bail!("git {name} failed: {message}");
    }
    if access == Access::Write || elapsed > Duration::from_secs(1) {
        log::debug!("git {logged} took {elapsed:.1?}");
    }
    Ok(stdout)
}

/// How long to wait for git's output pipes to close once git has exited. A
/// process git started, such as a hook's background job, can hold them open
/// after git is gone; what git itself wrote has been read by then.
const PIPE_GRACE: Duration = Duration::from_secs(5);

/// What has been read from one of git's pipes, and word of when it closes.
struct Reader {
    out: Arc<Mutex<Vec<u8>>>,
    closed: mpsc::Receiver<std::io::Result<()>>,
}

/// Reads a pipe to the end on another thread, noting when output last arrived.
fn drain(
    pipe: Option<impl Read + Send + 'static>,
    last_output: &Arc<AtomicU64>,
    started: Instant,
) -> Option<Reader> {
    let mut pipe = pipe?;
    let last_output = Arc::clone(last_output);
    let out = Arc::new(Mutex::new(Vec::new()));
    let (send, closed) = mpsc::channel();
    let sink = Arc::clone(&out);
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let result = loop {
            match pipe.read(&mut buf) {
                Ok(0) => break Ok(()),
                Ok(n) => {
                    lock(&sink).extend_from_slice(&buf[..n]);
                    last_output.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => break Err(e),
            }
        };
        let _ = send.send(result);
    });
    Some(Reader { out, closed })
}

/// Everything read from the pipe once it closes, or by `deadline` if
/// something other than git still holds it open.
fn finish(reader: Option<Reader>, deadline: Instant) -> Result<Vec<u8>> {
    let Some(reader) = reader else {
        return Ok(Vec::new());
    };
    match reader
        .closed
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
    {
        Ok(Ok(())) | Err(RecvTimeoutError::Disconnected) => {}
        Ok(Err(e)) => return Err(e).context("couldn't read git's output"),
        Err(RecvTimeoutError::Timeout) => {
            log::warn!("git exited, but a process it started kept its output open; going on");
        }
    }
    Ok(std::mem::take(&mut *lock(&reader.out)))
}

fn lock(out: &Mutex<Vec<u8>>) -> std::sync::MutexGuard<'_, Vec<u8>> {
    // The reader only appends, so the bytes are whole even if it panicked.
    out.lock().unwrap_or_else(|e| e.into_inner())
}

/// `args` for the log, without passwords or tokens in remote URLs: the log
/// is meant to be attached to bug reports.
fn loggable(args: &[&str]) -> String {
    let args: Vec<String> = args
        .iter()
        .map(|arg| match arg.find("://") {
            Some(scheme) => {
                let rest = &arg[scheme + 3..];
                let host = rest.find('/').unwrap_or(rest.len());
                match rest[..host].rfind('@') {
                    Some(at) => format!("{}://***{}", &arg[..scheme], &rest[at..]),
                    None => (*arg).to_owned(),
                }
            }
            None => (*arg).to_owned(),
        })
        .collect();
    format!("{args:?}")
}

/// How a command that may be stopped ended.
#[derive(PartialEq, Eq)]
enum Ended {
    Exited,
    /// Stopped for going quiet too long.
    Quiet,
    /// Stopped because its watcher asked.
    Stopped,
}

/// How much of the end of stderr a watcher is shown.
const WATCHED_TAIL: usize = 4096;

/// One of git's pipes and who watches it.
struct Watched<'a> {
    see: Watch<'a>,
    out: Arc<Mutex<Vec<u8>>>,
    /// Shows everything new, once, rather than the end of it all.
    whole: bool,
}

/// Waits for `child`, stopping it and everything it started once it has been
/// quiet for `idle`, or once `watched`'s watcher, shown the pipe as it grows,
/// returns false.
fn wait_or_stop(
    child: &mut Child,
    idle: Duration,
    last_output: &AtomicU64,
    started: Instant,
    mut watched: Option<Watched<'_>>,
) -> Result<Ended> {
    let mut seen = 0;
    loop {
        if child.try_wait().context("git didn't finish")?.is_some() {
            return Ok(Ended::Exited);
        }
        if let Some(Watched { see, out, whole }) = watched.as_mut() {
            let new = {
                let out = lock(out);
                let from = if *whole {
                    seen
                } else {
                    out.len().saturating_sub(WATCHED_TAIL)
                };
                (out.len() != seen).then(|| {
                    seen = out.len();
                    out[from..].to_vec()
                })
            };
            // Asked even when nothing new was written, so cancelling works
            // while git is quiet.
            if !see(new.as_deref().unwrap_or_default()) {
                stop_tree(child);
                return Ok(Ended::Stopped);
            }
        }
        let quiet_since = Duration::from_millis(last_output.load(Ordering::Relaxed));
        if started.elapsed().saturating_sub(quiet_since) >= idle {
            stop_tree(child);
            return Ok(Ended::Quiet);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// How long git gets to clean up after being asked to stop.
#[cfg(unix)]
const STOP_GRACE: Duration = Duration::from_secs(5);

/// Stops git and the processes it started. Those can hold its output pipes
/// open, so leaving them would also leave the reader threads waiting.
fn stop_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        // The child leads its own process group (see `run_with`).
        if let Ok(pid) = i32::try_from(child.id()) {
            // SIGTERM first: git removes its lock files (index.lock, ref
            // locks) on SIGTERM, and can't on SIGKILL, which would leave the
            // repository locked for every later command.
            // SAFETY: kill(2) takes no pointers; a negative pid names the group.
            unsafe {
                libc::kill(-pid, libc::SIGTERM);
            }
            let deadline = Instant::now() + STOP_GRACE;
            while Instant::now() < deadline && matches!(child.try_wait(), Ok(None)) {
                std::thread::sleep(Duration::from_millis(20));
            }
            // Then SIGKILL whatever is left, git included if it ignored the
            // request. The group outlives git while any member is alive.
            // SAFETY: as above.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = child.kill();
}

/// Git's stderr without progress meters, which `--progress` adds and which
/// would bury the actual error. A line redrawn with carriage returns keeps
/// only what was drawn last (which can be a hook's message, not progress),
/// then lines that are progress reports are dropped.
fn clean_progress(stderr: &str) -> String {
    const PROGRESS: &[&str] = &[
        "Enumerating objects:",
        "Counting objects:",
        "Compressing objects:",
        "Writing objects:",
        "Receiving objects:",
        "Resolving deltas:",
        "Unpacking objects:",
        "Delta compression using",
        "Total ",
        "Checking connectivity",
        "Updating files:",
        "Checking objects:",
        "Cloning into ",
    ];
    stderr
        .lines()
        .map(|line| {
            line.rsplit('\r')
                .find(|part| !part.trim().is_empty())
                .unwrap_or("")
                .trim_end()
        })
        .filter(|line| !line.is_empty())
        .filter(|line| {
            let line = line.strip_prefix("remote: ").unwrap_or(line);
            !PROGRESS.iter().any(|p| line.starts_with(p))
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::git::test_support::git;
    use crate::git::test_support::temp_repo;

    #[test]
    fn reads_gits_version() {
        for (text, want) in [
            ("git version 2.50.1 (Apple Git-155)\n", Some((2, 50))),
            ("git version 2.45.2.windows.1", Some((2, 45))),
            ("git version 2.31-rc1", Some((2, 31))),
            ("not git", None),
        ] {
            assert_eq!(parse_version(text), want, "{text}");
        }
        assert!(git_at_least(2, 0));
        assert!(!git_at_least(99, 0));
    }

    #[test]
    fn clean_progress_keeps_errors_and_drops_meters() {
        let stderr = "Enumerating objects: 5, done.\n\
             Counting objects:  20% (1/5)\rCounting objects: 100% (5/5), done.\n\
             Writing objects: 100% (3/3), 260 bytes | 260.00 KiB/s, done.\n\
             Total 3 (delta 0), reused 0 (delta 0), pack-reused 0\n\
             remote: Resolving deltas: 100% (1/1), done.\n\
             To example.com:team/repo.git\n \
             ! [rejected]        main -> main (fetch first)\n\
             error: failed to push some refs\n";
        assert_eq!(
            clean_progress(stderr),
            "To example.com:team/repo.git\n ! [rejected]        main -> main (fetch first)\n\
             error: failed to push some refs"
        );
    }

    #[test]
    fn clean_progress_keeps_a_message_drawn_over_a_progress_line() {
        // A pre-receive hook that redraws its status line before refusing.
        let stderr = "remote: Checking policy...\rPush denied: approval is missing\n\
             To example.com:team/repo.git\n \
             ! [remote rejected] main -> main (pre-receive hook declined)\n";
        assert_eq!(
            clean_progress(stderr),
            "Push denied: approval is missing\nTo example.com:team/repo.git\n \
             ! [remote rejected] main -> main (pre-receive hook declined)"
        );
    }

    #[test]
    fn credentials_stay_out_of_the_log() {
        assert_eq!(
            loggable(&["ls-remote", "https://me:s3cret@example.com/r.git", "main"]),
            r#"["ls-remote", "https://***@example.com/r.git", "main"]"#
        );
        // No userinfo, or an @ only in the path: left alone.
        assert_eq!(
            loggable(&[
                "push",
                "https://example.com/@team/r.git",
                "git@example.com:r.git"
            ]),
            r#"["push", "https://example.com/@team/r.git", "git@example.com:r.git"]"#
        );
    }

    /// A process git leaves running with its output open doesn't keep the
    /// command waiting.
    #[cfg(unix)]
    #[test]
    fn a_lingering_child_does_not_hold_up_the_result() {
        let dir = temp_repo("cli-linger");
        git(&dir, &["config", "alias.linger", "!echo done; sleep 985 &"]);
        let started = Instant::now();
        let out = write(&dir, &["linger"], None).unwrap();
        assert!(started.elapsed() < PIPE_GRACE + Duration::from_secs(5));
        assert_eq!(String::from_utf8_lossy(&out).trim(), "done");
        let _ = Command::new("pkill").args(["-f", "sleep 985"]).status();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repository_overrides_are_not_passed_on() {
        let dir = std::env::temp_dir();
        let cmd = command(&dir, Access::Write);
        let removed: Vec<_> = cmd
            .get_envs()
            .filter(|(_, value)| value.is_none())
            .map(|(key, _)| key.to_string_lossy().into_owned())
            .collect();
        for var in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
            assert!(removed.iter().any(|r| r == var), "{var} is passed on");
        }
    }

    #[test]
    fn long_path_lists_are_split() {
        let long = "d/".repeat(50);
        let paths: Vec<String> = (0..1_000).map(|i| format!("{long}{i}.txt")).collect();
        let paths: Vec<&str> = paths.iter().map(String::as_str).collect();
        let batches = path_batches(&paths);
        assert!(batches.len() > 1);
        assert_eq!(batches.concat(), paths);
        for batch in batches {
            assert!(batch.iter().map(|p| p.len() + 3).sum::<usize>() <= PATHS_PER_COMMAND);
        }
        assert!(path_batches(&[]).is_empty());
        // One path longer than the budget still goes, on its own.
        let huge = "x".repeat(PATHS_PER_COMMAND + 1);
        assert_eq!(path_batches(&[&huge, "a"]).len(), 2);
    }

    #[test]
    fn errors_carry_gits_message() {
        let dir = temp_repo("cli-error");
        let err = read(&dir, &["rev-parse", "--verify", "no-such-ref"]).unwrap_err();
        assert!(
            err.to_string().starts_with("git rev-parse failed:"),
            "{err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn large_output_and_input_do_not_deadlock() {
        // More than a pipe buffer each way: git reads all of stdin while
        // writing to stdout.
        let dir = temp_repo("cli-pipes");
        let input = "x".repeat(4 << 20);
        let out = run(
            &dir,
            Access::Write,
            &["hash-object", "-w", "--stdin"],
            Some(input.as_bytes()),
            &[],
        )
        .unwrap();
        let id = String::from_utf8(out).unwrap();
        let back = read(&dir, &["cat-file", "blob", id.trim()]).unwrap();
        assert_eq!(back.len(), input.len());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A remote that accepts the connection and then says nothing stops the
    /// fetch after the idle timeout, along with the processes git started.
    #[cfg(unix)]
    #[test]
    fn a_silent_remote_times_out() {
        let dir = temp_repo("cli-hung");
        git(&dir, &["config", "protocol.ext.allow", "always"]);
        // `ext::` runs a command as the transport; this one never answers.
        git(&dir, &["remote", "add", "origin", "ext::sleep 987"]);

        let started = Instant::now();
        let err = network_with_timeout(
            &dir,
            Access::Write,
            &["fetch", "--all", "--prune"],
            Duration::from_secs(1),
        )
        .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(15));
        assert!(err.to_string().contains("stopped responding"), "{err}");

        let left = Command::new("pgrep")
            .args(["-f", "sleep 987"])
            .output()
            .unwrap();
        assert!(
            left.stdout.is_empty(),
            "the transport is still running: {}",
            String::from_utf8_lossy(&left.stdout)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A stopped command gets to remove its lock files: `git commit -a`
    /// holds index.lock while a silent pre-commit hook runs.
    #[cfg(unix)]
    #[test]
    fn a_stopped_command_leaves_no_lock_behind() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_repo("cli-lock");
        let hook = dir.join(".git/hooks/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\nsleep 986\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();

        let err = network_with_timeout(
            &dir,
            Access::Write,
            &["commit", "-a", "--allow-empty", "-m", "never"],
            Duration::from_secs(1),
        )
        .unwrap_err();
        assert!(err.to_string().contains("stopped responding"), "{err}");
        assert!(
            !dir.join(".git/index.lock").exists(),
            "index.lock was left behind"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Steady progress keeps a slow command alive past the idle timeout.
    #[cfg(unix)]
    #[test]
    fn output_keeps_a_command_alive() {
        let dir = temp_repo("cli-alive");
        // An alias that prints for longer than the idle timeout, then succeeds.
        git(
            &dir,
            &[
                "config",
                "alias.slow",
                "!for i in 1 2 3 4 5 6; do echo tick >&2; sleep 0.3; done",
            ],
        );
        let out = network_with_timeout(&dir, Access::Read, &["slow"], Duration::from_secs(1));
        assert!(out.is_ok(), "{out:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
