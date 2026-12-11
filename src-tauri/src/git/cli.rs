//! Running the `git` command-line tool.
//!
//! Anything that changes a repository goes through real `git`, so hooks,
//! credential helpers, signing and the user's config behave exactly as they
//! do in a terminal.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread::JoinHandle;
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

fn command(dir: &Path, access: Access) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        // Output is parsed, so keep it plain and stable.
        .args(["-c", "color.ui=false", "-c", "core.quotepath=false"])
        // Never wait on a terminal prompt nobody can see.
        .env("GIT_TERMINAL_PROMPT", "0")
        // Paths passed to git are file names the user picked, never patterns:
        // `[ab].txt` must not also match `a.txt`.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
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
    run_with(dir, access, args, stdin, ok_codes, None)
}

/// Runs a read-only git command that must succeed.
pub fn read(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    run(dir, Access::Read, args, None, &[])
}

/// Runs a git command that changes the repository.
pub fn write(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>> {
    run(dir, Access::Write, args, stdin, &[])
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
    // Progress output is what shows a slow transfer is still moving.
    let mut args = args.to_vec();
    if matches!(args.first(), Some(&("fetch" | "pull" | "push"))) {
        args.insert(1, "--progress");
    }
    run_with(dir, access, &args, None, &[], Some(idle))
}

fn run_with(
    dir: &Path,
    access: Access,
    args: &[&str],
    stdin: Option<&[u8]>,
    ok_codes: &[i32],
    idle: Option<Duration>,
) -> Result<Vec<u8>> {
    let started = Instant::now();
    let mut cmd = command(dir, access);
    cmd.args(args);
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
    let writer = match (stdin, child.stdin.take()) {
        (Some(input), Some(mut pipe)) => {
            let input = input.to_vec();
            // Dropping `pipe` when the thread ends closes git's stdin.
            Some(std::thread::spawn(move || pipe.write_all(&input)))
        }
        _ => None,
    };
    let last_output = Arc::new(AtomicU64::new(0));
    let stdout = drain(child.stdout.take(), &last_output, started);
    let stderr = drain(child.stderr.take(), &last_output, started);

    let timed_out = match idle {
        None => {
            child.wait().context("git didn't finish")?;
            false
        }
        Some(idle) => wait_or_stop(&mut child, idle, &last_output, started)?,
    };
    let status = child.wait().context("git didn't finish")?;
    let stdout = finish(stdout);
    let stderr = finish(stderr);
    if let Some(writer) = writer {
        // A write error usually means git exited early; its own message is more useful.
        let _ = writer.join();
    }

    let name = args.first().copied().unwrap_or("");
    let code = status.code().unwrap_or(-1);
    let elapsed = started.elapsed();
    if timed_out {
        let quiet = idle.unwrap_or_default().as_secs();
        log::warn!("git {args:?} stopped after {quiet}s without output");
        let said = clean_progress(&String::from_utf8_lossy(&stderr));
        bail!(
            "git {name} stopped responding: nothing came back from the remote for {}, so \
             NachoGit stopped it. Check your connection and try again.{}",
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
        log::info!("git {args:?} exited with {code} after {elapsed:.1?}");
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
        log::debug!("git {args:?} took {elapsed:.1?}");
    }
    Ok(stdout)
}

/// Reads a pipe to the end on another thread, noting when output last arrived.
fn drain(
    pipe: Option<impl Read + Send + 'static>,
    last_output: &Arc<AtomicU64>,
    started: Instant,
) -> Option<JoinHandle<Vec<u8>>> {
    let mut pipe = pipe?;
    let last_output = Arc::clone(last_output);
    Some(std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    out.extend_from_slice(&buf[..n]);
                    last_output.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => {
                    log::warn!("reading git's output failed: {e}");
                    break;
                }
            }
        }
        out
    }))
}

fn finish(reader: Option<JoinHandle<Vec<u8>>>) -> Vec<u8> {
    reader.and_then(|r| r.join().ok()).unwrap_or_default()
}

/// Waits for `child`, stopping it and everything it started once it has been
/// quiet for `idle`. Returns whether it had to be stopped.
fn wait_or_stop(
    child: &mut Child,
    idle: Duration,
    last_output: &AtomicU64,
    started: Instant,
) -> Result<bool> {
    loop {
        if child.try_wait().context("git didn't finish")?.is_some() {
            return Ok(false);
        }
        let quiet_since = Duration::from_millis(last_output.load(Ordering::Relaxed));
        if started.elapsed().saturating_sub(quiet_since) >= idle {
            stop_tree(child);
            return Ok(true);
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
