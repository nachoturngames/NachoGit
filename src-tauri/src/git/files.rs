//! Things to do with a file of the working folder outside of git's history:
//! opening it in an editor, and having git ignore it.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use super::{cli, conflict};

/// An editor NachoGit knows how to start.
struct Known {
    id: &'static str,
    name: &'static str,
    /// The app's name in a Mac's Applications folder.
    mac: &'static str,
    /// What it's called on the PATH elsewhere.
    commands: &'static [&'static str],
}

/// In the order one is picked when the user hasn't chosen.
const EDITORS: &[Known] = &[
    Known {
        id: "vscode",
        name: "VS Code",
        mac: "Visual Studio Code",
        commands: &["code"],
    },
    Known {
        id: "cursor",
        name: "Cursor",
        mac: "Cursor",
        commands: &["cursor"],
    },
    Known {
        id: "zed",
        name: "Zed",
        mac: "Zed",
        commands: &["zed", "zeditor"],
    },
    Known {
        id: "rider",
        name: "Rider",
        mac: "Rider",
        commands: &["rider", "rider64"],
    },
    Known {
        id: "idea",
        name: "IntelliJ IDEA",
        mac: "IntelliJ IDEA",
        commands: &["idea", "idea64"],
    },
    Known {
        id: "webstorm",
        name: "WebStorm",
        mac: "WebStorm",
        commands: &["webstorm", "webstorm64"],
    },
    Known {
        id: "sublime",
        name: "Sublime Text",
        mac: "Sublime Text",
        commands: &["subl", "sublime_text"],
    },
    Known {
        id: "nova",
        name: "Nova",
        mac: "Nova",
        commands: &[],
    },
    Known {
        id: "xcode",
        name: "Xcode",
        mac: "Xcode",
        commands: &[],
    },
];

/// An editor found on this computer.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Editor {
    pub id: &'static str,
    pub name: &'static str,
}

/// The editors installed here, best guess first.
pub fn editors() -> Vec<Editor> {
    EDITORS
        .iter()
        .filter(|known| locate(known).is_some())
        .map(|known| Editor {
            id: known.id,
            name: known.name,
        })
        .collect()
}

/// Where an editor is: the app on a Mac, or the program to run.
fn locate(known: &Known) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        let home = dirs::home_dir().map(|home| home.join("Applications"));
        return [Some(PathBuf::from("/Applications")), home]
            .into_iter()
            .flatten()
            .map(|folder| folder.join(format!("{}.app", known.mac)))
            .find(|app| app.is_dir());
    }
    let path = std::env::var_os("PATH")?;
    let folders: Vec<PathBuf> = std::env::split_paths(&path)
        // An empty entry means the current folder, which may be anyone's.
        .filter(|folder| folder.is_absolute())
        .collect();
    let endings: &[&str] = if cfg!(windows) {
        &[".exe", ".cmd", ".bat"]
    } else {
        &[""]
    };
    known.commands.iter().find_map(|command| {
        folders.iter().find_map(|folder| {
            endings
                .iter()
                .map(|ending| folder.join(format!("{command}{ending}")))
                .find(|program| runs(program))
        })
    })
}

/// Whether `program` is a file that may be run.
#[cfg(unix)]
fn runs(program: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    program
        .metadata()
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn runs(program: &Path) -> bool {
    program.is_file()
}

/// Opens the working copy of `path` in the editor `id`, or in the system's
/// plain text editor if it's None. Never with whatever the system opens such
/// files with: for a script or a program, that would run it.
pub fn open_in_editor(dir: &Path, path: &str, id: Option<&str>) -> Result<()> {
    let file = working_file(dir, path)?;
    let mut command = match id {
        Some(id) => {
            let known = EDITORS.iter().find(|known| known.id == id);
            let Some((known, program)) = known.and_then(|k| Some((k, locate(k)?))) else {
                bail!("that editor isn't installed any more; choose another under Settings");
            };
            log::info!("opening a file in {}", known.name);
            if cfg!(target_os = "macos") {
                let mut open = Command::new("/usr/bin/open");
                open.arg("-a").arg(program);
                open
            } else {
                Command::new(program)
            }
        }
        None if cfg!(target_os = "macos") => {
            let mut open = Command::new("/usr/bin/open");
            open.arg("-t");
            open
        }
        None if cfg!(windows) => Command::new("notepad.exe"),
        None => bail!("no editor was found; install one, such as VS Code, and try again"),
    };
    command
        .arg(&file)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().context("couldn't start the editor")?;
    // Waited for, so it doesn't stay behind as a zombie; some editors only
    // return once their window closes.
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// The full path of the working copy of `path`, if it's there.
pub fn working_file(dir: &Path, path: &str) -> Result<PathBuf> {
    let full = conflict::inside(dir, path)?;
    if std::fs::symlink_metadata(&full).is_err() {
        bail!("{path} isn't in the working folder");
    }
    // Windows programs don't all take the `/` git uses.
    Ok(full.components().collect())
}

/// What to have git ignore, going by one untracked file.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Ignore {
    /// That file alone.
    File,
    /// Every file with its extension.
    Extension,
    /// Everything in the folder it's in.
    Folder,
}

/// Adds a line to the `.gitignore` at the root so git ignores the untracked
/// file at `path`, and what `what` says along with it.
pub fn ignore(dir: &Path, path: &str, what: Ignore) -> Result<()> {
    let pattern = pattern(path, what)?;
    let file = dir.join(".gitignore");
    // Git itself doesn't follow a `.gitignore` that's a link.
    if std::fs::symlink_metadata(&file).is_ok_and(|meta| !meta.is_file()) {
        bail!(".gitignore isn't a regular file, so NachoGit won't change it");
    }
    let mut text = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e).context("couldn't read .gitignore"),
    };
    let before = file.exists().then(|| text.clone());
    let newline: &[u8] = if text.windows(2).any(|w| w == b"\r\n") {
        b"\r\n"
    } else {
        b"\n"
    };
    if !text.is_empty() && !text.ends_with(b"\n") {
        text.extend(newline);
    }
    text.extend(pattern.as_bytes());
    text.extend(newline);
    std::fs::write(&file, text).context("couldn't write .gitignore")?;

    // Git takes a `:` at the start of a name for something else.
    let plain = format!("./{path}");
    // A later or deeper rule can still let it back in.
    let ignored = cli::run(
        dir,
        cli::Access::Read,
        &["check-ignore", "-q", "--", &plain],
        None,
        &[],
    );
    if ignored.is_err() {
        // A rule that doesn't do what was asked only gets in the way.
        match before {
            Some(text) => std::fs::write(&file, text),
            None => std::fs::remove_file(&file),
        }
        .context("couldn't put .gitignore back")?;
        bail!(
            "git wouldn't ignore {path} with {pattern} in .gitignore. It may be tracked already, \
             or another .gitignore may make an exception for it"
        );
    }
    Ok(())
}

