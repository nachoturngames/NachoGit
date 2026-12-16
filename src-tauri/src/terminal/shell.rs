//! Which shell a terminal runs, and how it's told to run a command.

use anyhow::Result;
use portable_pty::CommandBuilder;

use super::{Options, environment};

/// The user's shell, as their own terminal would start it, so PATH and what
/// tools such as nvm set up are the same.
pub fn command(options: &Options) -> Result<CommandBuilder> {
    let mut command = match &options.command {
        None => interactive(),
        Some(line) => running(line)?,
    };
    command.cwd(&options.cwd);
    environment::set_up(&mut command);
    Ok(command)
}

#[cfg(unix)]
fn interactive() -> CommandBuilder {
    // As a login shell.
    CommandBuilder::new_default_prog()
}

/// Runs `line` in a login shell that's also interactive: most people set up
/// nvm and the like in .zshrc or .bashrc, which only an interactive one reads.
#[cfg(unix)]
fn running(line: &str) -> Result<CommandBuilder> {
    let shell = CommandBuilder::new_default_prog().get_shell();
    let mut command = CommandBuilder::new(&shell);
    command.args(flags(&shell));
    command.arg(line);
    Ok(command)
}

#[cfg(unix)]
fn flags(shell: &str) -> &'static [&'static str] {
    match shell.rsplit('/').next() {
        // These take `-l` only on its own, and read their settings anyway.
        Some("csh" | "tcsh") => &["-c"],
        _ => &["-l", "-i", "-c"],
    }
}

/// PowerShell, the newer one if it's installed.
#[cfg(windows)]
fn interactive() -> CommandBuilder {
    let mut command = CommandBuilder::new("powershell.exe");
    let installed = command.get_env("PATH").is_some_and(|path| {
        std::env::split_paths(path).any(|folder| folder.join("pwsh.exe").is_file())
    });
    if installed {
        command = CommandBuilder::new("pwsh.exe");
    }
    command.arg("-NoLogo");
    command
}

#[cfg(windows)]
const LINE: &str = "NACHOGIT_RUN";

/// Runs `line` with cmd, as npm does with scripts. PowerShell refuses to run
/// `pnpm` and other scripts until the user changes a setting.
///
/// cmd has quoting rules of its own, which passing `line` as an argument
/// would break, so it gets the line from a variable.
#[cfg(windows)]
fn running(line: &str) -> Result<CommandBuilder> {
    let mut command = CommandBuilder::new("cmd.exe");
    // The line is to see the variables as the terminal has them.
    environment::set_up(&mut command);
    // cmd doesn't fill in variables inside the one it just filled in.
    let line = expand(line, |name| {
        command
            .get_env(name)
            .map(|v| v.to_string_lossy().into_owned())
    });
    command.env(LINE, line);
    command.args(["/d", "/c", &format!("%{LINE}%")]);
    Ok(command)
}

/// Fills in `%NAME%` as cmd does at its prompt, leaving names that aren't set
/// as they are.
#[cfg(any(windows, test))]
fn expand(line: &str, value: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = line;
    while let Some((before, after)) = rest.split_once('%') {
        out.push_str(before);
        match after.split_once('%') {
            Some((name, tail)) if !name.is_empty() && value(name).is_some() => {
                out.push_str(&value(name).unwrap_or_default());
                rest = tail;
            }
            _ => {
                out.push('%');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fills_in_variables_as_cmd_does() {
        let value = |name: &str| (name == "PORT").then(|| "3000".to_owned());
        assert_eq!(expand("serve -p %PORT%", value), "serve -p 3000");
        assert_eq!(expand("50% of %PORT%", value), "50% of 3000");
        assert_eq!(expand("echo %NOPE% %%", value), "echo %NOPE% %%");
    }

    #[cfg(unix)]
    #[test]
    fn csh_gets_flags_it_accepts() {
        assert_eq!(flags("/bin/tcsh"), ["-c"]);
        assert_eq!(flags("/bin/zsh"), ["-l", "-i", "-c"]);
    }
}
