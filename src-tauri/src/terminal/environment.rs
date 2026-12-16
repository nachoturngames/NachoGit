//! The environment variables a terminal starts with: the app's own, without
//! what only makes sense for the app.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

use portable_pty::CommandBuilder;

/// Variables about whatever started the app, which would mislead what runs in
/// a terminal: another terminal's identity, or the repository of a git hook.
const REMOVED: &[&str] = &[
    "TERM_PROGRAM_VERSION",
    "TERM_SESSION_ID",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_PREFIX",
];

pub fn set_up(command: &mut CommandBuilder) {
    // First, as it may set a variable again that's removed below.
    if cfg!(target_os = "linux")
        && let Some(bundle) = std::env::var_os("APPDIR").map(PathBuf::from)
    {
        for (name, value) in without_bundle(std::env::vars_os(), &bundle) {
            match value {
                Some(value) => command.env(name, value),
                None => command.env_remove(name),
            }
        }
    }
    for name in REMOVED {
        command.env_remove(name);
    }
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command.env("TERM_PROGRAM", "NachoGit");
    // A Mac app started from the Dock has no language set, and without one
    // many programs garble anything but plain English letters.
    let has = |name: &str| command.get_env(name).is_some_and(|v| !v.is_empty());
    if cfg!(target_os = "macos") && !has("LANG") && !has("LC_ALL") && !has("LC_CTYPE") {
        command.env("LANG", "en_US.UTF-8");
    }
}

/// What to change in `variables` so nothing points into the AppImage at
/// `bundle`. An AppImage puts its own libraries first for the app's sake;
/// other programs may crash with them. None removes a variable.
fn without_bundle(
    variables: impl Iterator<Item = (OsString, OsString)>,
    bundle: &Path,
) -> Vec<(OsString, Option<OsString>)> {
    let mut changes = Vec::new();
    for (name, value) in variables {
        if ["APPDIR", "APPIMAGE", "ARGV0", "OWD"]
            .iter()
            .any(|n| name == OsStr::new(n))
        {
            changes.push((name, None));
            continue;
        }
        let all: Vec<PathBuf> = std::env::split_paths(&value).collect();
        let kept: Vec<&PathBuf> = all.iter().filter(|p| !p.starts_with(bundle)).collect();
        if kept.len() == all.len() {
            continue;
        }
        let joined = std::env::join_paths(kept).unwrap_or_default();
        changes.push((name, (!joined.is_empty()).then_some(joined)));
    }
    changes
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn leaves_the_appimage_out_of_the_environment() {
        let variables = [
            ("APPDIR", "/tmp/.mount_x"),
            ("PATH", "/tmp/.mount_x/usr/bin:/usr/bin:/bin"),
            ("LD_LIBRARY_PATH", "/tmp/.mount_x/usr/lib"),
            ("HOME", "/home/me"),
        ]
        .map(|(n, v)| (OsString::from(n), OsString::from(v)));
        assert_eq!(
            without_bundle(variables.into_iter(), Path::new("/tmp/.mount_x")),
            [
                ("APPDIR".into(), None),
                ("PATH".into(), Some("/usr/bin:/bin".into())),
                ("LD_LIBRARY_PATH".into(), None),
            ]
        );
    }
}