fn pattern(path: &str, what: Ignore) -> Result<String> {
    if path.contains(['\n', '\r', char::REPLACEMENT_CHARACTER]) {
        bail!("the name of {path} can't be written in .gitignore");
    }
    let (folder, name) = match path.trim_end_matches('/').rsplit_once('/') {
        Some((folder, name)) => (Some(folder), name),
        None => (None, path),
    };
    Ok(match what {
        // The leading slash ties it to the root, and keeps a `#` or `!` from
        // meaning something.
        Ignore::File => format!("/{}", escape(path)),
        Ignore::Extension => match name.rsplit_once('.') {
            Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
                format!("*.{}", escape(ext))
            }
            _ => bail!("{path} has no extension to ignore"),
        },
        Ignore::Folder => match folder {
            Some(folder) => format!("/{}/", escape(folder)),
            None => bail!("{path} isn't in a folder"),
        },
    })
}

/// `text` as a pattern that matches it and nothing else.
fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '*' | '?' | '[') {
            out.push('\\');
        }
        out.push(c);
    }
    // Git drops spaces at the end of a line unless the last is escaped.
    if out.ends_with(' ') {
        out.pop();
        out.push_str("\\ ");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::{commit, git, temp_repo};

    fn untracked(dir: &Path) -> String {
        git(dir, &["ls-files", "-o", "--exclude-standard"])
    }

    #[test]
    fn ignores_a_file_an_extension_or_a_folder() {
        let dir = temp_repo("ignore");
        std::fs::create_dir_all(dir.join("out/logs")).unwrap();
        for file in ["a.log", "b.log", "out/logs/x.txt", "out/y.txt", "[b].log"] {
            std::fs::write(dir.join(file), "x").unwrap();
        }
        ignore(&dir, "[b].log", Ignore::File).unwrap();
        // Not `b.log`, which the brackets would match unescaped.
        assert_eq!(
            untracked(&dir),
            ".gitignore\na.log\nb.log\nout/logs/x.txt\nout/y.txt"
        );
        ignore(&dir, "out/logs/x.txt", Ignore::Folder).unwrap();
        assert_eq!(untracked(&dir), ".gitignore\na.log\nb.log\nout/y.txt");
        ignore(&dir, "a.log", Ignore::Extension).unwrap();
        assert_eq!(untracked(&dir), ".gitignore\nout/y.txt");
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "/\\[b].log\n/out/logs/\n*.log\n"
        );
        #[cfg(unix)]
        {
            std::fs::write(dir.join(":odd"), "x").unwrap();
            ignore(&dir, ":odd", Ignore::File).unwrap();
            assert_eq!(untracked(&dir), ".gitignore\nout/y.txt");
        }
    }

    #[test]
    fn keeps_the_line_endings_and_finishes_the_last_line() {
        let dir = temp_repo("ignore-crlf");
        std::fs::write(dir.join(".gitignore"), "one\r\ntwo").unwrap();
        std::fs::write(dir.join("#odd"), "x").unwrap();
        ignore(&dir, "#odd", Ignore::File).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join(".gitignore")).unwrap(),
            "one\r\ntwo\r\n/#odd\r\n"
        );
    }

    #[test]
    fn says_when_the_file_still_is_not_ignored() {
        let dir = temp_repo("ignore-tracked");
        commit(&dir, "a.log", "x", "a", 1);
        let error = ignore(&dir, "a.log", Ignore::File).unwrap_err().to_string();
        assert!(error.contains("wouldn't ignore"), "{error}");
        assert!(!dir.join(".gitignore").exists());
        assert!(ignore(&dir, "a.log", Ignore::Folder).is_err());
        assert!(pattern("Makefile", Ignore::Extension).is_err());
        assert!(pattern(".env", Ignore::Extension).is_err());
        assert_eq!(pattern("trailing ", Ignore::File).unwrap(), "/trailing\\ ");
    }

    #[test]
    fn finds_only_files_in_the_working_folder() {
        let dir = temp_repo("working-file");
        commit(&dir, "a.txt", "x", "a", 1);
        assert!(working_file(&dir, "a.txt").unwrap().ends_with("a.txt"));
        assert!(working_file(&dir, "gone.txt").is_err());
        assert!(open_in_editor(&dir, "a.txt", Some("not-an-editor")).is_err());
    }
}
