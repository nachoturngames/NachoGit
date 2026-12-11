//! Running the `git` command-line tool.
//!
//! Anything that changes a repository goes through real `git`, so hooks,
//! credential helpers, signing and the user's config behave exactly as they
//! do in a terminal.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};

/// Whether a command only reads. Reads tell git not to take optional locks,
/// so refreshing status never blocks a `git` the user runs at the same time.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Read,
    Write,
}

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
    let mut cmd = command(dir, access);
    cmd.args(args);
    if stdin.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let mut child = cmd
        .spawn()
        .context("couldn't run git; is it installed and on your PATH?")?;
    // Feed stdin from another thread: if git fills its stdout pipe before it
    // has read all its input, writing here and reading below would deadlock.
    let writer = stdin.map(|input| {
        let mut pipe = child.stdin.take().expect("stdin is piped");
        let input = input.to_vec();
        // Dropping `pipe` when the thread ends closes git's stdin.
        std::thread::spawn(move || pipe.write_all(&input))
    });
    let output = child.wait_with_output().context("git didn't finish")?;
    if let Some(writer) = writer {
        // A write error usually means git exited early; its own message is more useful.
        let _ = writer.join();
    }
    let code = output.status.code().unwrap_or(-1);
    if code != 0 && !ok_codes.contains(&code) {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let message = if stderr.trim().is_empty() {
            stdout.trim()
        } else {
            stderr.trim()
        };
        bail!(
            "git {} failed: {message}",
            args.first().copied().unwrap_or("")
        );
    }
    Ok(output.stdout)
}

/// Runs a read-only git command that must succeed.
pub fn read(dir: &Path, args: &[&str]) -> Result<Vec<u8>> {
    run(dir, Access::Read, args, None, &[])
}

/// Runs a git command that changes the repository.
pub fn write(dir: &Path, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>> {
    run(dir, Access::Write, args, stdin, &[])
}
